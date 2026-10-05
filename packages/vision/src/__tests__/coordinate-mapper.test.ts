// ─── packages/vision/src/__tests__/coordinate-mapper.test.ts ───
import { describe, it, expect } from 'vitest';
import {
  mapModelBoxesToImageCoordinates,
  type CoordinateMappingOptions,
} from '../coordinate-mapper.js';
import type { FaceDetection } from '../types.js';

describe('CoordinateMapper — Model [0, 1] to Image Coordinates', () => {
  describe('1. Standard Scaling (320x240 model to 640x480 source)', () => {
    it('should map centered normalized box to exact 640x480 coordinates without padding', () => {
      const detections: FaceDetection[] = [
        {
          x: 0.25,
          y: 0.25,
          width: 0.5,
          height: 0.5,
          confidence: 0.98,
        },
      ];

      const options: CoordinateMappingOptions = {
        sourceWidth: 640,
        sourceHeight: 480,
        devicePixelRatio: 1.0,
        paddingRatio: 0.0,
        paddingPx: 0,
      };

      const mapped = mapModelBoxesToImageCoordinates(detections, options);
      expect(mapped).toHaveLength(1);
      expect(mapped[0]).toEqual({
        kind: 'FACE',
        x: 160.0,
        y: 120.0,
        width: 320.0,
        height: 240.0,
        confidence: 0.98,
        source: 'LOCAL_MODEL',
      });
    });
  });

  describe('2. High-Resolution Screenshot (1280x720)', () => {
    it('should map coordinates to 1280x720 screenshot resolution', () => {
      const detections: FaceDetection[] = [
        {
          x: 0.1,
          y: 0.2,
          width: 0.3,
          height: 0.4,
          confidence: 0.95,
        },
      ];

      const options: CoordinateMappingOptions = {
        sourceWidth: 1280,
        sourceHeight: 720,
        devicePixelRatio: 1.0,
      };

      const mapped = mapModelBoxesToImageCoordinates(detections, options);
      expect(mapped).toHaveLength(1);
      expect(mapped[0].x).toBe(128.0);
      expect(mapped[0].y).toBe(144.0);
      expect(mapped[0].width).toBe(384.0);
      expect(mapped[0].height).toBe(288.0);
    });
  });

  describe('3. Device Pixel Ratio (DPR 1.0, 1.25, 2.0)', () => {
    it('should scale padding correctly with DPR 1.0', () => {
      const detections: FaceDetection[] = [
        { x: 0.5, y: 0.5, width: 0.2, height: 0.2, confidence: 0.9 },
      ];
      const mapped = mapModelBoxesToImageCoordinates(detections, {
        sourceWidth: 1000,
        sourceHeight: 1000,
        devicePixelRatio: 1.0,
        paddingPx: 10,
      });

      // width = 200 + 2*10 = 220, x = 500 - 10 = 490
      expect(mapped[0].x).toBe(490);
      expect(mapped[0].y).toBe(490);
      expect(mapped[0].width).toBe(220);
      expect(mapped[0].height).toBe(220);
    });

    it('should scale padding correctly with DPR 1.25', () => {
      const detections: FaceDetection[] = [
        { x: 0.5, y: 0.5, width: 0.2, height: 0.2, confidence: 0.9 },
      ];
      const mapped = mapModelBoxesToImageCoordinates(detections, {
        sourceWidth: 1000,
        sourceHeight: 1000,
        devicePixelRatio: 1.25,
        paddingPx: 8, // 8 * 1.25 = 10px pad
      });

      expect(mapped[0].x).toBe(490);
      expect(mapped[0].y).toBe(490);
      expect(mapped[0].width).toBe(220);
      expect(mapped[0].height).toBe(220);
    });

    it('should scale padding correctly with DPR 2.0 (Retina display)', () => {
      const detections: FaceDetection[] = [
        { x: 0.5, y: 0.5, width: 0.2, height: 0.2, confidence: 0.9 },
      ];
      const mapped = mapModelBoxesToImageCoordinates(detections, {
        sourceWidth: 1000,
        sourceHeight: 1000,
        devicePixelRatio: 2.0,
        paddingPx: 10, // 10 * 2 = 20px pad
      });

      // width = 200 + 2*20 = 240, x = 500 - 20 = 480
      expect(mapped[0].x).toBe(480);
      expect(mapped[0].y).toBe(480);
      expect(mapped[0].width).toBe(240);
      expect(mapped[0].height).toBe(240);
    });
  });

  describe('4. Viewport Crop with Vertical Scroll', () => {
    it('should adjust for vertical scroll displacement', () => {
      const detections: FaceDetection[] = [
        { x: 0.1, y: 0.5, width: 0.2, height: 0.2, confidence: 0.9 },
      ];
      const mapped = mapModelBoxesToImageCoordinates(detections, {
        sourceWidth: 1000,
        sourceHeight: 1000,
        scrollOffset: { x: 0, y: 100 }, // Scrolled down 100px
      });

      // y = 500 - 100 = 400
      expect(mapped[0].y).toBe(400);
      expect(mapped[0].x).toBe(100);
    });

    it('should support viewport crop subregions', () => {
      const detections: FaceDetection[] = [
        { x: 0.5, y: 0.5, width: 0.5, height: 0.5, confidence: 0.9 },
      ];
      const mapped = mapModelBoxesToImageCoordinates(detections, {
        sourceWidth: 1000,
        sourceHeight: 1000,
        viewportCrop: { x: 200, y: 100, width: 400, height: 400 },
      });

      // Subregion origin (200, 100), subregion size (400, 400)
      // x = 200 + 0.5*400 = 400, y = 100 + 0.5*400 = 300, w = 200, h = 200
      expect(mapped[0].x).toBe(400);
      expect(mapped[0].y).toBe(300);
      expect(mapped[0].width).toBe(200);
      expect(mapped[0].height).toBe(200);
    });
  });

  describe('5. Multiple Faces & Clamping to Bounds', () => {
    it('should handle multiple faces independently', () => {
      const detections: FaceDetection[] = [
        { x: 0.1, y: 0.2, width: 0.2, height: 0.2, confidence: 0.95 },
        { x: 0.6, y: 0.2, width: 0.2, height: 0.2, confidence: 0.92 },
      ];

      const mapped = mapModelBoxesToImageCoordinates(detections, {
        sourceWidth: 1000,
        sourceHeight: 1000,
      });

      expect(mapped).toHaveLength(2);
      expect(mapped[0].x).toBe(100);
      expect(mapped[1].x).toBe(600);
    });

    it('should strictly clamp detections that extend partially outside image bounds', () => {
      const detections: FaceDetection[] = [
        // Left boundary overflow: extends into negative x
        { x: -0.05, y: 0.1, width: 0.2, height: 0.2, confidence: 0.9 },
        // Right/Bottom boundary overflow
        { x: 0.9, y: 0.9, width: 0.3, height: 0.3, confidence: 0.9 },
      ];

      const mapped = mapModelBoxesToImageCoordinates(detections, {
        sourceWidth: 1000,
        sourceHeight: 1000,
      });

      expect(mapped).toHaveLength(2);
      // Box 1 clamped: starts at 0, width is remaining positive portion (0.15 * 1000 = 150)
      expect(mapped[0].x).toBe(0);
      expect(mapped[0].width).toBe(150);

      // Box 2 clamped: starts at 900, clamped at width 1000 (width = 100, height = 100)
      expect(mapped[1].x).toBe(900);
      expect(mapped[1].y).toBe(900);
      expect(mapped[1].width).toBe(100);
      expect(mapped[1].height).toBe(100);
    });

    it('should discard detections completely outside image bounds', () => {
      const detections: FaceDetection[] = [
        { x: -0.5, y: -0.5, width: 0.2, height: 0.2, confidence: 0.8 }, // completely off top-left
        { x: 1.5, y: 1.5, width: 0.2, height: 0.2, confidence: 0.8 },   // completely off bottom-right
      ];

      const mapped = mapModelBoxesToImageCoordinates(detections, {
        sourceWidth: 1000,
        sourceHeight: 1000,
      });

      expect(mapped).toHaveLength(0);
    });
  });

  describe('6. Empty and Malformed Model Outputs', () => {
    it('should return empty array for empty detections', () => {
      const mapped = mapModelBoxesToImageCoordinates([], {
        sourceWidth: 640,
        sourceHeight: 480,
      });
      expect(mapped).toEqual([]);
    });

    it('should discard malformed detections containing NaN or negative sizes', () => {
      const malformed: any[] = [
        { x: NaN, y: 0.1, width: 0.2, height: 0.2, confidence: 0.9 },
        { x: 0.1, y: 0.1, width: -0.2, height: 0.2, confidence: 0.9 },
        { x: 0.1, y: 0.1, width: 0.2, height: NaN, confidence: 0.9 },
        null,
        undefined,
      ];

      const mapped = mapModelBoxesToImageCoordinates(malformed, {
        sourceWidth: 1000,
        sourceHeight: 1000,
      });
      expect(mapped).toHaveLength(0);
    });
  });
});
