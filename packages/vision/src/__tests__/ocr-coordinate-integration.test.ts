// ─── packages/vision/src/__tests__/ocr-coordinate-integration.test.ts ───
import { describe, it, expect } from 'vitest';
import {
  mapOCRBoxesToImageCoordinates,
  type OCRNormalizedBox,
  type OCRTextRegion,
} from '../index.js';

describe('OCR Coordinate Integration & Mapping', () => {
  it('should accurately map normalized OCR bounding boxes to standard 640x480 screenshot pixels', () => {
    const ocrRegions = [
      {
        box: { x: 0.1, y: 0.2, width: 0.5, height: 0.05 },
        confidence: 0.98,
        kind: 'TEXT' as const,
      },
    ];

    const mapped = mapOCRBoxesToImageCoordinates(ocrRegions, {
      sourceWidth: 640,
      sourceHeight: 480,
    });

    expect(mapped).toHaveLength(1);
    expect(mapped[0].x).toBe(64);       // 0.1 * 640
    expect(mapped[0].y).toBe(96);       // 0.2 * 480
    expect(mapped[0].width).toBe(320);  // 0.5 * 640
    expect(mapped[0].height).toBe(24);  // 0.05 * 480
    expect(mapped[0].kind).toBe('TEXT');
    expect(mapped[0].source).toBe('OCR');
  });

  it('should scale appropriately under various device pixel ratios (1.25x, 2.0x)', () => {
    const ocrRegions = [
      {
        box: { x: 0.05, y: 0.1, width: 0.4, height: 0.06 },
        confidence: 0.95,
      },
    ];

    // Scroll offset with DPR 2.0
    const mapped = mapOCRBoxesToImageCoordinates(ocrRegions, {
      sourceWidth: 1280,
      sourceHeight: 960,
      devicePixelRatio: 2.0,
      scrollOffset: { x: 10, y: 20 },
      paddingPx: 4,
    });

    expect(mapped).toHaveLength(1);
    // Base: x = 0.05 * 1280 = 64, scrollX = 10 * 2.0 = 20 -> 44. padX = 4 * 2 = 8 -> 36
    expect(mapped[0].x).toBe(36);
    // Base: y = 0.1 * 960 = 96, scrollY = 20 * 2.0 = 40 -> 56. padY = 4 * 2 = 8 -> 48
    expect(mapped[0].y).toBe(48);
  });

  it('should clamp boundary-exceeding boxes strictly to image dimensions', () => {
    const edgeRegions = [
      {
        // Box extending beyond right and bottom edges
        box: { x: 0.85, y: 0.9, width: 0.3, height: 0.2 },
        confidence: 0.92,
      },
      {
        // Box partially negative
        box: { x: -0.1, y: -0.05, width: 0.25, height: 0.15 },
        confidence: 0.89,
      },
    ];

    const mapped = mapOCRBoxesToImageCoordinates(edgeRegions, {
      sourceWidth: 1000,
      sourceHeight: 500,
    });

    expect(mapped).toHaveLength(2);

    // Box 1 clamped to 1000 and 500
    expect(mapped[0].x).toBe(850);
    expect(mapped[0].y).toBe(450);
    expect(mapped[0].x + mapped[0].width).toBeLessThanOrEqual(1000);
    expect(mapped[0].y + mapped[0].height).toBeLessThanOrEqual(500);

    // Box 2 clamped to 0
    expect(mapped[1].x).toBe(0);
    expect(mapped[1].y).toBe(0);
  });

  it('should safely discard malformed OCR boxes (NaN, negative dimensions, null)', () => {
    const malformed = [
      { box: { x: NaN, y: 10, width: 50, height: 20 }, confidence: 0.9 },
      { box: { x: 10, y: NaN, width: 50, height: 20 }, confidence: 0.9 },
      { box: { x: 10, y: 10, width: -50, height: 20 }, confidence: 0.9 },
      { box: { x: 10, y: 10, width: 50, height: 0 }, confidence: 0.9 },
      { box: null as any, confidence: 0.9 },
      { box: { x: 10, y: 10, width: 50, height: 20 }, confidence: NaN },
    ];

    const mapped = mapOCRBoxesToImageCoordinates(malformed as any, {
      sourceWidth: 640,
      sourceHeight: 480,
    });

    expect(mapped).toHaveLength(0);
  });

  it('should apply configurable padding ratio and pixel padding', () => {
    const region = [
      {
        box: { x: 0.2, y: 0.2, width: 0.2, height: 0.1 },
        confidence: 0.99,
      },
    ];

    // Source 1000x1000 -> base x: 200, y: 200, w: 200, h: 100
    // paddingPx = 10 -> padX = 10, padY = 10
    // x: 190, y: 190, w: 220, h: 120
    const mapped = mapOCRBoxesToImageCoordinates(region, {
      sourceWidth: 1000,
      sourceHeight: 1000,
      paddingPx: 10,
    });

    expect(mapped[0].x).toBe(190);
    expect(mapped[0].y).toBe(190);
    expect(mapped[0].width).toBe(220);
    expect(mapped[0].height).toBe(120);
  });
});
