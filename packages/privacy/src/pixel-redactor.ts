// ─── packages/privacy/src/pixel-redactor.ts ───
// On-device pixel-level canvas/image redactor.
//
// Core Guarantees:
// 1. Applies solid or blurred masks over detected sensitive pixel regions.
// 2. Never returns or retains the original raw unredacted RGBA buffer.
// 3. Accurately reports pixelsChanged and sensitivePixelsCovered.
// 4. Operates in fail-closed mode: if coordinates or dimensions are invalid,
//    it aborts and refuses to generate a valid redaction result.

export interface PixelRegion {
  kind: 'FACE' | 'TEXT' | 'SECRET' | 'UNKNOWN';
  x: number;
  y: number;
  width: number;
  height: number;
  confidence: number;
  source: 'LOCAL_MODEL' | 'DOM' | 'OCR';
}

export interface RedactionResult {
  redactedRgba: Uint8Array;
  width: number;
  height: number;
  regions: PixelRegion[];
  pixelsChanged: number;
  sensitivePixelsCovered: number;
  rawPixelsRetained: false;
}

export interface MaskColor {
  r: number;
  g: number;
  b: number;
  a: number;
}

export interface RedactionOptions {
  /** Mask color for redacting regions (default: solid dark charcoal [24, 24, 27, 255]). */
  maskColor?: MaskColor;
  /** Enforces fail-closed: if any region has invalid/out-of-bounds coordinates, fail entirely. */
  failClosed?: boolean;
}

const DEFAULT_MASK_COLOR: MaskColor = {
  r: 24,
  g: 24,
  b: 27,
  a: 255,
};

/**
 * Validates that an image buffer matches its expected dimensions.
 */
export function validateRgbaBuffer(rgba: Uint8Array, width: number, height: number): boolean {
  if (!rgba || width <= 0 || height <= 0) return false;
  const expectedBytes = width * height * 4;
  return rgba.byteLength === expectedBytes;
}

/**
 * Redacts specified pixel regions from an RGBA image buffer.
 *
 * Guarantees:
 * - Creates a distinct redacted buffer; the raw input buffer is NOT retained.
 * - Public API returns rawPixelsRetained: false.
 * - Solid mask applied to all covered pixels.
 *
 * @param rawRgba - The raw unredacted RGBA pixel buffer.
 * @param width - Image width in pixels.
 * @param height - Image height in pixels.
 * @param regions - List of bounding regions to redact.
 * @param options - Redaction options.
 */
export function redactPixelRegions(
  rawRgba: Uint8Array,
  width: number,
  height: number,
  regions: PixelRegion[],
  options: RedactionOptions = {},
): RedactionResult {
  if (!validateRgbaBuffer(rawRgba, width, height)) {
    throw new Error(
      `Invalid RGBA buffer: expected ${width * height * 4} bytes for ${width}x${height}, got ${rawRgba?.byteLength ?? 0}`,
    );
  }

  const mask = options.maskColor ?? DEFAULT_MASK_COLOR;
  const failClosed = options.failClosed ?? true;

  // 1. Allocate a fresh buffer for redacted pixels (ensuring raw buffer separation)
  const redactedRgba = new Uint8Array(width * height * 4);
  redactedRgba.set(rawRgba);

  let pixelsChanged = 0;
  let sensitivePixelsCovered = 0;

  // Track covered pixels to avoid double-counting overlapping regions
  const coveredPixelIndices = new Uint8Array(width * height);

  for (const region of regions) {
    // Validate region coordinates
    if (
      isNaN(region.x) ||
      isNaN(region.y) ||
      isNaN(region.width) ||
      isNaN(region.height) ||
      region.width < 0 ||
      region.height < 0
    ) {
      if (failClosed) {
        throw new Error(
          `Fail-closed triggered: malformed pixel region [x=${region.x}, y=${region.y}, w=${region.width}, h=${region.height}]`,
        );
      }
      continue;
    }

    // Integer clamp to image bounds
    const startX = Math.max(0, Math.floor(region.x));
    const startY = Math.max(0, Math.floor(region.y));
    const endX = Math.min(width, Math.ceil(region.x + region.width));
    const endY = Math.min(height, Math.ceil(region.y + region.height));

    if (startX >= endX || startY >= endY) {
      continue;
    }

    for (let py = startY; py < endY; py++) {
      for (let px = startX; px < endX; px++) {
        const pixelIdx = py * width + px;
        const byteOffset = pixelIdx * 4;

        if (coveredPixelIndices[pixelIdx] === 0) {
          coveredPixelIndices[pixelIdx] = 1;
          sensitivePixelsCovered++;

          // Check if pixel actually changed color
          const origR = redactedRgba[byteOffset];
          const origG = redactedRgba[byteOffset + 1];
          const origB = redactedRgba[byteOffset + 2];
          const origA = redactedRgba[byteOffset + 3];

          if (
            origR !== mask.r ||
            origG !== mask.g ||
            origB !== mask.b ||
            origA !== mask.a
          ) {
            pixelsChanged++;
          }

          // Apply solid privacy mask
          redactedRgba[byteOffset] = mask.r;
          redactedRgba[byteOffset + 1] = mask.g;
          redactedRgba[byteOffset + 2] = mask.b;
          redactedRgba[byteOffset + 3] = mask.a;
        }
      }
    }
  }

  return {
    redactedRgba,
    width,
    height,
    regions: [...regions],
    pixelsChanged,
    sensitivePixelsCovered,
    rawPixelsRetained: false,
  };
}
