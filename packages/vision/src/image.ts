// ─── packages/vision/src/image.ts ───
// Self-contained image utilities for PrivacySight Agent.
//
// Works in both Node.js and Browser/Extension service workers without native C++ addons.
// Provides:
// - Deterministic synthetic face fixture generation with known ground-truth coordinates
// - BMP encoding for generating data URLs or visual inspection buffers
// - Pixel buffer decoding and hashing utilities

import { createHash } from 'crypto';

export interface SyntheticFaceAnnotation {
  x: number;      // normalized [0, 1]
  y: number;      // normalized [0, 1]
  width: number;  // normalized [0, 1]
  height: number; // normalized [0, 1]
  label: string;
}

export interface SyntheticFixtureResult {
  rgba: Uint8Array;
  width: number;
  height: number;
  annotations: SyntheticFaceAnnotation[];
  canarySecret?: string;
  sha256: string;
}

/**
 * Creates a synthetic image fixture with one or more face-like oval features.
 * Used for deterministic, reproducible offline vision testing.
 */
export function createSyntheticFaceFixture(options: {
  width?: number;
  height?: number;
  canarySecret?: string;
  faceCount?: 1 | 2;
} = {}): SyntheticFixtureResult {
  const width = options.width ?? 320;
  const height = options.height ?? 240;
  const pixels = new Uint8Array(width * height * 4);

  // 1. Background: Light neutral gray [210, 210, 210, 255]
  for (let i = 0; i < width * height; i++) {
    const offset = i * 4;
    pixels[offset + 0] = 210;
    pixels[offset + 1] = 210;
    pixels[offset + 2] = 210;
    pixels[offset + 3] = 255;
  }

  const annotations: SyntheticFaceAnnotation[] = [];

  const drawFace = (cx: number, cy: number, rx: number, ry: number, label: string) => {
    // Face oval
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const dx = (x - cx) / rx;
        const dy = (y - cy) / ry;
        if (dx * dx + dy * dy <= 1.0) {
          const idx = (y * width + x) * 4;
          pixels[idx + 0] = 225; // R
          pixels[idx + 1] = 185; // G
          pixels[idx + 2] = 155; // B
        }
      }
    }

    // Eyes (dark spots)
    const eyeY = cy - Math.floor(ry * 0.2);
    const eyeR = Math.max(2, Math.floor(rx * 0.15));
    const leftEyeX = cx - Math.floor(rx * 0.35);
    const rightEyeX = cx + Math.floor(rx * 0.35);

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const dLeft = Math.hypot(x - leftEyeX, y - eyeY);
        const dRight = Math.hypot(x - rightEyeX, y - eyeY);
        if (dLeft <= eyeR || dRight <= eyeR) {
          const idx = (y * width + x) * 4;
          pixels[idx + 0] = 30;
          pixels[idx + 1] = 25;
          pixels[idx + 2] = 25;
        }
      }
    }

    // Mouth (horizontal dark line)
    const mouthY = cy + Math.floor(ry * 0.35);
    const mouthHalfWidth = Math.floor(rx * 0.4);
    for (let x = cx - mouthHalfWidth; x <= cx + mouthHalfWidth; x++) {
      for (let dy = -2; dy <= 2; dy++) {
        const my = mouthY + dy;
        if (my >= 0 && my < height && x >= 0 && x < width) {
          const idx = (my * width + x) * 4;
          pixels[idx + 0] = 50;
          pixels[idx + 1] = 30;
          pixels[idx + 2] = 30;
        }
      }
    }

    annotations.push({
      x: Number(((cx - rx) / width).toFixed(4)),
      y: Number(((cy - ry) / height).toFixed(4)),
      width: Number(((2 * rx) / width).toFixed(4)),
      height: Number(((2 * ry) / height).toFixed(4)),
      label,
    });
  };

  if (options.faceCount === 2) {
    // Face 1 (left side)
    drawFace(Math.floor(width * 0.3), Math.floor(height * 0.5), Math.floor(width * 0.15), Math.floor(height * 0.28), 'face_left');
    // Face 2 (right side)
    drawFace(Math.floor(width * 0.7), Math.floor(height * 0.5), Math.floor(width * 0.15), Math.floor(height * 0.28), 'face_right');
  } else {
    // Single centered face
    drawFace(Math.floor(width * 0.5), Math.floor(height * 0.5), Math.floor(width * 0.1875), Math.floor(height * 0.3333), 'face_center');
  }

  // Compute SHA-256 of raw unredacted pixels
  const hash = createHash('sha256');
  hash.update(pixels);
  const sha256 = hash.digest('hex');

  return {
    rgba: pixels,
    width,
    height,
    annotations,
    canarySecret: options.canarySecret,
    sha256,
  };
}

/**
 * Encodes an RGBA Uint8Array into a self-contained 24-bit uncompressed BMP image.
 * Requires zero native dependencies and renders natively in modern browsers.
 */
export function encodeRgbaToBmp(rgba: Uint8Array, width: number, height: number): Uint8Array {
  // BMP rows are padded to multiple of 4 bytes
  const rowSize = Math.floor((24 * width + 31) / 32) * 4;
  const pixelArraySize = rowSize * height;
  const fileSize = 54 + pixelArraySize; // 14 byte file header + 40 byte DIB header

  const buffer = new ArrayBuffer(fileSize);
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);

  // ── BMP File Header (14 bytes) ──
  bytes[0] = 0x42; // 'B'
  bytes[1] = 0x4d; // 'M'
  view.setUint32(2, fileSize, true);      // File size
  view.setUint16(6, 0, true);              // Reserved
  view.setUint16(8, 0, true);              // Reserved
  view.setUint32(10, 54, true);            // Pixel offset

  // ── DIB Header: BITMAPINFOHEADER (40 bytes) ──
  view.setUint32(14, 40, true);            // Header size
  view.setInt32(18, width, true);          // Image width
  view.setInt32(22, height, true);         // Image height (positive = bottom-up)
  view.setUint16(26, 1, true);             // Color planes
  view.setUint16(28, 24, true);            // Bits per pixel (24-bit BGR)
  view.setUint32(30, 0, true);             // Compression: BI_RGB (none)
  view.setUint32(34, pixelArraySize, true);// Image size
  view.setInt32(38, 2835, true);           // Horiz resolution (72 DPI)
  view.setInt32(42, 2835, true);           // Vert resolution (72 DPI)
  view.setUint32(46, 0, true);             // Color palette
  view.setUint32(50, 0, true);             // Important colors

  // ── Pixel Array (bottom-up, BGR layout) ──
  for (let y = 0; y < height; y++) {
    // In bottom-up BMP, row 0 is bottom row of the image
    const srcY = height - 1 - y;
    const destRowOffset = 54 + y * rowSize;

    for (let x = 0; x < width; x++) {
      const srcOffset = (srcY * width + x) * 4;
      const destOffset = destRowOffset + x * 3;

      bytes[destOffset + 0] = rgba[srcOffset + 2]; // B
      bytes[destOffset + 1] = rgba[srcOffset + 1]; // G
      bytes[destOffset + 2] = rgba[srcOffset + 0]; // R
    }
  }

  return bytes;
}

/**
 * Converts a BMP byte buffer to a browser-compatible base64 data URL.
 */
export function encodeBmpToDataUrl(bmpBytes: Uint8Array): string {
  const base64 = Buffer.from(bmpBytes).toString('base64');
  return `data:image/bmp;base64,${base64}`;
}
