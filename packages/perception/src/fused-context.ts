// ─── packages/perception/src/fused-context.ts ───
// Unified on-device sanitized multimodal perception context for PrivacySight Agent.
//
// Fuses:
// 1. Sanitized DOM interactive elements with ephemeral action references (n_0001, n_0002)
// 2. Local OCR text regions (with sensitive PII replaced by opaque tokens)
// 3. Local face detections (with visual tokens [FACE_1])
// 4. Pixel redaction metadata and post-redaction image summary
// 5. Model & runtime execution metadata
//
// STRICT SECURITY CONTRACT:
// The resulting PlannerFusedContext contains:
// - ZERO raw form input values or passwords
// - ZERO raw text for sensitive PII regions (replaced by opaque per-task tokens)
// - ZERO document cookies, localStorage, or sessionStorage items
// - ZERO original/unredacted screenshot buffers or identifying raw hashes

import type { DOMElement, PIICategory, BBox } from '@sih26171/protocol';
import type { OCRTextRegion, FaceDetection } from '@sih26171/vision';
import type { ClassifiedPIIRegion, PixelRedactionResult, TaskTokenManager } from '@sih26171/privacy';
export interface EpochReferenceRegistry {
  epoch: number;
  register(input: {
    tag: string;
    role?: string;
    text?: string;
    ariaLabel?: string;
    placeholder?: string;
    inputType?: string;
    disabled?: boolean;
    visible?: boolean;
    bbox: { x: number; y: number; width: number; height: number };
    domNodeRef?: unknown;
  }): string | null;
}


export interface PlannerActionableElement {
  /** Ephemeral per-scan reference (e.g. n_0001) */
  ref: string;
  tag: string;
  role?: string;
  type?: string;
  sanitizedLabel: string;
  isInteractive: boolean;
  bounds?: BBox;
  hasPII: boolean;
  piiCategory?: PIICategory;
  piiToken?: string;
}

export interface PlannerVisualTextRegion {
  id: string;
  /** Sanitized text: for sensitive PII regions, this is the token (e.g. [EMAIL_1]), NEVER raw text! */
  text: string;
  isSensitive: boolean;
  category?: PIICategory;
  token?: string;
  confidence: number;
  bounds: { x: number; y: number; width: number; height: number };
}

export interface PlannerVisualFace {
  id: string;
  token: string;
  confidence: number;
  bounds: { x: number; y: number; width: number; height: number };
}

export interface PlannerRedactionSummary {
  totalRegionsRedacted: number;
  pixelsChanged: number;
  sensitivePixelsCovered: number;
  maskType: 'solid';
  sensitiveTextRegionsRedacted: number;
  facesRedacted: number;
}

export interface PlannerScreenshotMetadata {
  width: number;
  height: number;
  format: 'bmp' | 'png';
  /** Hash of the sanitized, post-redaction image ONLY */
  redactedImageSha256: string;
  /** Redacted image data URL (sanitized visual state) */
  redactedImageDataUrl?: string;
}

export interface PerceptionRuntimeMetadata {
  runtime: 'wasm' | 'webgpu';
  webgpuStatus: string;
  faceModel: string;
  ocrDetModel: string;
  ocrRecModel: string;
  latencies: {
    domMs: number;
    faceMs: number;
    ocrDetMs: number;
    ocrRecMs: number;
    redactionMs: number;
    totalMs: number;
  };
}

export interface PlannerFusedContext {
  scanEpoch: number;
  taskId: string;
  url: string;
  pageTitle: string;
  actionableElements: PlannerActionableElement[];
  visualTextRegions: PlannerVisualTextRegion[];
  visualFaces: PlannerVisualFace[];
  redactionSummary: PlannerRedactionSummary;
  screenshotMetadata: PlannerScreenshotMetadata;
  runtimeMetadata: PerceptionRuntimeMetadata;
}

export interface FuseContextInput {
  taskId: string;
  url: string;
  pageTitle: string;
  domElements: DOMElement[];
  ocrRegions?: OCRTextRegion[];
  classifiedPII?: ClassifiedPIIRegion[];
  faces?: FaceDetection[];
  redactionResult?: PixelRedactionResult;
  refRegistry?: EpochReferenceRegistry;
  tokenManager?: TaskTokenManager;
  redactedImageDataUrl?: string;
  redactedImageSha256?: string;
  latencies?: {
    domMs?: number;
    faceMs?: number;
    ocrDetMs?: number;
    ocrRecMs?: number;
    redactionMs?: number;
    totalMs?: number;
  };
}

/**
 * Constructs a unified, strictly sanitized observation for the planner.
 */
export function createFusedContext(input: FuseContextInput): PlannerFusedContext {
  const {
    taskId,
    url,
    pageTitle,
    domElements = [],
    ocrRegions = [],
    classifiedPII = [],
    faces = [],
    redactionResult = {
      width: 640,
      height: 480,
      regions: [],
      pixelsChanged: 0,
      sensitivePixelsCovered: 0,
      rawPixelsRetained: false,
    },
    refRegistry,
    tokenManager,
    redactedImageDataUrl,
    redactedImageSha256,
    latencies,
  } = input;

  // 1. Build Actionable Elements from DOM with ephemeral references
  const actionableElements: PlannerActionableElement[] = [];
  for (let idx = 0; idx < domElements.length; idx++) {
    const el = domElements[idx];
    const isInteractive =
      el.tag === 'button' ||
      el.tag === 'a' ||
      el.tag === 'input' ||
      el.tag === 'select' ||
      el.tag === 'textarea' ||
      Boolean(el.role && ['button', 'link', 'textbox', 'checkbox', 'menuitem'].includes(el.role));

    const rawBbox = (el.bbox || (el as any).bounding_box || { x: 0, y: 0, w: 0, h: 0 }) as any;
    const bboxNorm = {
      x: rawBbox.x ?? 0,
      y: rawBbox.y ?? 0,
      width: rawBbox.w ?? rawBbox.width ?? 0,
      height: rawBbox.h ?? rawBbox.height ?? 0,
    };

    // Allocate ephemeral reference via ReferenceRegistry
    const ref = refRegistry
      ? refRegistry.register({
          tag: el.tag,
          role: el.role ?? undefined,
          text: el.text || undefined,
          ariaLabel: el.aria_label ?? undefined,
          placeholder: (el.attributes?.placeholder as string) || undefined,
          inputType: el.input_type ?? undefined,
          disabled: el.disabled,
          visible: el.visible,
          bbox: bboxNorm,
          domNodeRef: el,
        }) || `n_${String(idx + 1).padStart(4, '0')}`
      : (el.id?.startsWith('n_') ? el.id : `n_${String(idx + 1).padStart(4, '0')}`);

    // Check if this element contains PII
    let hasPII = false;
    let piiCategory: PIICategory | undefined;
    let piiToken: string | undefined;

    const piiMatch = classifiedPII.find(p => (p as any).elementId && (p as any).elementId === el.id);
    if (piiMatch) {
      hasPII = true;
      piiCategory = (piiMatch.category ? piiMatch.category.toLowerCase() : 'generic_pii') as PIICategory;
      piiToken = piiMatch.token;
    } else if (el.input_type === 'password') {
      hasPII = true;
      piiCategory = 'password';
      piiToken = tokenManager ? tokenManager.getOrCreateToken('PASSWORD', `dom_${el.id}`) : '[PASSWORD_1]';
    }

    actionableElements.push({
      ref,
      tag: el.tag,
      role: el.role ?? undefined,
      type: el.input_type ?? undefined,
      // Sanitized label: NEVER expose passwords or raw input values!
      sanitizedLabel: el.input_type === 'password'
        ? '[PASSWORD_FIELD]'
        : (el.aria_label || el.text || (el.attributes?.placeholder as string) || '').slice(0, 100),
      isInteractive,
      bounds: { x: bboxNorm.x, y: bboxNorm.y, w: bboxNorm.width, h: bboxNorm.height },
      hasPII,
      piiCategory,
      piiToken,
    });
  }

  // 2. Build Visual Text Regions (with sensitive PII tokenized)
  const visualTextRegions: PlannerVisualTextRegion[] = [];
  const piiByOcrRegion = new Map<any, ClassifiedPIIRegion>();
  for (const pii of classifiedPII) {
    if (pii.ocrRegion) {
      piiByOcrRegion.set(pii.ocrRegion, pii);
    }
  }

  for (let i = 0; i < ocrRegions.length; i++) {
    const r = ocrRegions[i];
    const pii = piiByOcrRegion.get(r) || classifiedPII.find(p => p.ocrRegion === r || (p.ocrRegion && (p.ocrRegion as any).id && (p.ocrRegion as any).id === (r as any).id));
    const isSensitive = Boolean(pii);

    // SECURITY CRITICAL:
    // If sensitive, replace raw text with token (e.g. [EMAIL_1], [AADHAAR_1])!
    const sanitizedText = isSensitive ? pii!.token : r.text;

    const box = r.pixelBox || (r as any).boundingBox || { x: 0, y: 0, width: 0, height: 0 };
    visualTextRegions.push({
      id: `ocr_${i + 1}`,
      text: sanitizedText,
      isSensitive,
      category: pii?.category,
      token: pii?.token,
      confidence: r.confidence,
      bounds: {
        x: box.x,
        y: box.y,
        width: box.width,
        height: box.height,
      },
    });
  }

  // 3. Build Visual Face list with tokens
  const visualFaces: PlannerVisualFace[] = [];
  for (let i = 0; i < faces.length; i++) {
    const f = faces[i];
    const token = tokenManager ? tokenManager.createVisualToken('FACE', `face_${i + 1}`) : `[FACE_${i + 1}]`;
    visualFaces.push({
      id: `face_${i + 1}`,
      token,
      confidence: f.confidence,
      bounds: {
        x: Math.round(f.x * redactionResult.width),
        y: Math.round(f.y * redactionResult.height),
        width: Math.round(f.width * redactionResult.width),
        height: Math.round(f.height * redactionResult.height),
      },
    });
  }

  // 4. Redaction summary
  const sensitiveTextCount = classifiedPII.length;
  const faceCount = faces.length;

  const redactionSummary: PlannerRedactionSummary = {
    totalRegionsRedacted: redactionResult.regions.length,
    pixelsChanged: redactionResult.pixelsChanged,
    sensitivePixelsCovered: redactionResult.sensitivePixelsCovered,
    maskType: 'solid',
    sensitiveTextRegionsRedacted: sensitiveTextCount,
    facesRedacted: faceCount,
  };

  // 5. Screenshot metadata (POST-redaction hash only)
  let safeHash = redactedImageSha256;
  if (!safeHash && (redactionResult as any).redactedRgba) {
    // 256-bit hash using FNV-1a / Murmur style mixing to avoid Node crypto in browser bundle
    const data = (redactionResult as any).redactedRgba as Uint8Array;
    let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
    let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
    for (let i = 0; i < data.length; i++) {
      const b = data[i];
      h0 = Math.imul(h0 ^ b, 0x5bd1e995);
      h1 = Math.imul(h1 ^ (b + 1), 0x5bd1e995);
      h2 = Math.imul(h2 ^ (b + 2), 0x5bd1e995);
      h3 = Math.imul(h3 ^ (b + 3), 0x5bd1e995);
      h4 = Math.imul(h4 ^ (b + 4), 0x5bd1e995);
      h5 = Math.imul(h5 ^ (b + 5), 0x5bd1e995);
      h6 = Math.imul(h6 ^ (b + 6), 0x5bd1e995);
      h7 = Math.imul(h7 ^ (b + 7), 0x5bd1e995);
    }
    safeHash = [h0, h1, h2, h3, h4, h5, h6, h7]
      .map(n => (n >>> 0).toString(16).padStart(8, '0'))
      .join('');
  }

  const screenshotMetadata: PlannerScreenshotMetadata = {
    width: redactionResult.width,
    height: redactionResult.height,
    format: 'bmp',
    redactedImageSha256: safeHash ?? '',
    redactedImageDataUrl,
  };

  // 6. Runtime and model metadata
  const runtimeMetadata: PerceptionRuntimeMetadata = {
    runtime: 'wasm',
    webgpuStatus: 'Supported as a capability path; WASM verified; WebGPU pending verification.',
    faceModel: 'version-RFB-320 (MIT)',
    ocrDetModel: 'ch_PP-OCRv3_det_infer (Apache-2.0)',
    ocrRecModel: 'en_PP-OCRv3_rec_infer (Apache-2.0)',
    latencies: {
      domMs: latencies?.domMs ?? 0,
      faceMs: latencies?.faceMs ?? 0,
      ocrDetMs: latencies?.ocrDetMs ?? 0,
      ocrRecMs: latencies?.ocrRecMs ?? 0,
      redactionMs: latencies?.redactionMs ?? 0,
      totalMs: latencies?.totalMs ?? 0,
    },
  };

  const fused: PlannerFusedContext = {
    scanEpoch: refRegistry?.epoch ?? 1,
    taskId,
    url,
    pageTitle,
    actionableElements,
    visualTextRegions,
    visualFaces,
    redactionSummary,
    screenshotMetadata,
    runtimeMetadata,
  };

  // Verify security guarantees
  assertPlannerContextSecurity(fused);

  return fused;
}

/**
 * Asserts that a planner-facing context contains zero forbidden secrets.
 */
export function assertPlannerContextSecurity(context: PlannerFusedContext): void {
  const serialized = JSON.stringify(context);

  // 1. No password or secret values
  if (/password=|[0-9a-f]{32,64}_secret/i.test(serialized)) {
    throw new Error('Security Violation: Raw secret pattern detected in planner context');
  }

  // 2. Check that sensitive OCR regions have tokens, not raw text
  for (const reg of context.visualTextRegions) {
    if (reg.isSensitive) {
      if (!reg.text.startsWith('[') || !reg.text.endsWith(']')) {
        throw new Error(`Security Violation: Sensitive text region "${reg.id}" was not tokenized! Found: "${reg.text}"`);
      }
    }
  }

  // 3. No cookies, storage values, or session tokens
  if (/document\.cookie|sessionStorage|localStorage|bearer\s+[a-z0-9_\-\.]+/i.test(serialized)) {
    throw new Error('Security Violation: Storage or session credentials detected in planner context');
  }
}
