// ─── packages/vision/src/ocr-types.ts ───
// Type definitions for the local OCR inference engine.
// Defines bounding boxes, text regions, inference options, and result structures.

import type { VisionRuntime, LocalModel } from './types.js';

/** Bounding box in normalized [0, 1] coordinates. */
export interface OCRNormalizedBox {
  x: number;      // [0, 1] relative to image width
  y: number;      // [0, 1] relative to image height
  width: number;  // [0, 1] relative to image width
  height: number; // [0, 1] relative to image height
}

/** Bounding box in source screenshot pixel coordinates. */
export interface OCRPixelBox {
  x: number;      // integer pixel coordinate
  y: number;      // integer pixel coordinate
  width: number;  // integer pixel width
  height: number; // integer pixel height
}

/** A detected and recognized text region. */
export interface OCRTextRegion {
  /** Recognized text string. */
  text: string;
  /** Overall confidence score [0, 1]. */
  confidence: number;
  /** Normalized bounding box [0, 1]. */
  box: OCRNormalizedBox;
  /** Bounding box in source pixel coordinates. */
  pixelBox: OCRPixelBox;
  /** Detection confidence for this region [0, 1]. */
  detConfidence: number;
  /** Character-level recognition confidence [0, 1]. */
  recConfidence: number;
}

/** Options for configuring OCR execution. */
export interface OCROptions {
  /** Target execution runtime ('wasm' | 'webgpu'). Default: 'wasm'. */
  runtime?: VisionRuntime;
  /** Probability threshold for text pixel classification in DBNet. Default: 0.3. */
  detThreshold?: number;
  /** Average probability threshold for keeping a bounding box. Default: 0.5. */
  boxThreshold?: number;
  /** Minimum width in pixels for a valid text region. Default: 8. */
  minBoxWidth?: number;
  /** Minimum height in pixels for a valid text region. Default: 6. */
  minBoxHeight?: number;
  /** Padding expansion ratio applied to DBNet boxes. Default: 0.4. */
  boxPaddingRatio?: number;
  /** Optional task-relevant Region-of-Interest boxes (e.g. form area or viewport). Only intersecting boxes are recognized via CRNN. */
  roiBoxes?: OCRPixelBox[];
  /** Optional observation cache key (e.g. hash of screenshot + DOM epoch). If key matches cache, returns in <1ms. */
  cacheKey?: string;
}

/** Complete result returned from local OCR inference. */
export interface OCRInferenceResult {
  /** Detected and recognized text regions. */
  regions: OCRTextRegion[];
  /** Model metadata for text detector. */
  detModel: LocalModel;
  /** Model metadata for text recognizer. */
  recModel: LocalModel;
  /** Execution runtime used for inference. */
  runtime: VisionRuntime;
  /** Input image width in pixels. */
  imageWidth: number;
  /** Input image height in pixels. */
  imageHeight: number;
  /** Preprocessing time in milliseconds. */
  preprocessMs: number;
  /** Detection inference time in milliseconds. */
  detInferenceMs: number;
  /** Recognition inference time in milliseconds. */
  recInferenceMs: number;
  /** Postprocessing time in milliseconds. */
  postprocessMs: number;
  /** Total elapsed time in milliseconds. */
  totalMs: number;
  /** Whether this observation result was served from the local observation cache. */
  fromCache?: boolean;
  /** Total text bounding boxes detected by DBNet before ROI filtering. */
  totalBoxesDetected?: number;
  /** Count of bounding boxes processed by the CRNN recognizer. */
  recognizedBoxesCount?: number;
}
