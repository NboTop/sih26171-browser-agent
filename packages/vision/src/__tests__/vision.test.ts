// ─── packages/vision/src/__tests__/vision.test.ts ───
// Unit tests for the vision package.
// These tests verify the logic without requiring a model file.

import { describe, it, expect } from 'vitest';
import { detectWASM } from '../runtime.js';
import { ULTRAFACE_RFB_320, MODEL_REGISTRY, getModelPath } from '../model-registry.js';
import {
  preprocessImage,
  postprocessDetections,
  resizeRGBA,
} from '../face-detector.js';
import { computeModelHash } from '../model-loader.js';

// ─── Runtime Detection ───

describe('Runtime Detection', () => {
  it('should detect WASM as available in Node.js', () => {
    const info = detectWASM();
    expect(info.runtime).toBe('wasm');
    expect(info.available).toBe(true);
    expect(info.reason).toContain('available');
  });

  it('should report WebGPU as unavailable in Node.js', async () => {
    // Node.js does not have navigator.gpu
    const { detectWebGPU } = await import('../runtime.js');
    const info = await detectWebGPU();
    expect(info.runtime).toBe('webgpu');
    expect(info.available).toBe(false);
    expect(info.reason).toBeDefined();
  });

  it('should select WASM as runtime in Node.js', async () => {
    const { probeRuntimes } = await import('../runtime.js');
    const result = await probeRuntimes();
    expect(result.selected).toBe('wasm');
    expect(result.wasm.available).toBe(true);
    expect(result.webgpu.available).toBe(false);
    expect(result.probeMs).toBeGreaterThanOrEqual(0);
  });

  it('should return correct execution providers', async () => {
    const { getExecutionProviders } = await import('../runtime.js');
    expect(getExecutionProviders('wasm')).toEqual(['wasm']);
    expect(getExecutionProviders('webgpu')).toEqual(['webgpu', 'wasm']);
  });
});

// ─── Model Registry ───

describe('Model Registry', () => {
  it('should have UltraFace RFB-320 registered', () => {
    expect(ULTRAFACE_RFB_320).toBeDefined();
    expect(ULTRAFACE_RFB_320.name).toBe('version-RFB-320');
    expect(ULTRAFACE_RFB_320.license).toBe('MIT');
  });

  it('should have correct input schema for UltraFace', () => {
    expect(ULTRAFACE_RFB_320.inputSchema.name).toBe('input');
    expect(ULTRAFACE_RFB_320.inputSchema.shape).toEqual([1, 3, 240, 320]);
    expect(ULTRAFACE_RFB_320.inputSchema.dtype).toBe('float32');
  });

  it('should have correct output schema for UltraFace', () => {
    expect(ULTRAFACE_RFB_320.outputSchema).toHaveLength(2);

    const scoresSchema = ULTRAFACE_RFB_320.outputSchema.find(s => s.name === 'scores');
    expect(scoresSchema).toBeDefined();
    expect(scoresSchema!.shape).toEqual([1, 4420, 2]);

    const boxesSchema = ULTRAFACE_RFB_320.outputSchema.find(s => s.name === 'boxes');
    expect(boxesSchema).toBeDefined();
    expect(boxesSchema!.shape).toEqual([1, 4420, 4]);
  });

  it('should have model in registry by name', () => {
    expect(MODEL_REGISTRY['version-RFB-320']).toBe(ULTRAFACE_RFB_320);
  });

  it('should generate correct model path', () => {
    expect(getModelPath('version-RFB-320')).toBe('models/version-RFB-320.onnx');
  });

  it('should document limitations', () => {
    expect(ULTRAFACE_RFB_320.limitations.length).toBeGreaterThan(0);
    expect(ULTRAFACE_RFB_320.limitations.some(l => l.includes('320x240'))).toBe(true);
  });

  it('should have source URL', () => {
    expect(ULTRAFACE_RFB_320.sourceUrl).toContain('github.com');
    expect(ULTRAFACE_RFB_320.sourceUrl).toContain('ultraface');
  });
});

// ─── Preprocessing ───

describe('Image Preprocessing', () => {
  it('should produce correct NCHW tensor dimensions', () => {
    const width = 320;
    const height = 240;
    const rgba = new Uint8Array(width * height * 4);
    // Fill with a known color
    for (let i = 0; i < rgba.length; i += 4) {
      rgba[i + 0] = 128; // R
      rgba[i + 1] = 64;  // G
      rgba[i + 2] = 192; // B
      rgba[i + 3] = 255; // A
    }

    const tensor = preprocessImage(rgba, width, height);

    // Expected: 3 * 240 * 320 = 230,400 float32 values
    expect(tensor.length).toBe(3 * 240 * 320);
  });

  it('should normalize pixel values correctly', () => {
    const width = 320;
    const height = 240;
    const rgba = new Uint8Array(width * height * 4);

    // Set first pixel to R=127, G=255, B=0
    rgba[0] = 127; // R
    rgba[1] = 255; // G
    rgba[2] = 0;   // B
    rgba[3] = 255; // A

    const tensor = preprocessImage(rgba, width, height);
    const pixelCount = width * height;

    // R channel: (127 - 127) / 128 = 0
    expect(tensor[0]).toBeCloseTo(0, 5);

    // G channel: (255 - 127) / 128 = 1.0
    expect(tensor[pixelCount]).toBeCloseTo(1.0, 5);

    // B channel: (0 - 127) / 128 ≈ -0.9921875
    expect(tensor[2 * pixelCount]).toBeCloseTo(-127 / 128, 5);
  });

  it('should reject wrong-sized input', () => {
    const rgba = new Uint8Array(100 * 100 * 4);
    expect(() => preprocessImage(rgba, 100, 100)).toThrow('320x240');
  });
});

// ─── Bilinear Resize ───

describe('Bilinear Resize', () => {
  it('should resize RGBA image to target dimensions', () => {
    const srcW = 640;
    const srcH = 480;
    const dstW = 320;
    const dstH = 240;

    const src = new Uint8Array(srcW * srcH * 4);
    for (let i = 0; i < src.length; i += 4) {
      src[i + 0] = 100;
      src[i + 1] = 150;
      src[i + 2] = 200;
      src[i + 3] = 255;
    }

    const dst = resizeRGBA(src, srcW, srcH, dstW, dstH);

    expect(dst.length).toBe(dstW * dstH * 4);

    // Check a sample pixel (should be close to source values for uniform input)
    expect(dst[0]).toBe(100);
    expect(dst[1]).toBe(150);
    expect(dst[2]).toBe(200);
    expect(dst[3]).toBe(255);
  });

  it('should handle identity resize', () => {
    const w = 4;
    const h = 4;
    const src = new Uint8Array(w * h * 4);
    for (let i = 0; i < src.length; i++) src[i] = i % 256;

    const dst = resizeRGBA(src, w, h, w, h);
    expect(dst.length).toBe(src.length);
    // Values should be very close (bilinear on exact grid = exact)
    for (let i = 0; i < src.length; i++) {
      expect(Math.abs(dst[i] - src[i])).toBeLessThanOrEqual(1);
    }
  });
});

// ─── Post-processing ───

describe('Post-processing', () => {
  it('should filter detections below confidence threshold', () => {
    // 3 anchors
    const scores = new Float32Array([
      0.9, 0.1,  // anchor 0: face=0.1 (below threshold)
      0.2, 0.8,  // anchor 1: face=0.8 (above threshold)
      0.5, 0.5,  // anchor 2: face=0.5 (below default 0.7)
    ]);
    const boxes = new Float32Array([
      0.1, 0.1, 0.3, 0.3,  // anchor 0
      0.4, 0.4, 0.6, 0.6,  // anchor 1
      0.7, 0.7, 0.9, 0.9,  // anchor 2
    ]);

    const detections = postprocessDetections(scores, boxes, 0.7, 0.3);

    expect(detections.length).toBe(1);
    expect(detections[0].confidence).toBeCloseTo(0.8, 5);
    expect(detections[0].x).toBeCloseTo(0.4, 5);
    expect(detections[0].y).toBeCloseTo(0.4, 5);
  });

  it('should apply NMS to overlapping detections', () => {
    // Two overlapping detections
    const scores = new Float32Array([
      0.1, 0.9,  // anchor 0: face=0.9
      0.05, 0.95, // anchor 1: face=0.95 (higher confidence, same location)
    ]);
    const boxes = new Float32Array([
      0.3, 0.3, 0.7, 0.7,  // anchor 0
      0.32, 0.32, 0.72, 0.72,  // anchor 1 (overlapping)
    ]);

    const detections = postprocessDetections(scores, boxes, 0.7, 0.3);

    // NMS should keep only the higher-confidence one
    expect(detections.length).toBe(1);
    expect(detections[0].confidence).toBeCloseTo(0.95, 5);
  });

  it('should keep non-overlapping detections', () => {
    const scores = new Float32Array([
      0.1, 0.9,  // anchor 0
      0.1, 0.85, // anchor 1
    ]);
    const boxes = new Float32Array([
      0.1, 0.1, 0.3, 0.3,  // anchor 0 (left)
      0.7, 0.7, 0.9, 0.9,  // anchor 1 (right, no overlap)
    ]);

    const detections = postprocessDetections(scores, boxes, 0.7, 0.3);

    expect(detections.length).toBe(2);
  });

  it('should return empty array when no anchors pass threshold', () => {
    const scores = new Float32Array([
      0.9, 0.1,
      0.8, 0.2,
    ]);
    const boxes = new Float32Array([
      0.1, 0.1, 0.3, 0.3,
      0.5, 0.5, 0.7, 0.7,
    ]);

    const detections = postprocessDetections(scores, boxes, 0.7, 0.3);
    expect(detections.length).toBe(0);
  });

  it('should clamp box coordinates to [0,1]', () => {
    const scores = new Float32Array([0.05, 0.95]);
    const boxes = new Float32Array([-0.1, -0.2, 1.3, 1.5]);

    const detections = postprocessDetections(scores, boxes, 0.7, 0.3);

    expect(detections.length).toBe(1);
    expect(detections[0].x).toBe(0);
    expect(detections[0].y).toBe(0);
    expect(detections[0].width).toBeLessThanOrEqual(1);
    expect(detections[0].height).toBeLessThanOrEqual(1);
  });
});

// ─── Hash Computation ───

describe('Model Hash', () => {
  it('should compute deterministic SHA-256 hash', () => {
    const data = Buffer.from('test model data');
    const hash1 = computeModelHash(data);
    const hash2 = computeModelHash(data);

    expect(hash1).toBe(hash2);
    expect(hash1.length).toBe(64); // SHA-256 hex = 64 chars
  });

  it('should produce different hashes for different data', () => {
    const hash1 = computeModelHash(Buffer.from('data A'));
    const hash2 = computeModelHash(Buffer.from('data B'));

    expect(hash1).not.toBe(hash2);
  });
});

// ─── Real Model Inference (if model file exists) ───

describe('Model Loading and Inference', () => {
  it('should load UltraFace model and verify hash when file exists', async () => {
    const { existsSync } = await import('fs');
    const { loadModel, resolveModelPath } = await import('../model-loader.js');
    const modelPath = resolveModelPath('version-RFB-320.onnx');

    if (!existsSync(modelPath)) {
      // Model not downloaded in this environment — skip gracefully
      return;
    }

    const loadResult = await loadModel(ULTRAFACE_RFB_320, 'wasm', modelPath);
    expect(loadResult.success).toBe(true);
    expect(loadResult.hashVerified).toBe(true);
    expect(loadResult.actualHash).toBe(ULTRAFACE_RFB_320.sha256);
    expect(loadResult.modelSizeBytes).toBe(1270727);
    expect(loadResult.loadMs).toBeGreaterThan(0);
    expect(loadResult.session).toBeDefined();

    if (loadResult.session) {
      // Run face detection on synthetic image
      const { detectFaces } = await import('../face-detector.js');
      const width = 320;
      const height = 240;
      const pixels = new Uint8Array(width * height * 4);

      // Create synthetic face
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const idx = (y * width + x) * 4;
          const dx = (x - 160) / 60;
          const dy = (y - 120) / 80;
          if (dx * dx + dy * dy <= 1.0) {
            pixels[idx] = 220;
            pixels[idx + 1] = 180;
            pixels[idx + 2] = 150;
          } else {
            pixels[idx] = 200;
            pixels[idx + 1] = 200;
            pixels[idx + 2] = 200;
          }
          pixels[idx + 3] = 255;
        }
      }

      const detectResult = await detectFaces(loadResult.session, pixels, width, height, 0.7);
      expect(detectResult.modelName).toBe('version-RFB-320');
      expect(detectResult.runtime).toBe('wasm');
      expect(detectResult.inputWidth).toBe(320);
      expect(detectResult.inputHeight).toBe(240);
      expect(detectResult.inferenceMs).toBeGreaterThan(0);
      expect(Array.isArray(detectResult.detections)).toBe(true);

      // Dispose session
      await loadResult.session.dispose();
    }
  });
});

