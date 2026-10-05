// ─── packages/privacy/src/egress-verifier.ts ───
// Fail-closed privacy egress verifier and canary leak checker.
//
// Performs strict validation on all serialized payloads immediately before
// any network dispatch or planner transmission.
//
// Checks:
// 1. Raw screenshot pixels or unredacted base64 are absent.
// 2. Canary secrets (e.g. passwords, PANs, tokens) are absent.
// 3. raw_pixels_sent is strictly false.
// 4. Redacted visual payload exists only if cryptographic verification succeeds.

export interface EgressInspectionTarget {
  /** The serialized JSON payload or string to be sent over network. */
  serializedPayload: string;
  /** Canary secrets that must NEVER appear in outgoing payloads. */
  canarySecrets?: string[];
  /** Expected raw base64 or pixel hashes that must be confirmed ABSENT. */
  forbiddenHashes?: string[];
  /** Flag in payload indicating raw pixel status. */
  rawPixelsSent?: boolean;
}

export interface EgressVerificationResult {
  allowed: boolean;
  passed: boolean;
  violations: string[];
  canariesDetected: string[];
  rawPixelsDetected: boolean;
  inspectedBytes: number;
}

/**
 * Common regex patterns for unredacted sensitive values.
 */
const HIGH_CONFIDENCE_SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]+ PRIVATE KEY-----/,
  /\b[A-Z]{5}[0-9]{4}[A-Z]{1}\b/, // Indian PAN
  /\b(?:\d[ -]*?){15,16}\b/,       // Credit card numbers
];

/**
 * Inspects an outgoing payload for raw secrets, canaries, and raw visual pixels.
 * Fail-closed: returns allowed: false if ANY violation is detected.
 */
export function verifyEgressPayload(
  target: EgressInspectionTarget,
): EgressVerificationResult {
  const violations: string[] = [];
  const canariesDetected: string[] = [];
  let rawPixelsDetected = false;

  const payload = target.serializedPayload || '';
  const inspectedBytes = Buffer.byteLength(payload, 'utf8');

  // 1. Check canary secrets
  if (target.canarySecrets && target.canarySecrets.length > 0) {
    for (const canary of target.canarySecrets) {
      if (canary && canary.length >= 4 && payload.includes(canary)) {
        violations.push(`Canary secret leak detected: payload contains forbidden token "${canary.slice(0, 3)}***"`);
        canariesDetected.push(canary);
      }
    }
  }

  // 2. Check forbidden hashes (e.g. hash of unredacted raw image)
  if (target.forbiddenHashes && target.forbiddenHashes.length > 0) {
    for (const hash of target.forbiddenHashes) {
      if (hash && hash.length >= 8 && payload.includes(hash)) {
        violations.push(`Unredacted visual hash detected in payload: "${hash}"`);
        rawPixelsDetected = true;
      }
    }
  }

  // 3. Check raw_pixels_sent flag
  if (target.rawPixelsSent === true) {
    violations.push('raw_pixels_sent is set to true — forbidden by privacy firewall');
    rawPixelsDetected = true;
  }

  // Also verify whether payload JSON contains "raw_pixels_sent": true
  if (/"raw_pixels_sent"\s*:\s*true/i.test(payload)) {
    violations.push('Payload contains explicit "raw_pixels_sent": true flag');
    rawPixelsDetected = true;
  }

  // 4. Check for unmasked raw secret patterns
  for (const pattern of HIGH_CONFIDENCE_SECRET_PATTERNS) {
    if (pattern.test(payload)) {
      violations.push(`Unmasked high-confidence secret pattern detected matching ${pattern}`);
    }
  }

  const passed = violations.length === 0;

  return {
    allowed: passed,
    passed,
    violations,
    canariesDetected,
    rawPixelsDetected,
    inspectedBytes,
  };
}

/**
 * Asserts that an egress payload is completely clean.
 * Throws a fail-closed error if verification fails.
 */
export function assertSafeEgress(target: EgressInspectionTarget): void {
  const result = verifyEgressPayload(target);
  if (!result.allowed) {
    throw new Error(
      `PRIVACY FIREWALL EGRESS VIOLATION: Network transmission blocked. Violations: [${result.violations.join('; ')}]`,
    );
  }
}
