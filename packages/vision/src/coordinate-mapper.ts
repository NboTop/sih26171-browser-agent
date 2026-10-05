// ─── packages/vision/src/coordinate-mapper.ts ───
// Coordinate transformation between normalized model space ([0, 1]) and
// browser screenshot / canvas pixel coordinates.
//
// Handles:
// - Arbitrary source image dimensions (e.g. 640x480, 1280x720, 1920x1080)
// - devicePixelRatio scaling (1x, 1.25x, 2x)
// - Viewport crops and scroll offsets
// - Configurable padding around detected sensitive regions
// - Robust clamping to ensure all coordinates remain strictly within image bounds
// - Graceful discard of malformed model outputs (NaN, negative dimensions)

import type { FaceDetection } from './types.js';

export interface CoordinateMappingOptions {
  /** Width of the target image in pixels. */
  sourceWidth: number;
  /** Height of the target image in pixels. */
  sourceHeight: number;
  /** Browser device pixel ratio (e.g. 1.0, 1.25, 2.0). Default: 1.0. */
  devicePixelRatio?: number;
  /** Scroll offset (x, y in CSS pixels) if mapping full-page or scrolled view. Default: { x: 0, y: 0 }. */
  scrollOffset?: { x: number; y: number };
  /** Viewport crop bounds within a larger screenshot (if applicable). */
  viewportCrop?: { x: number; y: number; width: number; height: number };
  /** Relative padding added to all sides (e.g. 0.1 expands box by 10%). Default: 0. */
  paddingRatio?: number;
  /** Absolute pixel padding added to all sides. Default: 0. */
  paddingPx?: number;
}

export interface MappedPixelRegion {
  kind: 'FACE' | 'TEXT' | 'SECRET' | 'UNKNOWN';
  x: number;
  y: number;
  width: number;
  height: number;
  confidence: number;
  source: 'LOCAL_MODEL' | 'DOM' | 'OCR';
}

/**
 * Maps normalized detection bounding boxes ([0, 1]) to screenshot pixel coordinates.
 *
 * @param detections - Array of normalized detections from local vision model.
 * @param options - Image dimensions, DPR, scroll offsets, and padding options.
 * @returns Array of clamped pixel regions ready for canvas/pixel redaction.
 */
export function mapModelBoxesToImageCoordinates(
  detections: FaceDetection[],
  options: CoordinateMappingOptions,
): MappedPixelRegion[] {
  const {
    sourceWidth,
    sourceHeight,
    devicePixelRatio = 1.0,
    scrollOffset = { x: 0, y: 0 },
    viewportCrop,
    paddingRatio = 0.0,
    paddingPx = 0,
  } = options;

  if (sourceWidth <= 0 || sourceHeight <= 0) {
    return [];
  }

  const mappedRegions: MappedPixelRegion[] = [];

  for (const det of detections) {
    // 1. Discard malformed detections
    if (
      det === null ||
      det === undefined ||
      isNaN(det.x) ||
      isNaN(det.y) ||
      isNaN(det.width) ||
      isNaN(det.height) ||
      isNaN(det.confidence) ||
      det.width <= 0 ||
      det.height <= 0
    ) {
      continue;
    }

    // 2. Base mapping from normalized space [0, 1] to target image dimensions
    let pixelX: number;
    let pixelY: number;
    let pixelW: number;
    let pixelH: number;

    if (viewportCrop) {
      pixelX = viewportCrop.x + det.x * viewportCrop.width;
      pixelY = viewportCrop.y + det.y * viewportCrop.height;
      pixelW = det.width * viewportCrop.width;
      pixelH = det.height * viewportCrop.height;
    } else {
      pixelX = det.x * sourceWidth;
      pixelY = det.y * sourceHeight;
      pixelW = det.width * sourceWidth;
      pixelH = det.height * sourceHeight;
    }

    // 3. Apply scroll offset if provided
    if (scrollOffset.x !== 0 || scrollOffset.y !== 0) {
      // Scale scroll offset by devicePixelRatio if screenshot is in physical device pixels
      const effectiveScrollX = scrollOffset.x * devicePixelRatio;
      const effectiveScrollY = scrollOffset.y * devicePixelRatio;
      pixelX -= effectiveScrollX;
      pixelY -= effectiveScrollY;
    }

    // 4. Add configurable padding around the detected face
    const padX = pixelW * paddingRatio + paddingPx * devicePixelRatio;
    const padY = pixelH * paddingRatio + paddingPx * devicePixelRatio;

    const paddedX = pixelX - padX;
    const paddedY = pixelY - padY;
    const paddedW = pixelW + 2 * padX;
    const paddedH = pixelH + 2 * padY;

    // 5. Strict clamping to target image bounds
    const clampedX = Math.max(0, Math.min(sourceWidth, paddedX));
    const clampedY = Math.max(0, Math.min(sourceHeight, paddedY));
    const rightEdge = Math.max(clampedX, Math.min(sourceWidth, paddedX + paddedW));
    const bottomEdge = Math.max(clampedY, Math.min(sourceHeight, paddedY + paddedH));

    const finalWidth = rightEdge - clampedX;
    const finalHeight = bottomEdge - clampedY;

    // Discard if completely outside the image bounds
    if (finalWidth <= 0 || finalHeight <= 0) {
      continue;
    }

    mappedRegions.push({
      kind: 'FACE',
      x: Number(clampedX.toFixed(2)),
      y: Number(clampedY.toFixed(2)),
      width: Number(finalWidth.toFixed(2)),
      height: Number(finalHeight.toFixed(2)),
      confidence: Number(det.confidence.toFixed(4)),
      source: 'LOCAL_MODEL',
    });
  }

  return mappedRegions;
}

/**
 * Maps OCR detected text regions (normalized or pixel) to source screenshot coordinates.
 * Supports padding, DPR scaling, scroll offset, and strict bound clamping.
 */
export function mapOCRBoxesToImageCoordinates(
  regions: Array<{
    box: { x: number; y: number; width: number; height: number };
    confidence: number;
    kind?: 'TEXT' | 'SECRET';
  }>,
  options: CoordinateMappingOptions,
): MappedPixelRegion[] {
  const {
    sourceWidth,
    sourceHeight,
    devicePixelRatio = 1.0,
    scrollOffset = { x: 0, y: 0 },
    viewportCrop,
    paddingRatio = 0.0,
    paddingPx = 0,
  } = options;

  if (sourceWidth <= 0 || sourceHeight <= 0) {
    return [];
  }

  const mappedRegions: MappedPixelRegion[] = [];

  for (const reg of regions) {
    const box = reg.box;
    // 1. Discard malformed detections
    if (
      !box ||
      isNaN(box.x) ||
      isNaN(box.y) ||
      isNaN(box.width) ||
      isNaN(box.height) ||
      isNaN(reg.confidence) ||
      box.width <= 0 ||
      box.height <= 0
    ) {
      continue;
    }

    // 2. Base mapping from normalized space [0, 1] to target image dimensions
    let pixelX: number;
    let pixelY: number;
    let pixelW: number;
    let pixelH: number;

    if (viewportCrop) {
      pixelX = viewportCrop.x + box.x * viewportCrop.width;
      pixelY = viewportCrop.y + box.y * viewportCrop.height;
      pixelW = box.width * viewportCrop.width;
      pixelH = box.height * viewportCrop.height;
    } else {
      pixelX = box.x * sourceWidth;
      pixelY = box.y * sourceHeight;
      pixelW = box.width * sourceWidth;
      pixelH = box.height * sourceHeight;
    }

    // 3. Apply scroll offset if provided
    if (scrollOffset.x !== 0 || scrollOffset.y !== 0) {
      const effectiveScrollX = scrollOffset.x * devicePixelRatio;
      const effectiveScrollY = scrollOffset.y * devicePixelRatio;
      pixelX -= effectiveScrollX;
      pixelY -= effectiveScrollY;
    }

    // 4. Add configurable padding around the detected text box
    const padX = pixelW * paddingRatio + paddingPx * devicePixelRatio;
    const padY = pixelH * paddingRatio + paddingPx * devicePixelRatio;

    const paddedX = pixelX - padX;
    const paddedY = pixelY - padY;
    const paddedW = pixelW + 2 * padX;
    const paddedH = pixelH + 2 * padY;

    // 5. Strict clamping to image bounds
    const clampedX = Math.max(0, Math.min(sourceWidth, paddedX));
    const clampedY = Math.max(0, Math.min(sourceHeight, paddedY));
    const rightEdge = Math.max(clampedX, Math.min(sourceWidth, paddedX + paddedW));
    const bottomEdge = Math.max(clampedY, Math.min(sourceHeight, paddedY + paddedH));

    const finalWidth = rightEdge - clampedX;
    const finalHeight = bottomEdge - clampedY;

    if (finalWidth <= 0 || finalHeight <= 0) {
      continue;
    }

    mappedRegions.push({
      kind: reg.kind ?? 'TEXT',
      x: Number(clampedX.toFixed(2)),
      y: Number(clampedY.toFixed(2)),
      width: Number(finalWidth.toFixed(2)),
      height: Number(finalHeight.toFixed(2)),
      confidence: Number(reg.confidence.toFixed(4)),
      source: 'OCR',
    });
  }

  return mappedRegions;
}

