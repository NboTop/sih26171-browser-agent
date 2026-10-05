// ─── packages/privacy/src/ocr-pii-classifier.ts ───
// Contextual PII classifier for OCR text regions and fused DOM perception.
//
// Classifies visual text into PII categories with high precision:
// - Indian Aadhaar: Verhoeff checksum validation + contextual labels ('Aadhaar', 'UID')
// - Indian PAN: Strict 10-char format + holder entity status check + context
// - Phone: Indian +91 / 10-digit mobile patterns + context
// - Email: RFC-compliant email detection
// - Government IDs, Financial, Names, Passwords
// - Rejects ordinary numbers, status codes, reference IDs, and public labels.

import type { PIICategory, DOMElement } from '@sih26171/protocol';
import { TaskTokenManager, type TokenCategory } from './token-map.js';

export interface OCRNormalizedBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface OCRPixelBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface OCRTextRegion {
  text: string;
  confidence: number;
  box: OCRNormalizedBox;
  pixelBox: OCRPixelBox;
  detConfidence: number;
  recConfidence: number;
}

// ─── Verhoeff Checksum Algorithm (Indian Aadhaar) ───
const VERHOEFF_D = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 2, 3, 4, 0, 6, 7, 8, 9, 5],
  [2, 3, 4, 0, 1, 7, 8, 9, 5, 6],
  [3, 4, 0, 1, 2, 8, 9, 5, 6, 7],
  [4, 0, 1, 2, 3, 9, 5, 6, 7, 8],
  [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
  [6, 5, 9, 8, 7, 1, 0, 4, 3, 2],
  [7, 6, 5, 9, 8, 2, 1, 0, 4, 3],
  [8, 7, 6, 5, 9, 3, 2, 1, 0, 4],
  [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
];

const VERHOEFF_P = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 5, 7, 6, 2, 8, 3, 0, 9, 4],
  [5, 8, 0, 3, 7, 9, 6, 1, 4, 2],
  [8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
  [9, 4, 5, 3, 1, 2, 6, 8, 7, 0],
  [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
  [2, 7, 9, 3, 8, 0, 6, 4, 1, 5],
  [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
];

/**
 * Validates a 12-digit numeric string against the official Verhoeff checksum.
 */
export function validateVerhoeff(digitsStr: string): boolean {
  const clean = digitsStr.replace(/\D/g, '');
  if (clean.length !== 12) return false;

  let c = 0;
  const digits = clean.split('').map(Number).reverse();
  for (let i = 0; i < digits.length; i++) {
    c = VERHOEFF_D[c][VERHOEFF_P[i % 8][digits[i]]];
  }
  return c === 0;
}

export interface ClassifiedPIIRegion {
  /** PII category conforming to protocol */
  category: PIICategory;
  /** Overall confidence [0, 1] */
  confidence: number;
  /** Source of detection */
  source: 'ocr' | 'dom' | 'fused';
  /** Opaque per-task token (e.g. [EMAIL_1], [AADHAAR_1]) */
  token: string;
  /** Bounding box in source screenshot pixel coordinates */
  boundingBox: OCRPixelBox;
  /** Bounding box normalized [0, 1] */
  normalizedBox: OCRNormalizedBox;
  /** Detailed reason for classification */
  reason: string;
  /** Associated OCR text region */
  ocrRegion?: OCRTextRegion;
}

export interface ClassificationContext {
  /** Optional DOM elements on the page */
  domElements?: DOMElement[];
  /** Optional form field labels or page context */
  fieldLabels?: string[];
  /** Per-task token manager */
  tokenManager: TaskTokenManager;
}

/**
 * Classifies OCR text regions into sensitive PII categories.
 */
export function classifyOCRRegions(
  regions: OCRTextRegion[],
  context: ClassificationContext,
): ClassifiedPIIRegion[] {
  const results: ClassifiedPIIRegion[] = [];
  const tokenManager = context.tokenManager;

  for (const region of regions) {
    const text = region.text.trim();
    if (!text) continue;

    // 1. Email Check
    const emailMatch = text.match(/[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/);
    if (emailMatch) {
      const emailVal = emailMatch[0];
      const token = tokenManager.getOrCreateToken('EMAIL', emailVal);
      results.push({
        category: 'email',
        confidence: Math.max(0.95, region.confidence),
        source: 'ocr',
        token,
        boundingBox: region.pixelBox,
        normalizedBox: region.box,
        reason: `Valid RFC email format matched: "${emailVal}"`,
        ocrRegion: region,
      });
      continue;
    }

    // 2. Indian Aadhaar Check
    // Contextual label or strict 12-digit Verhoeff
    const hasAadhaarLabel = /aadhaar|aadhar|uidai|uid\b/i.test(text);
    const digits12Match = text.match(/\b\d{4}[\s\-]?\d{4}[\s\-]?\d{4}\b/);

    if (digits12Match) {
      const rawDigits = digits12Match[0];
      const cleanDigits = rawDigits.replace(/\D/g, '');
      const passesVerhoeff = validateVerhoeff(cleanDigits);

      if (hasAadhaarLabel || passesVerhoeff) {
        const token = tokenManager.getOrCreateToken('AADHAAR', cleanDigits);
        const confidence = passesVerhoeff && hasAadhaarLabel ? 0.99 : (hasAadhaarLabel ? 0.92 : 0.88);
        const reason = passesVerhoeff && hasAadhaarLabel
          ? `Verhoeff-validated 12-digit Aadhaar number with contextual label`
          : hasAadhaarLabel
            ? `12-digit identifier under contextual Aadhaar label: "${rawDigits}"`
            : `12-digit number passing official Verhoeff checksum algorithm`;

        results.push({
          category: 'government_id',
          confidence: Math.max(confidence, region.confidence),
          source: 'ocr',
          token,
          boundingBox: region.pixelBox,
          normalizedBox: region.box,
          reason,
          ocrRegion: region,
        });
        continue;
      }
      // If 12 digits but NOT labeled and FAILS Verhoeff: preserve as ordinary number!
    }

    // 3. Phone Check (Indian + International)
    // Matches "+91 98765 43210", "+919876543210", or 10-digit mobile starting with 6-9
    const hasPhoneLabel = /phone|tel|mobile|contact|call/i.test(text);
    const phoneMatch = text.match(/(?:(?:\+91[\s\-]?)|\b)[6-9]\d{4}[\s\-]?\d{5}\b/) ||
                       (hasPhoneLabel && text.match(/\b\d{10}\b/));
    if (phoneMatch) {
      const phoneVal = phoneMatch[0];
      const confidence = hasPhoneLabel ? 0.98 : 0.85;
      const token = tokenManager.getOrCreateToken('PHONE', phoneVal);
      results.push({
        category: 'phone',
        confidence: Math.max(confidence, region.confidence),
        source: 'ocr',
        token,
        boundingBox: region.pixelBox,
        normalizedBox: region.box,
        reason: hasPhoneLabel
          ? `Indian mobile number with explicit phone label: "${phoneVal}"`
          : `Valid Indian mobile telephone pattern: "${phoneVal}"`,
        ocrRegion: region,
      });
      continue;
    }

    // 4. Indian PAN Check
    // Pattern: 5 letters + 4 digits + 1 letter (e.g. ABCDE1234F)
    const hasPanLabel = /\bpan\b|income\s*tax|tax\s*id/i.test(text);
    const panMatch = text.match(/\b([A-Za-z]{5}\d{4}[A-Za-z])\b/);

    if (panMatch) {
      const panVal = panMatch[1].toUpperCase();
      // In Indian PAN, 4th character denotes entity: C (Company), P (Person), H, F, A, T, B, L, J, G
      const fourthChar = panVal[3];
      const validEntity = 'CPHFATBLJG'.includes(fourthChar);

      if (hasPanLabel || validEntity) {
        const token = tokenManager.getOrCreateToken('PAN', panVal);
        const confidence = hasPanLabel && validEntity ? 0.97 : (hasPanLabel ? 0.90 : 0.82);
        results.push({
          category: 'government_id',
          confidence: Math.max(confidence, region.confidence),
          source: 'ocr',
          token,
          boundingBox: region.pixelBox,
          normalizedBox: region.box,
          reason: `Permanent Account Number (PAN) matched (entity: ${fourthChar}, context: ${hasPanLabel})`,
          ocrRegion: region,
        });
        continue;
      }
    }

    // 5. Password / Secret in Visual Text
    if (/password|passcode|secret\s*key|api\s*key|pin\b/i.test(text) && text.includes(':')) {
      const token = tokenManager.getOrCreateToken('PASSWORD', text);
      results.push({
        category: 'password',
        confidence: 0.92,
        source: 'ocr',
        token,
        boundingBox: region.pixelBox,
        normalizedBox: region.box,
        reason: 'Password or authentication secret visual label detected',
        ocrRegion: region,
      });
      continue;
    }

    // 5b. Geospatial Coordinates (ISRO Bhuvan / Bhoonidhi / Ground Station)
    const isGeospatial =
      /(?:lat(?:itude)?|coords?|position)[:\s]+[+\-]?\d{1,3}(?:\.\d+)?°?\s*[NS]?[\s,]+(?:long(?:itude)?|lon)[:\s]+[+\-]?\d{1,3}(?:\.\d+)?°?\s*[EW]?/i.test(text) ||
      /\b\d{1,3}°\s*\d{1,2}'(?:\s*\d{1,2}(?:\.\d+)?")?\s*[NS][\s,]+\d{1,3}°\s*\d{1,2}'(?:\s*\d{1,2}(?:\.\d+)?")?\s*[EW]\b/i.test(text) ||
      /\b\d{1,3}\.\d{3,7}°?\s*[NS][\s,]+\d{1,3}\.\d{3,7}°?\s*[EW]\b/i.test(text);

    if (isGeospatial) {
      const token = tokenManager.getOrCreateToken('LOCATION', text);
      results.push({
        category: 'location',
        confidence: Math.max(0.92, region.confidence),
        source: 'ocr',
        token,
        boundingBox: region.pixelBox,
        normalizedBox: region.box,
        reason: 'Geospatial coordinates detected in visual text',
        ocrRegion: region,
      });
      continue;
    }

    // 5c. Satellite & Mission Telemetry Identifier (ISRO Spacecraft / Downlink)
    const isTelemetrySecret =
      /\b(?:SAT-ID|MISSION-ID|ORBIT-REV|DOWNLINK-FREQ|TELEMETRY-STREAM|PAYLOAD-ID)[:\s]+[A-Za-z0-9\-_.]+\b/i.test(text) ||
      /\bAPID[:\s]+(?:0x[0-9A-Fa-f]{3,4}|\d{3,5})\b/i.test(text);

    if (isTelemetrySecret) {
      const token = tokenManager.getOrCreateToken('AUTH_SECRET', text);
      results.push({
        category: 'authentication_secret',
        confidence: Math.max(0.90, region.confidence),
        source: 'ocr',
        token,
        boundingBox: region.pixelBox,
        normalizedBox: region.box,
        reason: 'Spacecraft/satellite mission telemetry identifier detected in visual text',
        ocrRegion: region,
      });
      continue;
    }

    // 6. DOM Element Fusion (if DOM elements overlap with this OCR region)
    if (context.domElements) {
      for (const el of context.domElements) {
        if (!el.bbox) continue;
        const eb = el.bbox;
        const rb = region.box;

        // Check normalized bounding box intersection [0, 1]
        const overlaps =
          rb.x < eb.x + eb.w &&
          rb.x + rb.width > eb.x &&
          rb.y < eb.y + eb.h &&
          rb.y + rb.height > eb.y;

        if (overlaps) {
          if (el.input_type === 'password') {
            const token = tokenManager.getOrCreateToken('PASSWORD', `dom_${el.id}`);
            results.push({
              category: 'password',
              confidence: 0.98,
              source: 'fused',
              token,
              boundingBox: region.pixelBox,
              normalizedBox: region.box,
              reason: `Visual text overlaps with DOM password field (#${el.id})`,
              ocrRegion: region,
            });
            break;
          }
        }
      }
    }

    // Explicit non-PII / public text:
    // e.g. "Public Welcome Portal - Status: Active", "Department of Citizen Safety", "REF-99281"
    // are NOT classified as PII, preserving ordinary public labels.
  }

  return results;
}
