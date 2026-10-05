// ─── packages/vision/src/benchmark.ts ───
// Benchmark harness for vision inference.
// Measures cold load and warm inference timing.

import type { BenchmarkResult, LocalModel, VisionRuntime } from './types.js';
import { loadModel } from './model-loader.js';
import { detectFaces, preprocessImage, resizeRGBA } from './face-detector.js';

const MODEL_WIDTH = 320;
const MODEL_HEIGHT = 240;

/**
 * Runs a complete benchmark: cold model load + warm inference.
 *
 * @param modelMeta - Model metadata from registry.
 * @param runtime - Execution runtime to use.
 * @param testImage - RGBA pixel data for the test image.
 * @param imageWidth - Test image width.
 * @param imageHeight - Test image height.
 * @param warmIterations - Number of warm inference iterations (default: 5).
 * @param modelPath - Optional override for model file path.
 */
export async function runBenchmark(
  modelMeta: LocalModel,
  runtime: VisionRuntime,
  testImage: Uint8Array,
  imageWidth: number,
  imageHeight: number,
  warmIterations: number = 5,
  modelPath?: string,
): Promise<BenchmarkResult> {
  // 1. Cold load
  const loadResult = await loadModel(modelMeta, runtime, modelPath);

  if (!loadResult.success || !loadResult.session) {
    return {
      modelName: modelMeta.name,
      modelHash: loadResult.actualHash,
      modelSizeBytes: loadResult.modelSizeBytes,
      runtime,
      inputDimensions: `${imageWidth}x${imageHeight}→${MODEL_WIDTH}x${MODEL_HEIGHT}`,
      detectionCount: 0,
      coldLoadMs: loadResult.loadMs,
      warmInferenceMs: 0,
      success: false,
      error: loadResult.error,
    };
  }

  const session = loadResult.session;

  try {
    // 2. First inference (cold)
    const coldResult = await detectFaces(session, testImage, imageWidth, imageHeight);
    const detectionCount = coldResult.detections.length;

    // 3. Warm inference (average of N iterations)
    const warmTimes: number[] = [];
    for (let i = 0; i < warmIterations; i++) {
      const warmResult = await detectFaces(session, testImage, imageWidth, imageHeight);
      warmTimes.push(warmResult.inferenceMs);
    }
    const avgWarmMs = warmTimes.reduce((a, b) => a + b, 0) / warmTimes.length;

    return {
      modelName: modelMeta.name,
      modelHash: loadResult.actualHash,
      modelSizeBytes: loadResult.modelSizeBytes,
      runtime: session.runtime, // May differ from requested if fallback occurred
      inputDimensions: `${imageWidth}x${imageHeight}→${MODEL_WIDTH}x${MODEL_HEIGHT}`,
      detectionCount,
      coldLoadMs: loadResult.loadMs,
      warmInferenceMs: Number(avgWarmMs.toFixed(3)),
      success: true,
    };
  } catch (err) {
    return {
      modelName: modelMeta.name,
      modelHash: loadResult.actualHash,
      modelSizeBytes: loadResult.modelSizeBytes,
      runtime: session.runtime,
      inputDimensions: `${imageWidth}x${imageHeight}→${MODEL_WIDTH}x${MODEL_HEIGHT}`,
      detectionCount: 0,
      coldLoadMs: loadResult.loadMs,
      warmInferenceMs: 0,
      success: false,
      error: `Inference failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    await session.dispose();
  }
}
