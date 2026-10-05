// ─── packages/privacy/src/__tests__/pixel-redactor.test.ts ───
import { describe, it, expect } from 'vitest';
import {
  redactPixelRegions,
  validateRgbaBuffer,
  type PixelRegion,
} from '../pixel-redactor.js';
import {
  verifyEgressPayload,
  assertSafeEgress,
} from '../egress-verifier.js';

describe('PixelRedactor & Privacy Egress Verifier', () => {
  // Helper to create a solid 100x100 white RGBA image buffer [255, 255, 255, 255]
  function createTestImage(width = 100, height = 100): Uint8Array {
    const pixels = new Uint8Array(width * height * 4);
    pixels.fill(255);
    return pixels;
  }

  describe('1. Buffer Validation & Fail-Closed Guard', () => {
    it('should validate valid buffer dimensions', () => {
      const buffer = createTestImage(50, 50);
      expect(validateRgbaBuffer(buffer, 50, 50)).toBe(true);
    });

    it('should reject mismatched buffer byteLength', () => {
      const buffer = createTestImage(50, 50); // 10,000 bytes
      expect(validateRgbaBuffer(buffer, 100, 100)).toBe(false); // expects 40,000
    });

    it('should fail-closed when malformed buffer is passed to redactPixelRegions', () => {
      const invalidBuffer = new Uint8Array(50);
      expect(() => {
        redactPixelRegions(invalidBuffer, 100, 100, []);
      }).toThrow(/Invalid RGBA buffer/);
    });

    it('should fail-closed when malformed region coordinates are passed', () => {
      const buffer = createTestImage(100, 100);
      const malformedRegions: PixelRegion[] = [
        {
          kind: 'FACE',
          x: NaN,
          y: 10,
          width: 20,
          height: 20,
          confidence: 0.9,
          source: 'LOCAL_MODEL',
        },
      ];

      expect(() => {
        redactPixelRegions(buffer, 100, 100, malformedRegions, { failClosed: true });
      }).toThrow(/Fail-closed triggered/);
    });
  });

  describe('2. Mask Application and Pixel Counts', () => {
    it('should apply solid dark mask to specified region and accurately count pixelsChanged', () => {
      const width = 100;
      const height = 100;
      const rawRgba = createTestImage(width, height); // all pixels 255,255,255,255

      const region: PixelRegion = {
        kind: 'FACE',
        x: 10,
        y: 10,
        width: 20, // 20x20 = 400 pixels
        height: 20,
        confidence: 0.98,
        source: 'LOCAL_MODEL',
      };

      const result = redactPixelRegions(rawRgba, width, height, [region]);

      expect(result.sensitivePixelsCovered).toBe(400);
      expect(result.pixelsChanged).toBe(400);
      expect(result.rawPixelsRetained).toBe(false);
      expect(result.redactedRgba).toHaveLength(width * height * 4);

      // Verify a pixel inside the region is masked [24, 24, 27, 255]
      const insideOffset = (15 * width + 15) * 4;
      expect(result.redactedRgba[insideOffset + 0]).toBe(24);
      expect(result.redactedRgba[insideOffset + 1]).toBe(24);
      expect(result.redactedRgba[insideOffset + 2]).toBe(27);
      expect(result.redactedRgba[insideOffset + 3]).toBe(255);

      // Verify a pixel outside the region remains original [255, 255, 255, 255]
      const outsideOffset = (5 * width + 5) * 4;
      expect(result.redactedRgba[outsideOffset + 0]).toBe(255);
      expect(result.redactedRgba[outsideOffset + 1]).toBe(255);
      expect(result.redactedRgba[outsideOffset + 2]).toBe(255);
      expect(result.redactedRgba[outsideOffset + 3]).toBe(255);
    });

    it('should avoid double-counting pixels for overlapping regions', () => {
      const width = 100;
      const height = 100;
      const rawRgba = createTestImage(width, height);

      // Two overlapping 10x10 regions sharing a 5x10 area
      const region1: PixelRegion = {
        kind: 'FACE',
        x: 10,
        y: 10,
        width: 10,
        height: 10, // 100 px
        confidence: 0.9,
        source: 'LOCAL_MODEL',
      };
      const region2: PixelRegion = {
        kind: 'FACE',
        x: 15,
        y: 10,
        width: 10,
        height: 10, // 100 px (50 overlapping with region1)
        confidence: 0.9,
        source: 'LOCAL_MODEL',
      };

      const result = redactPixelRegions(rawRgba, width, height, [region1, region2]);
      // Total union area = 15 x 10 = 150 px
      expect(result.sensitivePixelsCovered).toBe(150);
      expect(result.pixelsChanged).toBe(150);
    });
  });

  describe('3. Raw Buffer Separation & Non-Retention', () => {
    it('should NOT modify the original input buffer and NOT return raw buffer', () => {
      const width = 50;
      const height = 50;
      const rawRgba = createTestImage(width, height);
      const originalCopy = new Uint8Array(rawRgba);

      const region: PixelRegion = {
        kind: 'FACE',
        x: 0,
        y: 0,
        width: 25,
        height: 25,
        confidence: 0.95,
        source: 'LOCAL_MODEL',
      };

      const result = redactPixelRegions(rawRgba, width, height, [region]);

      // Assert original buffer bytes were NOT changed in place
      expect(rawRgba).toEqual(originalCopy);

      // Assert redacted buffer is a distinct instance
      expect(result.redactedRgba).not.toBe(rawRgba);
      expect(result.rawPixelsRetained).toBe(false);
    });
  });

  describe('4. Canary Tests & Egress Leak Verification', () => {
    it('should detect canary secrets in outgoing serialized payload and fail-closed', () => {
      const canarySecret = 'CANARY_USER_SECRET_TOKEN_998877';

      // Simulate a leaked payload containing the canary
      const leakedPayload = JSON.stringify({
        agent_id: 'sih26171',
        query: 'fill form',
        debug_trace: `Leaked secret: ${canarySecret}`,
        raw_pixels_sent: false,
      });

      const egressCheck = verifyEgressPayload({
        serializedPayload: leakedPayload,
        canarySecrets: [canarySecret],
      });

      expect(egressCheck.allowed).toBe(false);
      expect(egressCheck.violations.length).toBeGreaterThan(0);
      expect(egressCheck.canariesDetected).toContain(canarySecret);

      expect(() => {
        assertSafeEgress({
          serializedPayload: leakedPayload,
          canarySecrets: [canarySecret],
        });
      }).toThrow(/PRIVACY FIREWALL EGRESS VIOLATION/);
    });

    it('should fail-closed if raw_pixels_sent is true in the payload', () => {
      const payload = JSON.stringify({
        agent_id: 'sih26171',
        raw_pixels_sent: true, // FORBIDDEN
        data: 'sanitized',
      });

      const egressCheck = verifyEgressPayload({
        serializedPayload: payload,
        rawPixelsSent: true,
      });

      expect(egressCheck.allowed).toBe(false);
      expect(egressCheck.rawPixelsDetected).toBe(true);
      expect(egressCheck.violations[0]).toContain('raw_pixels_sent');
    });

    it('should pass egress verification when payload is properly sanitized with zero canaries', () => {
      const cleanPayload = JSON.stringify({
        action: 'click',
        target_id: 'n_0001',
        raw_pixels_sent: false,
        sanitized_summary: 'Report downloaded',
      });

      const egressCheck = verifyEgressPayload({
        serializedPayload: cleanPayload,
        canarySecrets: ['CANARY_SECRET_XYZ'],
        rawPixelsSent: false,
      });

      expect(egressCheck.allowed).toBe(true);
      expect(egressCheck.passed).toBe(true);
      expect(egressCheck.violations).toHaveLength(0);
      expect(egressCheck.canariesDetected).toHaveLength(0);
    });
  });
});
