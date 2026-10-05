// ─── packages/vision/src/model-registry.ts ───
// Registry of known, documented local models.
// Each model entry provides complete metadata required by the model policy.
// No model is loaded here — this is pure metadata.

import type { LocalModel } from './types.js';

/**
 * UltraFace RFB-320 — Ultra-Light-Fast-Generic Face Detector.
 *
 * Model policy documentation:
 *   - model name: version-RFB-320
 *   - source URL: https://github.com/onnx/models/raw/main/validated/vision/body_analysis/ultraface/models/version-RFB-320.onnx
 *   - license: MIT (https://github.com/Linzaer/Ultra-Light-Fast-Generic-Face-Detector-1MB/blob/master/LICENSE)
 *   - model file size: ~1.2 MB (1,255,436 bytes typical)
 *   - SHA-256: verified after download (set during setup)
 *   - input tensor: [1, 3, 240, 320] float32 (NCHW: batch, channels, height, width)
 *   - output tensors:
 *       "scores": [1, 4420, 2] float32 — background/face confidence per anchor
 *       "boxes":  [1, 4420, 4] float32 — normalized [x_min, y_min, x_max, y_max] per anchor
 *   - supported operators: Conv, BatchNormalization, Relu, MaxPool, Concat, Reshape, Softmax
 *   - expected runtime: WASM ~15-50ms, WebGPU ~5-15ms per frame
 *   - known limitations:
 *       - Input must be 320x240 (resize required for other sizes)
 *       - Small faces (<20px at original resolution) may be missed
 *       - No face landmark detection
 *       - No face recognition/identification
 *       - Performance depends on device GPU/CPU
 */
export const ULTRAFACE_RFB_320: LocalModel = {
  name: 'version-RFB-320',
  version: '1.0',
  sha256: '34cd7e60aeff28744c657de7a3dc64e872d506741de66987f3426f2b79f88017',
  sizeBytes: 1270727,
  inputSchema: {
    name: 'input',
    shape: [1, 3, 240, 320],
    dtype: 'float32',
  },
  outputSchema: [
    {
      name: 'scores',
      shape: [1, 4420, 2],
      dtype: 'float32',
    },
    {
      name: 'boxes',
      shape: [1, 4420, 4],
      dtype: 'float32',
    },
  ],
  license: 'MIT',
  sourceUrl: 'https://github.com/onnx/models/raw/main/validated/vision/body_analysis/ultraface/models/version-RFB-320.onnx',
  limitations: [
    'Input must be resized to 320x240',
    'Small faces (<20px at original resolution) may be missed',
    'No face landmark detection',
    'No face recognition or identification',
    'Preprocessing: mean=[127,127,127], scale=1/128',
  ],
};

export const CH_PP_OCRV3_DET: LocalModel = {
  name: 'ch_PP-OCRv3_det_infer',
  version: '3.0',
  sha256: '3439588c030faea393a54515f51e983d8e155b19a2e8aba7891934c1cf0de526',
  sizeBytes: 2432880,
  inputSchema: {
    name: 'x',
    shape: [1, 3, -1, -1],
    dtype: 'float32',
  },
  outputSchema: [
    {
      name: 'sigmoid_0.tmp_0',
      shape: [1, 1, -1, -1],
      dtype: 'float32',
    },
  ],
  license: 'Apache-2.0',
  sourceUrl: 'https://huggingface.co/SWHL/RapidOCR/resolve/main/PP-OCRv3/ch_PP-OCRv3_det_infer.onnx',
  limitations: [
    'Image dimensions must be divisible by 32',
    'Preprocessing: mean=[0.485, 0.456, 0.406], std=[0.229, 0.224, 0.225]',
    'Outputs a probability segmentation map; connected component or polygon thresholding required',
  ],
};

export const EN_PP_OCRV3_REC: LocalModel = {
  name: 'en_PP-OCRv3_rec_infer',
  version: '3.0',
  sha256: 'ef7abd8bd3629ae57ea2c28b425c1bd258a871b93fd2fe7c433946ade9b5d9ea',
  sizeBytes: 8967018,
  inputSchema: {
    name: 'x',
    shape: [1, 3, 48, -1],
    dtype: 'float32',
  },
  outputSchema: [
    {
      name: 'softmax_2.tmp_0',
      shape: [1, -1, 97],
      dtype: 'float32',
    },
  ],
  license: 'Apache-2.0',
  sourceUrl: 'https://huggingface.co/SWHL/RapidOCR/resolve/main/PP-OCRv3/en_PP-OCRv3_rec_infer.onnx',
  limitations: [
    'Height must be 48 pixels; width is dynamic (multiple of 32 recommended)',
    'Preprocessing: (pixel / 255.0 - 0.5) / 0.5',
    'CTC greedy decoding requires 95-character English dictionary + blank symbol at index 0',
  ],
};

/** All registered models indexed by name. */
export const MODEL_REGISTRY: Record<string, LocalModel> = {
  'version-RFB-320': ULTRAFACE_RFB_320,
  'ch_PP-OCRv3_det_infer': CH_PP_OCRV3_DET,
  'en_PP-OCRv3_rec_infer': EN_PP_OCRV3_REC,
};

/**
 * Returns the expected filesystem path for a model relative to package root.
 */
export function getModelPath(modelName: string): string {
  return `models/${modelName}.onnx`;
}
