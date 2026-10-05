// ─── packages/vision/src/face-detector.ts ───
// UltraFace face detection pipeline:
//   1. Preprocess image → [1, 3, 240, 320] float32 tensor
//   2. Run inference via VisionSession
//   3. Post-process: threshold filter + NMS → FaceDetection[]
//
// No external image processing library — uses raw pixel math.

import type {
  VisionSession,
  FaceDetection,
  FaceDetectionResult,
  VisionRuntime,
} from './types.js';

/** UltraFace preprocessing constants. */
const MEAN = 127.0;
const SCALE = 1.0 / 128.0;
const MODEL_WIDTH = 320;
const MODEL_HEIGHT = 240;

/** Default confidence threshold for face detection. */
const DEFAULT_CONFIDENCE_THRESHOLD = 0.7;

/** Default IoU threshold for Non-Maximum Suppression. */
const DEFAULT_NMS_IOU_THRESHOLD = 0.3;

/**
 * Preprocesses raw RGBA pixel data into UltraFace input tensor.
 *
 * Input: Uint8Array of RGBA pixels (width × height × 4 bytes).
 * Output: Float32Array in NCHW format [1, 3, 240, 320].
 *
 * The image must already be resized to MODEL_WIDTH × MODEL_HEIGHT.
 * Applies: (pixel - 127) / 128 normalization.
 */
export function preprocessImage(
  rgbaPixels: Uint8Array,
  width: number,
  height: number,
): Float32Array {
  if (width !== MODEL_WIDTH || height !== MODEL_HEIGHT) {
    throw new Error(
      `Input image must be ${MODEL_WIDTH}x${MODEL_HEIGHT}, got ${width}x${height}. Resize before calling preprocessImage.`
    );
  }

  const pixelCount = width * height;
  // NCHW: [1, 3, H, W] = 1 * 3 * 240 * 320 = 230,400 floats
  const tensor = new Float32Array(3 * pixelCount);

  for (let i = 0; i < pixelCount; i++) {
    const rgbaOffset = i * 4;
    // NCHW: channel 0 (R) at offset 0, channel 1 (G) at offset pixelCount, channel 2 (B) at offset 2*pixelCount
    tensor[i] = (rgbaPixels[rgbaOffset] - MEAN) * SCALE;                    // R
    tensor[pixelCount + i] = (rgbaPixels[rgbaOffset + 1] - MEAN) * SCALE;   // G
    tensor[2 * pixelCount + i] = (rgbaPixels[rgbaOffset + 2] - MEAN) * SCALE; // B
  }

  return tensor;
}

/**
 * Resizes an RGBA image using bilinear interpolation.
 *
 * This is a pure-JS implementation that works in any environment
 * (service worker, content script, Node.js).
 */
export function resizeRGBA(
  src: Uint8Array,
  srcWidth: number,
  srcHeight: number,
  dstWidth: number,
  dstHeight: number,
): Uint8Array {
  const dst = new Uint8Array(dstWidth * dstHeight * 4);

  const xRatio = srcWidth / dstWidth;
  const yRatio = srcHeight / dstHeight;

  for (let y = 0; y < dstHeight; y++) {
    for (let x = 0; x < dstWidth; x++) {
      const srcX = x * xRatio;
      const srcY = y * yRatio;

      const x0 = Math.floor(srcX);
      const y0 = Math.floor(srcY);
      const x1 = Math.min(x0 + 1, srcWidth - 1);
      const y1 = Math.min(y0 + 1, srcHeight - 1);

      const xFrac = srcX - x0;
      const yFrac = srcY - y0;

      const dstIdx = (y * dstWidth + x) * 4;

      for (let c = 0; c < 4; c++) {
        const topLeft = src[(y0 * srcWidth + x0) * 4 + c];
        const topRight = src[(y0 * srcWidth + x1) * 4 + c];
        const bottomLeft = src[(y1 * srcWidth + x0) * 4 + c];
        const bottomRight = src[(y1 * srcWidth + x1) * 4 + c];

        const top = topLeft * (1 - xFrac) + topRight * xFrac;
        const bottom = bottomLeft * (1 - xFrac) + bottomRight * xFrac;
        dst[dstIdx + c] = Math.round(top * (1 - yFrac) + bottom * yFrac);
      }
    }
  }

  return dst;
}

/**
 * Computes Intersection over Union (IoU) between two boxes.
 * Boxes are [x_min, y_min, x_max, y_max].
 */
function computeIoU(
  a: [number, number, number, number],
  b: [number, number, number, number],
): number {
  const interX1 = Math.max(a[0], b[0]);
  const interY1 = Math.max(a[1], b[1]);
  const interX2 = Math.min(a[2], b[2]);
  const interY2 = Math.min(a[3], b[3]);

  const interArea = Math.max(0, interX2 - interX1) * Math.max(0, interY2 - interY1);

  const areaA = (a[2] - a[0]) * (a[3] - a[1]);
  const areaB = (b[2] - b[0]) * (b[3] - b[1]);

  return interArea / (areaA + areaB - interArea + 1e-6);
}

/**
 * Non-Maximum Suppression.
 * Filters overlapping detections, keeping the highest-confidence one.
 */
function nms(
  detections: FaceDetection[],
  iouThreshold: number,
): FaceDetection[] {
  // Sort by confidence descending
  const sorted = [...detections].sort((a, b) => b.confidence - a.confidence);
  const kept: FaceDetection[] = [];

  for (const det of sorted) {
    let suppressed = false;
    for (const keptDet of kept) {
      const iou = computeIoU(
        [det.x, det.y, det.x + det.width, det.y + det.height],
        [keptDet.x, keptDet.y, keptDet.x + keptDet.width, keptDet.y + keptDet.height],
      );
      if (iou > iouThreshold) {
        suppressed = true;
        break;
      }
    }
    if (!suppressed) {
      kept.push(det);
    }
  }

  return kept;
}

/**
 * Post-processes UltraFace output tensors into face detections.
 *
 * @param scores - [1, 4420, 2] float32 — [background_score, face_score] per anchor
 * @param boxes  - [1, 4420, 4] float32 — [x_min, y_min, x_max, y_max] normalized to [0,1]
 * @param confidenceThreshold - Minimum face_score to keep
 * @param nmsIouThreshold - IoU threshold for NMS
 */
export function postprocessDetections(
  scores: Float32Array,
  boxes: Float32Array,
  confidenceThreshold: number = DEFAULT_CONFIDENCE_THRESHOLD,
  nmsIouThreshold: number = DEFAULT_NMS_IOU_THRESHOLD,
): FaceDetection[] {
  const numAnchors = scores.length / 2;
  const rawDetections: FaceDetection[] = [];

  for (let i = 0; i < numAnchors; i++) {
    const faceScore = scores[i * 2 + 1]; // Index 1 is face confidence

    if (faceScore < confidenceThreshold) continue;

    const xMin = Math.max(0, Math.min(1, boxes[i * 4 + 0]));
    const yMin = Math.max(0, Math.min(1, boxes[i * 4 + 1]));
    const xMax = Math.max(0, Math.min(1, boxes[i * 4 + 2]));
    const yMax = Math.max(0, Math.min(1, boxes[i * 4 + 3]));

    rawDetections.push({
      x: xMin,
      y: yMin,
      width: xMax - xMin,
      height: yMax - yMin,
      confidence: faceScore,
    });
  }

  return nms(rawDetections, nmsIouThreshold);
}

/**
 * Runs the full face detection pipeline on raw RGBA pixel data.
 *
 * @param session - A loaded VisionSession with UltraFace model.
 * @param rgbaPixels - Raw RGBA pixel data.
 * @param imageWidth - Original image width.
 * @param imageHeight - Original image height.
 * @param confidenceThreshold - Minimum confidence to report.
 */
export async function detectFaces(
  session: VisionSession,
  rgbaPixels: Uint8Array,
  imageWidth: number,
  imageHeight: number,
  confidenceThreshold: number = DEFAULT_CONFIDENCE_THRESHOLD,
): Promise<FaceDetectionResult> {
  const totalStart = performance.now();

  // 1. Resize to model input dimensions
  const preprocessStart = performance.now();
  let resized: Uint8Array;
  if (imageWidth === MODEL_WIDTH && imageHeight === MODEL_HEIGHT) {
    resized = rgbaPixels;
  } else {
    resized = resizeRGBA(rgbaPixels, imageWidth, imageHeight, MODEL_WIDTH, MODEL_HEIGHT);
  }

  // 2. Preprocess to NCHW float32 tensor
  const tensor = preprocessImage(resized, MODEL_WIDTH, MODEL_HEIGHT);
  const preprocessMs = performance.now() - preprocessStart;

  // 3. Run inference
  const inferenceResult = await session.infer(tensor, [1, 3, MODEL_HEIGHT, MODEL_WIDTH]);

  // 4. Extract output tensors
  const postStart = performance.now();

  // UltraFace outputs: "scores" and "boxes"
  const scoresOutput = inferenceResult.outputs.get('scores');
  const boxesOutput = inferenceResult.outputs.get('boxes');

  if (!scoresOutput || !boxesOutput) {
    // Try alternative output names
    const keys = Array.from(inferenceResult.outputs.keys());
    throw new Error(
      `Expected outputs "scores" and "boxes", got: [${keys.join(', ')}]`
    );
  }

  // 5. Post-process
  const detections = postprocessDetections(
    scoresOutput.data as Float32Array,
    boxesOutput.data as Float32Array,
    confidenceThreshold,
  );

  const postprocessMs = performance.now() - postStart;
  const totalMs = performance.now() - totalStart;

  return {
    detections,
    modelName: session.model.name,
    runtime: session.runtime,
    inputWidth: imageWidth,
    inputHeight: imageHeight,
    preprocessMs,
    inferenceMs: inferenceResult.inferenceMs,
    postprocessMs,
    totalMs,
  };
}

export interface DetectAndRedactOptions {
  confidenceThreshold?: number;
  devicePixelRatio?: number;
  scrollOffset?: { x: number; y: number };
  paddingRatio?: number;
  paddingPx?: number;
  maskColor?: { r: number; g: number; b: number; a: number };
  failClosed?: boolean;
}

export interface DetectAndRedactResult {
  redactionResult: import('@sih26171/privacy').PixelRedactionResult;
  detections: FaceDetection[];
  rawPixelsRetained: false;
  timings: {
    preprocessMs: number;
    inferenceMs: number;
    coordinateMappingMs: number;
    redactionMs: number;
    totalMs: number;
  };
}

/**
 * End-to-end perception and privacy redaction pipeline:
 * 1. Takes raw viewport RGBA pixel buffer.
 * 2. Runs local UltraFace RFB-320 ONNX inference.
 * 3. Maps normalized model bounding boxes to source screenshot coordinates.
 * 4. Applies solid mask directly over detected sensitive regions.
 * 5. Returns strictly redacted pixels; the raw buffer is not retained.
 */
export async function detectAndRedactFaces(
  session: VisionSession,
  rawRgba: Uint8Array,
  imageWidth: number,
  imageHeight: number,
  options: DetectAndRedactOptions = {},
): Promise<DetectAndRedactResult> {
  const start = performance.now();
  const { redactPixelRegions } = await import('@sih26171/privacy');
  const { mapModelBoxesToImageCoordinates } = await import('./coordinate-mapper.js');

  // 1. Run local model detection
  const detectionResult = await detectFaces(
    session,
    rawRgba,
    imageWidth,
    imageHeight,
    options.confidenceThreshold ?? DEFAULT_CONFIDENCE_THRESHOLD,
  );

  // 2. Map coordinates with padding & clamping
  const mapStart = performance.now();
  const mappedRegions = mapModelBoxesToImageCoordinates(detectionResult.detections, {
    sourceWidth: imageWidth,
    sourceHeight: imageHeight,
    devicePixelRatio: options.devicePixelRatio ?? 1.0,
    scrollOffset: options.scrollOffset ?? { x: 0, y: 0 },
    paddingRatio: options.paddingRatio ?? 0.1,
    paddingPx: options.paddingPx ?? 4,
  });
  const coordinateMappingMs = performance.now() - mapStart;

  // 3. Apply local pixel redaction (fail-closed)
  const redactStart = performance.now();
  const redactionResult = redactPixelRegions(rawRgba, imageWidth, imageHeight, mappedRegions, {
    maskColor: options.maskColor,
    failClosed: options.failClosed ?? true,
  });
  const redactionMs = performance.now() - redactStart;

  const totalMs = performance.now() - start;

  return {
    redactionResult,
    detections: detectionResult.detections,
    rawPixelsRetained: false,
    timings: {
      preprocessMs: detectionResult.preprocessMs,
      inferenceMs: detectionResult.inferenceMs,
      coordinateMappingMs,
      redactionMs,
      totalMs,
    },
  };
}

