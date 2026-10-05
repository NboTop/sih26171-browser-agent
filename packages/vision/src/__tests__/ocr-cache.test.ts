// ─── packages/vision/src/__tests__/ocr-cache.test.ts ───
// Unit tests for OCR Caching, Region-of-Interest (ROI) filtering, and observation latency optimization.
//
// Invariants verified:
// 1. Observation Cache Hit: Returning cached OCR results when screen and DOM state are unchanged is <10ms (target: <50ms).
// 2. Selective Form ROI Filtering: CRNN recognition is restricted only to intersecting boxes, skipping background elements.
// 3. Cache Invalidation: Changing cacheKey (e.g. after DOM mutation or scroll) re-triggers fresh perception.
// 4. Cache Purge: clearCache() invalidates all stored entries immediately.

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { LocalOCREngine } from '../ocr.js';
import type { VisionSession } from '../types.js';

describe('LocalOCREngine Caching & ROI Selective Perception', () => {
  let engine: LocalOCREngine;

  // Mock sessions to isolate caching and geometry logic from ONNX WASM binaries in unit tests
  let mockDetSession: VisionSession;
  let mockRecSession: VisionSession;

  const WIDTH = 320;
  const HEIGHT = 240;
  const RGBA_IMAGE = new Uint8Array(WIDTH * HEIGHT * 4);

  beforeEach(async () => {
    engine = new LocalOCREngine({ runtime: 'wasm' });

    // Mock probability map with 3 synthetic text regions:
    // Region 1: (x: 20, y: 30, w: 60, h: 20) -> Form Header
    // Region 2: (x: 20, y: 80, w: 100, h: 25) -> Form Input Field (ROI)
    // Region 3: (x: 20, y: 180, w: 80, h: 20) -> Footer text (Outside ROI)
    const probMap = new Float32Array(WIDTH * HEIGHT);

    // Draw high probability in the 3 regions
    const drawBox = (bx: number, by: number, bw: number, bh: number) => {
      for (let y = by; y < by + bh; y++) {
        for (let x = bx; x < bx + bw; x++) {
          probMap[y * WIDTH + x] = 0.95;
        }
      }
    };
    drawBox(20, 30, 60, 20);
    drawBox(20, 80, 100, 25);
    drawBox(20, 180, 80, 20);

    mockDetSession = {
      model: {} as any,
      runtime: 'wasm',
      infer: vi.fn().mockResolvedValue({
        outputs: new Map([['sigmoid_0.tmp_0', { data: probMap, dims: [1, 1, HEIGHT, WIDTH], type: 'float32' }]]),
      }),
      dispose: vi.fn().mockResolvedValue(undefined),
    };

    // Mock recognition returning synthetic text
    let recCallCount = 0;
    mockRecSession = {
      model: {} as any,
      runtime: 'wasm',
      infer: vi.fn().mockImplementation(async () => {
        recCallCount++;
        // Output shape [1, 10, 97]
        const data = new Float32Array(10 * 97);
        // Fill character indices
        for (let t = 0; t < 10; t++) {
          data[t * 97 + (t % 20 + 1)] = 5.0; // high logit
        }
        return {
          outputs: new Map([['softmax_2.tmp_0', { data, dims: [1, 10, 97], shape: [1, 10, 97], type: 'float32' } as any]]),
        };
      }),
      dispose: vi.fn().mockResolvedValue(undefined),
    };

    (engine as any).detSession = mockDetSession;
    (engine as any).recSession = mockRecSession;
  });

  describe('1. Unchanged-Screen Observation Cache', () => {
    it('should serve cached observation in <10ms upon cache key match', async () => {
      const cacheKey = 'hash_viewport_epoch_001';

      // First run: fresh inference (cold cache)
      const res1 = await engine.recognize(RGBA_IMAGE, WIDTH, HEIGHT, { cacheKey });
      expect(res1.fromCache).toBe(false);
      expect(res1.regions.length).toBeGreaterThan(0);

      // Second run with identical cache key: cache hit!
      const t0 = performance.now();
      const res2 = await engine.recognize(RGBA_IMAGE, WIDTH, HEIGHT, { cacheKey });
      const elapsed = performance.now() - t0;

      expect(res2.fromCache).toBe(true);
      expect(res2.regions).toEqual(res1.regions);
      expect(elapsed).toBeLessThan(10); // Target <50ms comfortably satisfied
      // Underlying ONNX sessions should not have been called again
      expect(mockDetSession.infer).toHaveBeenCalledTimes(1);
    });

    it('should invalidate cache when DOM mutation or state change produces new cache key', async () => {
      const cacheKeyA = 'hash_viewport_epoch_001';
      const cacheKeyB = 'hash_viewport_epoch_002_mutated';

      await engine.recognize(RGBA_IMAGE, WIDTH, HEIGHT, { cacheKey: cacheKeyA });
      expect(mockDetSession.infer).toHaveBeenCalledTimes(1);

      // DOM mutated: new cache key passed
      const resB = await engine.recognize(RGBA_IMAGE, WIDTH, HEIGHT, { cacheKey: cacheKeyB });
      expect(resB.fromCache).toBe(false);
      expect(mockDetSession.infer).toHaveBeenCalledTimes(2);
    });

    it('should clear all entries when clearCache() is invoked', async () => {
      const cacheKey = 'hash_viewport_epoch_001';
      await engine.recognize(RGBA_IMAGE, WIDTH, HEIGHT, { cacheKey });

      engine.clearCache();

      // Same key after clearCache() re-triggers inference
      const resAfterClear = await engine.recognize(RGBA_IMAGE, WIDTH, HEIGHT, { cacheKey });
      expect(resAfterClear.fromCache).toBe(false);
      expect(mockDetSession.infer).toHaveBeenCalledTimes(2);
    });
  });

  describe('2. Selective Task-Relevant ROI Crop Recognition', () => {
    it('should recognize ONLY bounding boxes intersecting the specified ROI', async () => {
      // Define an ROI that encompasses only Region 2 (y: 70..115), excluding Region 1 (y: 30) and Region 3 (y: 180)
      const formRoi = [
        { x: 10, y: 70, width: 150, height: 50 },
      ];

      const res = await engine.recognize(RGBA_IMAGE, WIDTH, HEIGHT, {
        roiBoxes: formRoi,
      });

      // DBNet detects all 3 text regions on the page
      expect(res.totalBoxesDetected).toBe(3);
      // But CRNN only runs on the 1 region intersecting the form ROI!
      expect(res.recognizedBoxesCount).toBe(1);
      expect(res.regions).toHaveLength(1);

      // Region center must be inside the form ROI
      const recognized = res.regions[0];
      expect(recognized.pixelBox.y).toBeGreaterThanOrEqual(70);
      expect(recognized.pixelBox.y).toBeLessThanOrEqual(120);

      // CRNN infer was called only once instead of 3 times!
      expect(mockRecSession.infer).toHaveBeenCalledTimes(1);
    });

    it('should recognize all detected regions when no ROI filter is provided', async () => {
      const res = await engine.recognize(RGBA_IMAGE, WIDTH, HEIGHT);

      expect(res.totalBoxesDetected).toBe(3);
      expect(res.recognizedBoxesCount).toBe(3);
      expect(res.regions).toHaveLength(3);
      expect(mockRecSession.infer).toHaveBeenCalledTimes(3);
    });
  });
});
