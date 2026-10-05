// ─── packages/privacy/src/__tests__/ocr-redaction.test.ts ───
import { describe, it, expect, beforeEach } from 'vitest';
import {
  classifyOCRRegions,
  validateVerhoeff,
  TaskTokenManager,
  redactPixelRegions,
  type PixelRegion,
  type OCRTextRegion,
} from '../index.js';

describe('OCR PII Classification & Text Pixel Redaction', () => {
  let tokenManager: TaskTokenManager;

  beforeEach(() => {
    tokenManager = new TaskTokenManager('test-task-101');
  });

  describe('Verhoeff Checksum & Indian Identifier Validation', () => {
    it('should correctly validate valid Verhoeff 12-digit Aadhaar checksums', () => {
      // Valid Verhoeff 12-digit numbers
      expect(validateVerhoeff('234567890124')).toBe(true);
      expect(validateVerhoeff('1234567890120')).toBe(false);

      // Invalid numbers should fail checksum
      expect(validateVerhoeff('234567890123')).toBe(false);
      expect(validateVerhoeff('123456789012')).toBe(false);
      expect(validateVerhoeff('12345')).toBe(false);
    });

    it('should classify 12-digit numbers with Aadhaar contextual label even if test value', () => {
      const regions: OCRTextRegion[] = [
        {
          text: 'Aadhaar: 2345 6789 0123',
          confidence: 0.99,
          box: { x: 0.1, y: 0.5, width: 0.3, height: 0.05 },
          pixelBox: { x: 64, y: 240, width: 192, height: 24 },
          detConfidence: 0.99,
          recConfidence: 0.99,
        },
      ];

      const classified = classifyOCRRegions(regions, { tokenManager });
      expect(classified).toHaveLength(1);
      expect(classified[0].category).toBe('government_id');
      expect(classified[0].token).toBe('[AADHAAR_1]');
      expect(classified[0].reason).toContain('Aadhaar');
    });

    it('should NOT classify random 12-digit numbers as Aadhaar if they fail Verhoeff AND lack context', () => {
      const regions: OCRTextRegion[] = [
        {
          text: 'Serial Batch Code: 893410294821', // 12 digits, no Aadhaar context, invalid Verhoeff
          confidence: 0.95,
          box: { x: 0.1, y: 0.5, width: 0.3, height: 0.05 },
          pixelBox: { x: 64, y: 240, width: 192, height: 24 },
          detConfidence: 0.95,
          recConfidence: 0.95,
        },
        {
          text: 'Order Reference: 991823412093',
          confidence: 0.95,
          box: { x: 0.1, y: 0.6, width: 0.3, height: 0.05 },
          pixelBox: { x: 64, y: 288, width: 192, height: 24 },
          detConfidence: 0.95,
          recConfidence: 0.95,
        },
      ];

      const classified = classifyOCRRegions(regions, { tokenManager });
      // Both ordinary 12-digit numbers must be preserved, not falsely flagged as Aadhaar!
      expect(classified).toHaveLength(0);
    });

    it('should correctly classify Indian PAN with valid holder entity character', () => {
      const regions: OCRTextRegion[] = [
        {
          text: 'PAN: ABCDE1234F', // 'D' is not standard entity, but has 'PAN:' label
          confidence: 0.95,
          box: { x: 0.1, y: 0.4, width: 0.25, height: 0.05 },
          pixelBox: { x: 64, y: 192, width: 160, height: 24 },
          detConfidence: 0.95,
          recConfidence: 0.95,
        },
        {
          text: 'Holder Tax Code: ABCPP1234Z', // 'P' is Person entity
          confidence: 0.92,
          box: { x: 0.1, y: 0.5, width: 0.25, height: 0.05 },
          pixelBox: { x: 64, y: 240, width: 160, height: 24 },
          detConfidence: 0.92,
          recConfidence: 0.92,
        },
      ];

      const classified = classifyOCRRegions(regions, { tokenManager });
      expect(classified).toHaveLength(2);
      expect(classified[0].token).toBe('[PAN_1]');
      expect(classified[1].token).toBe('[PAN_2]');
      expect(classified[0].category).toBe('government_id');
      expect(classified[1].category).toBe('government_id');
    });

    it('should preserve non-sensitive public text and reference numbers', () => {
      const regions: OCRTextRegion[] = [
        {
          text: 'Public Welcome Portal - Status: Active',
          confidence: 0.99,
          box: { x: 0.05, y: 0.1, width: 0.6, height: 0.05 },
          pixelBox: { x: 32, y: 48, width: 384, height: 24 },
          detConfidence: 0.99,
          recConfidence: 0.99,
        },
        {
          text: 'Department of Citizen Safety - Reference ID: REF-99281',
          confidence: 0.98,
          box: { x: 0.05, y: 0.8, width: 0.6, height: 0.05 },
          pixelBox: { x: 32, y: 384, width: 384, height: 24 },
          detConfidence: 0.98,
          recConfidence: 0.98,
        },
      ];

      const classified = classifyOCRRegions(regions, { tokenManager });
      expect(classified).toHaveLength(0); // None are classified as PII!
    });
  });

  describe('Tokenization Guarantees', () => {
    it('should assign identical tokens to the same raw value within the same task', () => {
      const token1 = tokenManager.getOrCreateToken('EMAIL', 'user@domain.com');
      const token2 = tokenManager.getOrCreateToken('EMAIL', 'USER@DOMAIN.COM '); // case-insensitive canonical
      expect(token1).toBe('[EMAIL_1]');
      expect(token2).toBe('[EMAIL_1]');

      const phone1 = tokenManager.getOrCreateToken('PHONE', '+91 98765 43210');
      const phone2 = tokenManager.getOrCreateToken('PHONE', '+91 98765 43210');
      expect(phone1).toBe('[PHONE_1]');
      expect(phone2).toBe('[PHONE_1]');

      // Different email gets incremented token
      const token3 = tokenManager.getOrCreateToken('EMAIL', 'other@domain.com');
      expect(token3).toBe('[EMAIL_2]');
    });

    it('should wipe token mappings completely when task ends', () => {
      tokenManager.getOrCreateToken('AADHAAR', '234567890123');
      expect(tokenManager.hasToken('[AADHAAR_1]')).toBe(true);

      tokenManager.clear();
      expect(tokenManager.hasToken('[AADHAAR_1]')).toBe(false);
      expect(tokenManager.resolveToken('[AADHAAR_1]')).toBeUndefined();
    });

    it('should export safe audit metadata with zero raw values', () => {
      tokenManager.getOrCreateToken('EMAIL', 'secret.user@corp.gov');
      tokenManager.getOrCreateToken('PAN', 'ABCDE1234F');

      const audit = tokenManager.toSafeAuditMetadata();
      expect(audit).toHaveLength(2);
      expect(audit[0].token).toBe('[EMAIL_1]');
      expect(audit[0].category).toBe('EMAIL');
      expect(audit[1].token).toBe('[PAN_1]');
      expect(audit[1].category).toBe('PAN');

      // Verify no raw string is present in audit output
      const json = JSON.stringify(audit);
      expect(json).not.toContain('secret.user');
      expect(json).not.toContain('ABCDE1234F');
    });
  });

  describe('Text Pixel Redaction Engine', () => {
    it('should redact sensitive text regions, count changed pixels, and preserve non-sensitive regions', () => {
      const width = 200;
      const height = 100;
      const rawRgba = new Uint8Array(width * height * 4);

      // Fill with white background
      for (let i = 0; i < width * height; i++) {
        rawRgba[i * 4 + 0] = 255;
        rawRgba[i * 4 + 1] = 255;
        rawRgba[i * 4 + 2] = 255;
        rawRgba[i * 4 + 3] = 255;
      }

      // Draw two text lines:
      // Line 1: Non-sensitive header at y=10..20, x=10..150
      // Line 2: Sensitive Email at y=40..60, x=10..100 (50 x 20 = 1000 pixels)
      for (let y = 10; y < 20; y++) {
        for (let x = 10; x < 150; x++) {
          const idx = (y * width + x) * 4;
          rawRgba[idx + 0] = 0; // Black text
          rawRgba[idx + 1] = 0;
          rawRgba[idx + 2] = 0;
        }
      }
      for (let y = 40; y < 60; y++) {
        for (let x = 10; x < 60; x++) {
          const idx = (y * width + x) * 4;
          rawRgba[idx + 0] = 0; // Black text
          rawRgba[idx + 1] = 0;
          rawRgba[idx + 2] = 0;
        }
      }

      // Redact ONLY the sensitive Email region (x: 10, y: 40, w: 50, h: 20 -> 1,000 pixels)
      const regions: PixelRegion[] = [
        {
          kind: 'TEXT',
          x: 10,
          y: 40,
          width: 50,
          height: 20,
          confidence: 0.99,
          source: 'OCR',
        },
      ];

      const result = redactPixelRegions(rawRgba, width, height, regions, {
        maskColor: { r: 24, g: 24, b: 27, a: 255 },
      });

      expect(result.rawPixelsRetained).toBe(false);
      expect(result.sensitivePixelsCovered).toBe(1000);
      expect(result.pixelsChanged).toBe(1000);

      // Verify sensitive region pixels are now masked
      const maskedIdx = (45 * width + 25) * 4;
      expect(result.redactedRgba[maskedIdx + 0]).toBe(24);
      expect(result.redactedRgba[maskedIdx + 1]).toBe(24);
      expect(result.redactedRgba[maskedIdx + 2]).toBe(27);

      // Verify non-sensitive region at y=15, x=50 remains untouched (black text)
      const nonSensitiveIdx = (15 * width + 50) * 4;
      expect(result.redactedRgba[nonSensitiveIdx + 0]).toBe(0);
      expect(result.redactedRgba[nonSensitiveIdx + 1]).toBe(0);
      expect(result.redactedRgba[nonSensitiveIdx + 2]).toBe(0);
    });

    it('should fail closed when given malformed box coordinates in failClosed mode', () => {
      const width = 100;
      const height = 100;
      const rawRgba = new Uint8Array(width * height * 4);

      const malformed: PixelRegion[] = [
        {
          kind: 'TEXT',
          x: NaN,
          y: 10,
          width: 20,
          height: 20,
          confidence: 0.9,
          source: 'OCR',
        },
      ];

      expect(() => {
        redactPixelRegions(rawRgba, width, height, malformed, { failClosed: true });
      }).toThrow(/Fail-closed triggered/);
    });
  });
});
