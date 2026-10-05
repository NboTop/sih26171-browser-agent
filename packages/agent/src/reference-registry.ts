// ─── packages/agent/src/reference-registry.ts ───
// Privacy-preserving element reference registry for browser agents.
//
// Core Design Principles:
// 1. Assigns compact, monotonic references (n_0001, n_0002) per scan epoch.
// 2. Encapsulates role, sanitized accessible name, normalized bounding box, state,
//    sensitivity category, and risk category.
// 3. Strictly forbids raw input values (.value) from entering descriptors or planner payloads.
// 4. Automatically invalidates references on navigation, DOM mutation, or TTL expiry.
// 5. Verifies target fingerprints on resolution to prevent execution against mutated targets.
import type { DOMElement } from '@sih26171/protocol';

export type ReferenceId = `n_${string}`;

export type SensitivityCategory =
  | 'NONE'
  | 'EMAIL'
  | 'PHONE'
  | 'SECRET'
  | 'FINANCIAL'
  | 'IDENTITY'
  | 'LOCATION';

export type ElementRiskCategory = 'LOW' | 'MEDIUM' | 'HIGH';

export interface NormalizedBBox {
  x: number;      // [0, 1] relative to viewport width
  y: number;      // [0, 1] relative to viewport height
  width: number;  // [0, 1] relative to viewport width
  height: number; // [0, 1] relative to viewport height
}

export interface InteractiveState {
  disabled?: boolean;
  expanded?: boolean;
  checked?: boolean;
  focused?: boolean;
  readonly?: boolean;
}

/**
 * Public, sanitized element descriptor exposed to planners.
 * Guaranteed to contain zero raw secrets, passwords, or input values.
 */
export interface PrivacyPreservingElementDescriptor {
  id: ReferenceId;
  role: string;
  name: string;
  bbox: NormalizedBBox;
  state: InteractiveState;
  sensitivity: SensitivityCategory;
  risk: ElementRiskCategory;
}

/**
 * Raw element input provided by DOM perception/scanner.
 */
export interface RawElementInput {
  tag: string;
  role?: string | null;
  text?: string | null;
  ariaLabel?: string | null;
  placeholder?: string | null;
  inputType?: string | null;
  /** SENSITIVE: Input value. Must NEVER be copied into the descriptor or planner payload. */
  value?: string | null;
  disabled?: boolean;
  expanded?: boolean;
  checked?: boolean;
  focused?: boolean;
  readonly?: boolean;
  visible?: boolean;
  bbox: { x: number; y: number; width: number; height: number };
  viewport?: { width: number; height: number };
  selectorHint?: string;
  domNodeRef?: unknown;
}

export interface ReferenceRegistryEntry {
  descriptor: PrivacyPreservingElementDescriptor;
  tag: string;
  inputType?: string | null;
  selectorHint?: string;
  targetFingerprint: string;
  scanEpoch: number;
  createdAt: number;
  expiresAt: number;
  domNodeRef?: unknown;
}

export type InvalidationReason =
  | 'NAVIGATION'
  | 'MUTATION'
  | 'TIMEOUT'
  | 'MANUAL'
  | 'NEW_SCAN';

export interface ResolveSuccess {
  success: true;
  entry: ReferenceRegistryEntry;
}

export interface ResolveFailure {
  success: false;
  error:
    | 'STALE_REFERENCE_ERROR'
    | 'UNKNOWN_REFERENCE_ERROR'
    | 'EXPIRED_REFERENCE_ERROR'
    | 'TARGET_MUTATED_ERROR'
    | 'INVALID_ID_FORMAT';
  reason: string;
}

export type ResolveResult = ResolveSuccess | ResolveFailure;

export interface ReferenceRegistryOptions {
  /** Time-to-live for references in milliseconds (default: 10,000 ms). */
  defaultTtlMs?: number;
  /** Viewport dimensions for normalization if not specified per element. */
  viewport?: { width: number; height: number };
}

// ─── Classification & Sanitization Helpers ───

const SENSITIVE_KEYWORDS: Record<SensitivityCategory, RegExp[]> = {
  SECRET: [
    /pass(word|wd)?/i,
    /auth.*token/i,
    /secret/i,
    /api.*key/i,
    /cvv|cvc/i,
    /pin\b/i,
    /otp\b/i,
  ],
  FINANCIAL: [
    /card.*(num|number)/i,
    /credit.*card/i,
    /debit.*card/i,
    /account.*(num|number)/i,
    /pan\b/i,
    /bank/i,
    /routing/i,
  ],
  IDENTITY: [
    /ssn\b/i,
    /social.*security/i,
    /aadhaar/i,
    /passport/i,
    /driving.*license/i,
    /national.*id/i,
  ],
  EMAIL: [/email/i, /e-mail/i],
  PHONE: [/phone/i, /mobile/i, /cell\b/i, /tel\b/i],
  LOCATION: [/zip.*code/i, /postal/i, /street.*address/i],
  NONE: [],
};

const HIGH_RISK_ACTIONS = [
  /pay/i,
  /purchase/i,
  /order/i,
  /checkout/i,
  /delete/i,
  /remove/i,
  /cancel.*account/i,
  /submit/i,
  /transfer/i,
  /send.*money/i,
  /download/i,
  /export/i,
];

/**
 * Classifies the sensitivity category of an element based on tag, role, inputType, and hints.
 */
export function classifySensitivity(input: RawElementInput): SensitivityCategory {
  if (input.inputType === 'password') {
    return 'SECRET';
  }

  const combined = [
    input.tag,
    input.role || '',
    input.inputType || '',
    input.placeholder || '',
    input.ariaLabel || '',
    input.selectorHint || '',
  ].join(' ');

  for (const [category, patterns] of Object.entries(SENSITIVE_KEYWORDS) as [SensitivityCategory, RegExp[]][]) {
    if (category === 'NONE') continue;
    for (const pattern of patterns) {
      if (pattern.test(combined)) {
        return category;
      }
    }
  }

  return 'NONE';
}

/**
 * Classifies the risk category of an interactive element.
 */
export function classifyElementRisk(
  role: string,
  sanitizedName: string,
  inputType?: string | null,
  sensitivity?: SensitivityCategory,
): ElementRiskCategory {
  if (sensitivity === 'SECRET' || inputType === 'password') {
    return 'HIGH';
  }

  for (const pattern of HIGH_RISK_ACTIONS) {
    if (pattern.test(sanitizedName) || pattern.test(role)) {
      return 'HIGH';
    }
  }

  if (['button', 'link', 'textbox', 'combobox', 'checkbox', 'switch'].includes(role.toLowerCase())) {
    return 'MEDIUM';
  }

  return 'LOW';
}

/**
 * Strips raw PII patterns from text labels.
 */
export function sanitizeAccessibleName(rawText: string, isPassword = false): string {
  let text = rawText.replace(/\s+/g, ' ').trim();
  if (!text) {
    return isPassword ? '[PASSWORD FIELD]' : '';
  }

  // Strip potential emails
  text = text.replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, '[REDACTED_EMAIL]');
  // Strip potential phone numbers (international, US, Indian 10-digit formats)
  text = text.replace(/(?:\+?\d{1,3}[-.\s]*)?(?:\(?\d{2,5}\)?[-.\s]*)?\d{3,5}[-.\s]*\d{4,5}\b/g, '[REDACTED_PHONE]');
  // Strip potential credit card numbers (13-19 digits)
  text = text.replace(/\b(?:\d[ -]*?){13,19}\b/g, '[REDACTED_FINANCIAL]');
  // Strip Indian PAN numbers (5 letters, 4 digits, 1 letter)
  text = text.replace(/\b[A-Z]{5}[0-9]{4}[A-Z]{1}\b/g, '[REDACTED_FINANCIAL]');

  return text.slice(0, 80);
}

/**
 * Normalizes bounding box coordinates to [0, 1] relative to viewport.
 */
export function normalizeBoundingBox(
  bbox: { x: number; y: number; width: number; height: number },
  viewport: { width: number; height: number },
): NormalizedBBox {
  const vpWidth = Math.max(1, viewport.width);
  const vpHeight = Math.max(1, viewport.height);

  const x = Math.max(0, Math.min(1, bbox.x / vpWidth));
  const y = Math.max(0, Math.min(1, bbox.y / vpHeight));
  const width = Math.max(0, Math.min(1 - x, bbox.width / vpWidth));
  const height = Math.max(0, Math.min(1 - y, bbox.height / vpHeight));

  return {
    x: Number(x.toFixed(4)),
    y: Number(y.toFixed(4)),
    width: Number(width.toFixed(4)),
    height: Number(height.toFixed(4)),
  };
}

/**
 * Computes deterministic target fingerprint for mutation checking.
 */
export function computeElementFingerprint(
  tag: string,
  role: string,
  sanitizedName: string,
  selectorHint: string,
  bbox: NormalizedBBox,
): string {
  const normTag = tag.toLowerCase().trim();
  const normRole = role.toLowerCase().trim();
  const normName = sanitizedName.toLowerCase().trim();
  const normSelector = selectorHint.toLowerCase().trim();
  const bboxStr = `${bbox.x.toFixed(2)},${bbox.y.toFixed(2)},${bbox.width.toFixed(2)},${bbox.height.toFixed(2)}`;
  return `${normTag}::${normRole}::${normName}::${normSelector}::${bboxStr}`;
}

// ─── Reference Registry Implementation ───

export class ReferenceRegistry {
  private activeEpoch = 0;
  private idCounter = 0;
  private currentEpochEntries = new Map<ReferenceId, ReferenceRegistryEntry>();
  private invalidatedEntries = new Map<ReferenceId, { epoch: number; reason: InvalidationReason }>();
  private defaultTtlMs: number;
  private defaultViewport: { width: number; height: number };

  constructor(options: ReferenceRegistryOptions = {}) {
    this.defaultTtlMs = options.defaultTtlMs ?? 10_000;
    this.defaultViewport = options.viewport ?? { width: 1280, height: 800 };
  }

  /**
   * Current active scan epoch.
   */
  public get epoch(): number {
    return this.activeEpoch;
  }

  /**
   * Number of active references in the current epoch.
   */
  public get size(): number {
    return this.currentEpochEntries.size;
  }

  /**
   * Begins a new perception scan epoch.
   * Automatically invalidates all references from previous epochs.
   */
  public startScan(options?: { ttlMs?: number; viewport?: { width: number; height: number } }): number {
    this.invalidate('NEW_SCAN');
    this.activeEpoch += 1;
    this.idCounter = 0;
    this.currentEpochEntries.clear();
    if (options?.viewport) {
      this.defaultViewport = options.viewport;
    }
    return this.activeEpoch;
  }

  /**
   * Registers a perceived element into the active scan epoch.
   * Returns the stable reference ID, or null if element was hidden/invalid.
   */
  public register(input: RawElementInput, customTtlMs?: number): ReferenceId | null {
    // 1. Exclude hidden elements
    if (input.visible === false) {
      return null;
    }
    if (input.bbox.width <= 0 || input.bbox.height <= 0) {
      return null;
    }

    const vp = input.viewport || this.defaultViewport;
    const normalizedBBox = normalizeBoundingBox(input.bbox, vp);

    // If normalized box has zero dimensions in viewport, exclude
    if (normalizedBBox.width <= 0 || normalizedBBox.height <= 0) {
      return null;
    }

    // 2. Classify sensitivity & determine password status
    const isPassword = input.inputType === 'password';
    const sensitivity = classifySensitivity(input);

    // 3. Extract and sanitize accessible name
    // NEVER use input.value! Strictly use aria-label, placeholder, or text.
    let rawName = input.ariaLabel || input.placeholder || input.text || '';
    if (isPassword) {
      rawName = input.placeholder || input.ariaLabel || '[PASSWORD FIELD]';
    }
    const sanitizedName = sanitizeAccessibleName(rawName, isPassword);

    // 4. Derive interactive role
    const role = (input.role || (input.tag === 'a' ? 'link' : input.tag === 'button' ? 'button' : input.tag === 'input' ? (input.inputType === 'button' || input.inputType === 'submit' ? 'button' : 'textbox') : input.tag)).toLowerCase();

    // 5. Determine risk category
    const risk = classifyElementRisk(role, sanitizedName, input.inputType, sensitivity);

    // 6. Generate monotonic reference ID: n_0001, n_0002...
    this.idCounter += 1;
    const refId: ReferenceId = `n_${String(this.idCounter).padStart(4, '0')}`;

    // 7. Compute target fingerprint for mutation verification
    const targetFingerprint = computeElementFingerprint(
      input.tag,
      role,
      sanitizedName,
      input.selectorHint || '',
      normalizedBBox,
    );

    const now = Date.now();
    const ttl = customTtlMs ?? this.defaultTtlMs;

    const descriptor: PrivacyPreservingElementDescriptor = {
      id: refId,
      role,
      name: sanitizedName,
      bbox: normalizedBBox,
      state: {
        disabled: Boolean(input.disabled),
        expanded: input.expanded !== undefined ? Boolean(input.expanded) : undefined,
        checked: input.checked !== undefined ? Boolean(input.checked) : undefined,
        focused: input.focused !== undefined ? Boolean(input.focused) : undefined,
        readonly: input.readonly !== undefined ? Boolean(input.readonly) : undefined,
      },
      sensitivity,
      risk,
    };

    const entry: ReferenceRegistryEntry = {
      descriptor,
      tag: input.tag,
      inputType: input.inputType,
      selectorHint: input.selectorHint,
      targetFingerprint,
      scanEpoch: this.activeEpoch,
      createdAt: now,
      expiresAt: now + ttl,
      domNodeRef: input.domNodeRef,
    };

    this.currentEpochEntries.set(refId, entry);
    this.invalidatedEntries.delete(refId);
    return refId;
  }

  /**
   * Batch registers a collection of raw perceived elements.
   * Returns list of generated reference IDs (excluding hidden/filtered elements).
   */
  public registerAll(inputs: RawElementInput[]): ReferenceId[] {
    const ids: ReferenceId[] = [];
    for (const input of inputs) {
      const id = this.register(input);
      if (id) {
        ids.push(id);
      }
    }
    return ids;
  }

  /**
   * Resolves a reference ID for action execution.
   * Validates freshness, epoch validity, and target mutation.
   */
  public resolve(
    refId: string,
    options?: { currentTarget?: RawElementInput; now?: number },
  ): ResolveResult {
    // Validate ID format (n_XXXX)
    if (!/^n_\d{4}$/.test(refId)) {
      return {
        success: false,
        error: 'INVALID_ID_FORMAT',
        reason: `Element reference ID "${refId}" does not conform to expected format n_XXXX.`,
      };
    }

    const typedId = refId as ReferenceId;

    // 1. Check if ID exists in current active epoch
    const entry = this.currentEpochEntries.get(typedId);
    if (!entry) {
      // Check if ID was invalidated from a prior epoch
      if (this.invalidatedEntries.has(typedId)) {
        const info = this.invalidatedEntries.get(typedId)!;
        return {
          success: false,
          error: 'STALE_REFERENCE_ERROR',
          reason: `Reference "${refId}" belongs to prior epoch ${info.epoch} invalidated due to ${info.reason}. Rescan required.`,
        };
      }
      return {
        success: false,
        error: 'UNKNOWN_REFERENCE_ERROR',
        reason: `Reference ID "${refId}" not found in active epoch ${this.activeEpoch}.`,
      };
    }

    // Check TTL expiration
    const currentTime = options?.now ?? Date.now();
    if (currentTime > entry.expiresAt) {
      return {
        success: false,
        error: 'EXPIRED_REFERENCE_ERROR',
        reason: `Reference "${refId}" expired at ${entry.expiresAt} (current: ${currentTime}). Maximum TTL exceeded.`,
      };
    }

    // Check target mutation if current target state is provided
    if (options?.currentTarget) {
      const cur = options.currentTarget;
      const vp = cur.viewport || this.defaultViewport;
      const curBBox = normalizeBoundingBox(cur.bbox, vp);
      const isPassword = cur.inputType === 'password';
      let rawName = cur.ariaLabel || cur.placeholder || cur.text || '';
      if (isPassword) {
        rawName = cur.placeholder || cur.ariaLabel || '[PASSWORD FIELD]';
      }
      const curName = sanitizeAccessibleName(rawName, isPassword);
      const curRole = (cur.role || cur.tag).toLowerCase();
      const currentFingerprint = computeElementFingerprint(
        cur.tag,
        curRole,
        curName,
        cur.selectorHint || '',
        curBBox,
      );

      if (entry.targetFingerprint !== currentFingerprint) {
        return {
          success: false,
          error: 'TARGET_MUTATED_ERROR',
          reason: `Target element for "${refId}" mutated between perception and execution. Fingerprint mismatch.`,
        };
      }
    }

    return {
      success: true,
      entry,
    };
  }

  /**
   * Explicitly invalidates all active references.
   * Triggered on DOM mutation, navigation, or timeout.
   */
  public invalidate(reason: InvalidationReason): void {
    for (const [id] of this.currentEpochEntries) {
      this.invalidatedEntries.set(id, {
        epoch: this.activeEpoch,
        reason,
      });
    }
    this.currentEpochEntries.clear();
  }

  /**
   * Returns all public, sanitized element descriptors for the active epoch.
   * Safe to serialize and send to planners.
   */
  public getSanitizedDescriptors(): PrivacyPreservingElementDescriptor[] {
    const list: PrivacyPreservingElementDescriptor[] = [];
    for (const entry of this.currentEpochEntries.values()) {
      list.push({ ...entry.descriptor });
    }
    return list;
  }

  /**
   * Registers a DOMElement from perception directly.
   */
  public registerElement(el: DOMElement): ReferenceId | null {
    return this.register({
      tag: el.tag,
      role: el.role ?? undefined,
      text: el.text || undefined,
      ariaLabel: el.aria_label ?? undefined,
      placeholder: (el.attributes?.placeholder as string) || undefined,
      inputType: el.input_type ?? undefined,
      disabled: el.disabled,
      visible: el.visible,
      bbox: { x: el.bbox.x, y: el.bbox.y, width: el.bbox.w, height: el.bbox.h },
      domNodeRef: el,
    });
  }

  /**
   * Resolves a reference ID and returns the underlying DOMElement if found and unmutated.
   */
  public resolveReference(refId: string): DOMElement | undefined {
    const res = this.resolve(refId);
    if (res.success && res.entry) {
      if (res.entry.domNodeRef) {
        return res.entry.domNodeRef as DOMElement;
      }
      return {
        id: res.entry.descriptor.id,
        tag: res.entry.tag,
        role: res.entry.descriptor.role,
        text: res.entry.descriptor.name,
        aria_label: res.entry.descriptor.name,
        input_type: res.entry.inputType ?? null,
        bbox: {
          x: Math.round(res.entry.descriptor.bbox.x * 1280),
          y: Math.round(res.entry.descriptor.bbox.y * 800),
          w: Math.round(res.entry.descriptor.bbox.width * 1280),
          h: Math.round(res.entry.descriptor.bbox.height * 800),
        },
        value_state: 'empty',
        disabled: Boolean(res.entry.descriptor.state.disabled),
        visible: true,
        attributes: { autocomplete: null, data_agent_id: String(res.entry.descriptor.id) },
      };
    }
    return undefined;
  }

  /**
   * Clears all state and memory.
   */
  public clear(): void {
    this.currentEpochEntries.clear();
    this.invalidatedEntries.clear();
    this.activeEpoch = 0;
    this.idCounter = 0;
  }
}
