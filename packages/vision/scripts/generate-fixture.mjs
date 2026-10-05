// ─── packages/vision/scripts/generate-fixture.mjs ───
// Generates a high-quality test fixture image for OCR smoke tests.
// Uses Chrome headless to render antialiased text onto a 640x480 canvas,
// then encodes it to a standard 24-bit BMP image.

import { writeFileSync, mkdirSync, unlinkSync, existsSync } from 'fs';
import { execSync } from 'child_process';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = resolve(__dirname, '..', 'fixtures');
const TARGET_BMP = resolve(FIXTURES_DIR, 'ocr-pii-fixture.bmp');
const TEMP_HTML = resolve(__dirname, 'temp-render.html');

const html = `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"></head>
<body style="margin:0; background:#fff;">
<canvas id="c" width="640" height="480"></canvas>
<script>
  const c = document.getElementById('c');
  const ctx = c.getContext('2d');
  
  // Clean white background
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, 640, 480);

  // Border & Header bar
  ctx.strokeStyle = '#D1D5DB';
  ctx.lineWidth = 2;
  ctx.strokeRect(10, 10, 620, 460);

  // Non-sensitive header
  ctx.fillStyle = '#111827';
  ctx.font = 'bold 22px Arial, Helvetica, sans-serif';
  ctx.fillText('Public Welcome Portal - Status: Active', 30, 60);

  // Non-sensitive subtitle
  ctx.fillStyle = '#4B5563';
  ctx.font = '16px Arial, Helvetica, sans-serif';
  ctx.fillText('Citizen Self-Service Identity Verification Form', 30, 95);

  // Sensitive PII lines with clear labels
  ctx.fillStyle = '#111827';
  ctx.font = 'bold 18px Arial, Helvetica, sans-serif';
  
  // 1. Email
  ctx.fillText('Email: contact.user@privacy-guard.org', 30, 160);

  // 2. Phone Number
  ctx.fillText('Phone: +91 98765 43210', 30, 220);

  // 3. Aadhaar Number
  ctx.fillText('Aadhaar: 2345 6789 0123', 30, 280);

  // 4. PAN Number
  ctx.fillText('PAN: ABCDE1234F', 30, 340);

  // Non-sensitive footer
  ctx.fillStyle = '#6B7280';
  ctx.font = '15px Arial, Helvetica, sans-serif';
  ctx.fillText('Department of Citizen Safety - Reference ID: REF-99281', 30, 420);

  // Encode canvas pixels to 24-bit uncompressed BMP
  const imgData = ctx.getImageData(0, 0, 640, 480);
  const rgba = imgData.data;
  const width = 640;
  const height = 480;
  const rowSize = Math.floor((24 * width + 31) / 32) * 4;
  const pixelArraySize = rowSize * height;
  const fileSize = 54 + pixelArraySize;
  const buffer = new Uint8Array(fileSize);
  const view = new DataView(buffer.buffer);

  buffer[0] = 0x42; buffer[1] = 0x4d; // 'BM'
  view.setUint32(2, fileSize, true);
  view.setUint32(10, 54, true);
  view.setUint32(14, 40, true);
  view.setInt32(18, width, true);
  view.setInt32(22, height, true);
  view.setUint16(26, 1, true);
  view.setUint16(28, 24, true);
  view.setUint32(30, 0, true);
  view.setUint32(34, pixelArraySize, true);
  view.setInt32(38, 2835, true);
  view.setInt32(42, 2835, true);

  for (let y = 0; y < height; y++) {
    const srcY = height - 1 - y;
    const destRowOffset = 54 + y * rowSize;
    for (let x = 0; x < width; x++) {
      const srcOffset = (srcY * width + x) * 4;
      const destOffset = destRowOffset + x * 3;
      buffer[destOffset + 0] = rgba[srcOffset + 2]; // B
      buffer[destOffset + 1] = rgba[srcOffset + 1]; // G
      buffer[destOffset + 2] = rgba[srcOffset + 0]; // R
    }
  }

  let binary = '';
  for (let i = 0; i < buffer.length; i++) {
    binary += String.fromCharCode(buffer[i]);
  }
  const b64 = btoa(binary);
  document.body.innerHTML = '<pre id="bmp_data">' + b64 + '</pre>';
</script>
</body>
</html>`;

async function main() {
  if (!existsSync(FIXTURES_DIR)) {
    mkdirSync(FIXTURES_DIR, { recursive: true });
  }

  writeFileSync(TEMP_HTML, html);

  const chromePath = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  const fileUrl = 'file:///' + TEMP_HTML.replace(/\\/g, '/');

  console.log('Rendering fixture via Chrome headless...');
  const output = execSync(`"${chromePath}" --headless --disable-gpu --dump-dom "${fileUrl}"`, {
    maxBuffer: 20 * 1024 * 1024,
  }).toString();

  const match = output.match(/<pre id="bmp_data">([A-Za-z0-9+/=]+)<\/pre>/);
  if (!match) {
    throw new Error('Failed to find rendered BMP data in Chrome output');
  }

  const bmpBuffer = Buffer.from(match[1], 'base64');
  writeFileSync(TARGET_BMP, bmpBuffer);
  console.log(`✅ Successfully generated BMP fixture: ${TARGET_BMP} (${bmpBuffer.length} bytes)`);

  try {
    unlinkSync(TEMP_HTML);
  } catch {}
}

main().catch((err) => {
  console.error('Fixture generation failed:', err);
  process.exit(1);
});
