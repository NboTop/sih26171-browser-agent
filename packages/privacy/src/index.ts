// ─── packages/privacy/src/index.ts ───
export { detectPIIInText, detectPIIInElement, detectAllPII, type PIIMatch } from './pii-detector.js';
export { scanResidualPII } from './residual-scan.js';
export { aliasElementIds, type AliasedRequest } from './id-alias.js';
export { redactElements, verifyPrivacy, redactString, type RedactionResult as DOMRedactionResult, type RedactionResult } from './redactor.js';
export {
  sanitizeBeforeSend,
  type SanitizeBeforeSendInput,
  type SanitizeBeforeSendResult,
} from './sanitizer.js';
export {
  redactPixelRegions,
  validateRgbaBuffer,
  type PixelRegion,
  type RedactionResult as PixelRedactionResult,
  type MaskColor,
  type RedactionOptions,
} from './pixel-redactor.js';
export {
  verifyEgressPayload,
  assertSafeEgress,
  type EgressInspectionTarget,
  type EgressVerificationResult,
} from './egress-verifier.js';
export {
  TaskTokenManager,
  type TokenCategory,
  type TokenEntry,
} from './token-map.js';
export {
  classifyOCRRegions,
  validateVerhoeff,
  type ClassifiedPIIRegion,
  type ClassificationContext,
} from './ocr-pii-classifier.js';
export {
  TaskTokenVault,
  parseOriginComponents,
  type ParsedOriginComponents,
  type VaultStoreOptions,
  type VaultResolveContext,
  type VaultResolutionResult,
  type VaultFieldType,
  type VaultFailureReason,
  type SafeVaultAuditEntry,
} from './token-vault.js';


