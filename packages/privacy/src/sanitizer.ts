// ─── packages/privacy/src/sanitizer.ts ───
// Privacy Firewall: sanitizeBeforeSend
// Contract: Perception occurs locally, privacy firewall verifies context locally,
// only verified, sanitized context is ever dispatched over the network.

import type {
  DOMContext,
  DOMElement,
  AgentRequest,
  ScreenshotInfo,
  TaskSpec,
  ViewportInfo,
  ClientMetrics,
  ExtensionConfig,
  PrivacyVerification,
  RedactionEntry,
} from '@sih26171/protocol';
import { PROTOCOL_VERSION } from '@sih26171/protocol';
import { redactElements, verifyPrivacy, redactString } from './redactor.js';
import { scanResidualPII } from './residual-scan.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OPAQUE_ID_RE = /^[A-Za-z]{2,8}[-_]\d{1,13}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
// Free-form labels could carry data, so only known names are forwarded
const KNOWN_MODELS = ['regex-v1', 'local-deterministic-reasoner'];

function safeOrigin(value: string): string {
  try {
    const origin = new URL(value).origin;
    return origin === 'null' ? 'http://localhost' : origin;
  } catch {
    return 'http://localhost';
  }
}

export interface SanitizeBeforeSendInput {
  dom: DOMContext | DOMElement[];
  screenshot?: {
    base64?: string;
    info?: ScreenshotInfo;
    capture_ms?: number;
  } | {
    base64?: string;
    media_type?: 'image/webp' | 'image/png';
    width?: number;
    height?: number;
    quality?: number;
    sha256?: string;
  };
  task: TaskSpec;
  viewport?: ViewportInfo;
  client_metrics?: Partial<ClientMetrics>;
  config?: ExtensionConfig;
  requestId?: string;
}

export interface SanitizeBeforeSendResult {
  verified: boolean;
  verification: PrivacyVerification;
  payload: AgentRequest;
  redactions: RedactionEntry[];
  detection_ms: number;
  redaction_ms: number;
}

/**
 * Primary Privacy Firewall entrypoint.
 *
 * MUST be invoked before any network communication.
 * Validates DOM and accessibility metadata, runs PII detection and redaction,
 * executes pre-flight privacy verification checks, and constructs a strictly
 * conformant AgentRequest payload.
 *
 * If verification fails (e.g. raw password or unredacted PII remains),
 * `verified` is false.
 */
export function sanitizeBeforeSend(
  input: SanitizeBeforeSendInput
): SanitizeBeforeSendResult {
  const elements = Array.isArray(input.dom)
    ? input.dom
    : (input.dom && Array.isArray(input.dom.elements) ? input.dom.elements : []);

  const pageTitle = !Array.isArray(input.dom) && input.dom?.page_title
    ? input.dom.page_title
    : 'Document';

  // 1. Redact elements locally
  const redactionResult = redactElements(elements);

  const title = redactString(pageTitle);
  const goal = redactString(input.task.goal);
  const manifest: RedactionEntry[] = [...redactionResult.manifest];
  for (const [field, result] of [['page_title', title], ['task_goal', goal]] as const) {
    for (const m of result.matches) {
      manifest.push({ element_id: '', field, category: m.category, action: 'mask', original_length: m.value.length });
    }
  }

  // 2. Perform strict local privacy verification
  const verification = verifyPrivacy(redactionResult.elements, manifest);

  // Caller-supplied ids are accepted only in an opaque format (UUID or prefix + number)
  const freshId = () =>
    typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `req_${Date.now()}`;
  const requestId =
    input.requestId && (UUID_RE.test(input.requestId) || OPAQUE_ID_RE.test(input.requestId))
      ? input.requestId
      : freshId();

  const defaultViewport: ViewportInfo = {
    width: 1280,
    height: 720,
    device_pixel_ratio: 1,
    scroll_x: 0,
    scroll_y: 0,
    url_origin: 'http://localhost',
  };

  const rawScreenshot = input.screenshot || {};
  let screenshotInfo: ScreenshotInfo;
  let base64 = '';

  if ('info' in rawScreenshot && rawScreenshot.info) {
    screenshotInfo = rawScreenshot.info;
    base64 = rawScreenshot.base64 || '';
  } else {
    screenshotInfo = {
      media_type: (rawScreenshot as { media_type?: 'image/webp' | 'image/png' }).media_type || 'image/png',
      width: (rawScreenshot as { width?: number }).width || 1280,
      height: (rawScreenshot as { height?: number }).height || 720,
      quality: (rawScreenshot as { quality?: number }).quality || (input.config?.screenshot_quality ?? 65),
      sha256: (rawScreenshot as { sha256?: string }).sha256 || '0000000000000000000000000000000000000000000000000000000000000000',
    };
    base64 = (rawScreenshot as { base64?: string }).base64 || '';
  }

  const clientMetrics: ClientMetrics = {
    capture_ms:
      'capture_ms' in rawScreenshot && typeof rawScreenshot.capture_ms === 'number'
        ? rawScreenshot.capture_ms
        : (input.client_metrics?.capture_ms ?? 0),
    detection_ms: redactionResult.detection_ms,
    redaction_ms: redactionResult.redaction_ms,
    model: KNOWN_MODELS.find(m => m === input.client_metrics?.model) ?? 'regex-v1',
    execution_provider: (['webgpu', 'wasm', 'cpu', 'none'] as const).find(p => p === input.client_metrics?.execution_provider) ?? 'cpu',
  };

  const payload: AgentRequest = {
    protocol_version: PROTOCOL_VERSION,
    request_id: requestId,
    timestamp_ms: Date.now(),
    // Redacted copy: the caller keeps the original goal for on-device use
    // Explicit allowlist: extra fields on the task object are never forwarded
    task: { goal: goal.value, allowed_actions: input.task.allowed_actions, max_steps: input.task.max_steps },
    viewport: input.viewport ? { ...input.viewport, url_origin: safeOrigin(input.viewport.url_origin) } : defaultViewport,
    screenshot: {
      ...screenshotInfo,
      media_type: screenshotInfo.media_type === 'image/webp' ? 'image/webp' : 'image/png',
      sha256: SHA256_RE.test(screenshotInfo.sha256) ? screenshotInfo.sha256 : '0'.repeat(64),
    },
    dom_context: {
      page_title: title.value,
      elements: redactionResult.elements,
    },
    redaction_manifest: manifest,
    privacy: {
      raw_pixels_sent: false,
      raw_dom_values_sent: false,
      verification,
    },
    client_metrics: clientMetrics,
    // In P0 MVP, raw screenshot pixel transmission is strictly omitted to prevent visual secret leakage.
    // Perception and reasoning operate on sanitized DOM structure, accessibility semantics,
    // bounding boxes, and viewport dimensions. Pixel-level canvas redaction is deferred to P2.
    image_base64: '',
  };

  // 3. Independent scan of the finished request; any finding blocks dispatch
  const residual = scanResidualPII(payload);
  verification.checks.push({
    name: 'no_residual_pii',
    passed: residual.length === 0,
    detail: residual.length > 0 ? `Possible unredacted values in: ${residual.slice(0, 5).join(', ')}` : undefined,
  });
  verification.passed = verification.passed && residual.length === 0;

  return {
    verified: verification.passed,
    verification,
    payload,
    redactions: manifest,
    detection_ms: redactionResult.detection_ms,
    redaction_ms: redactionResult.redaction_ms,
  };
}
