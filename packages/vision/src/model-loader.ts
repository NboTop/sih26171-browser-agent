// ─── packages/vision/src/model-loader.ts ───
// Loads ONNX models from local filesystem, verifies SHA-256 integrity,
// and creates an InferenceSession with the selected runtime.
//
// This module enforces:
//   1. Model must exist on disk (no remote fetching).
//   2. SHA-256 must match the registry entry (if set).
//   3. Model size must be reported accurately.
//   4. Load time is measured.

import { createHash } from 'crypto';
import { readFile, stat } from 'fs/promises';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import type {
  LocalModel,
  VisionRuntime,
  VisionSession,
  InferenceOutput,
  ModelLoadResult,
} from './types.js';
import { getExecutionProviders } from './runtime.js';

/**
 * Computes SHA-256 hash of a buffer.
 */
export function computeModelHash(data: Buffer | Uint8Array): string {
  const hash = createHash('sha256');
  hash.update(data);
  return hash.digest('hex');
}

/**
 * Returns the absolute path to a model file in the models/ directory.
 */
export function resolveModelPath(modelFilename: string): string {
  // Resolve relative to this file's directory → ../models/
  const thisDir = dirname(fileURLToPath(import.meta.url));
  return resolve(thisDir, '..', 'models', modelFilename);
}

/**
 * Loads and verifies a local ONNX model, then creates an InferenceSession.
 *
 * Steps:
 *   1. Read model file from disk.
 *   2. Compute SHA-256 and verify against registry.
 *   3. Record file size.
 *   4. Create ONNX InferenceSession with selected execution providers.
 *   5. Return session wrapper with timing metrics.
 *
 * @param modelMeta - Model metadata from the registry.
 * @param runtime - Selected execution runtime (webgpu or wasm).
 * @param modelPath - Optional override for model file path.
 */
export async function loadModel(
  modelMeta: LocalModel,
  runtime: VisionRuntime,
  modelPath?: string,
): Promise<ModelLoadResult> {
  const start = performance.now();

  const filePath = modelPath || resolveModelPath(`${modelMeta.name}.onnx`);

  // 1. Read model file
  let modelBytes: Buffer;
  try {
    modelBytes = await readFile(filePath);
  } catch (err) {
    return {
      success: false,
      loadMs: performance.now() - start,
      hashVerified: false,
      actualHash: '',
      expectedHash: modelMeta.sha256,
      modelSizeBytes: 0,
      error: `Model file not found: ${filePath}. Run "npm run vision:setup" to download and verify the model.`,
    };
  }

  // 2. Get file size
  const fileStats = await stat(filePath);
  const modelSizeBytes = fileStats.size;

  // 3. Compute and verify SHA-256
  const actualHash = computeModelHash(modelBytes);
  const hashVerified =
    modelMeta.sha256 === '' || // Empty hash means "not yet registered" (first setup)
    modelMeta.sha256 === actualHash;

  if (!hashVerified) {
    return {
      success: false,
      loadMs: performance.now() - start,
      hashVerified: false,
      actualHash,
      expectedHash: modelMeta.sha256,
      modelSizeBytes,
      error: `SHA-256 mismatch: expected ${modelMeta.sha256}, got ${actualHash}. Model file may be corrupted or tampered with.`,
    };
  }

  // 4. Create ONNX Runtime InferenceSession
  // Dynamic import to avoid bundling issues in non-Node environments
  let ort: any;
  try {
    ort = await import('onnxruntime-web');
  } catch (err) {
    // Try the node-specific import
    try {
      ort = await import('onnxruntime-node');
    } catch {
      return {
        success: false,
        loadMs: performance.now() - start,
        hashVerified,
        actualHash,
        expectedHash: modelMeta.sha256,
        modelSizeBytes,
        error: `Failed to import ONNX Runtime: ${err instanceof Error ? err.message : String(err)}. Ensure onnxruntime-web or onnxruntime-node is installed.`,
      };
    }
  }

  let ortSession: any;
  try {
    const providers = getExecutionProviders(runtime);
    ortSession = await ort.InferenceSession.create(
      modelBytes.buffer,
      {
        executionProviders: providers,
        graphOptimizationLevel: 'all',
      },
    );
  } catch (err) {
    // If WebGPU fails, try WASM fallback
    if (runtime === 'webgpu') {
      try {
        ortSession = await ort.InferenceSession.create(
          modelBytes.buffer,
          {
            executionProviders: ['wasm'],
            graphOptimizationLevel: 'all',
          },
        );
        runtime = 'wasm'; // Record actual runtime used
      } catch (fallbackErr) {
        return {
          success: false,
          loadMs: performance.now() - start,
          hashVerified,
          actualHash,
          expectedHash: modelMeta.sha256,
          modelSizeBytes,
          error: `ONNX session creation failed (both WebGPU and WASM): ${fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr)}`,
        };
      }
    } else {
      // If wasm failed, attempt fallback to onnxruntime-node cpu if available (e.g. in Node test runners)
      try {
        const ortNode = await import('onnxruntime-node');
        ortSession = await ortNode.InferenceSession.create(
          modelBytes.buffer,
          {
            executionProviders: ['cpu'],
            graphOptimizationLevel: 'all',
          },
        );
        ort = ortNode;
      } catch {
        return {
          success: false,
          loadMs: performance.now() - start,
          hashVerified,
          actualHash,
          expectedHash: modelMeta.sha256,
          modelSizeBytes,
          error: `ONNX session creation failed: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }
  }

  const loadMs = performance.now() - start;

  // 5. Create VisionSession wrapper
  const session: VisionSession = {
    model: {
      ...modelMeta,
      sha256: actualHash,
      sizeBytes: modelSizeBytes,
    },
    runtime,

    async infer(input: Float32Array, inputShape: number[]): Promise<InferenceOutput> {
      const inferStart = performance.now();

      const inputTensor = new ort.Tensor('float32', input, inputShape);
      const feeds: Record<string, any> = {};
      feeds[modelMeta.inputSchema.name] = inputTensor;

      const results = await ortSession.run(feeds);

      const outputs = new Map<string, { data: Float32Array | Int32Array; shape: number[] }>();
      for (const [name, tensor] of Object.entries(results)) {
        const t = tensor as any;
        outputs.set(name, {
          data: t.data as Float32Array,
          shape: Array.from(t.dims) as number[],
        });
      }

      const inferenceMs = performance.now() - inferStart;

      return { outputs, inferenceMs };
    },

    async dispose(): Promise<void> {
      await ortSession.release();
    },
  };

  return {
    success: true,
    session,
    loadMs,
    hashVerified,
    actualHash,
    expectedHash: modelMeta.sha256,
    modelSizeBytes,
  };
}
