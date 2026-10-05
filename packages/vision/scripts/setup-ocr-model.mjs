#!/usr/bin/env node
// ─── packages/vision/scripts/setup-ocr-model.mjs ───
// Downloads and verifies the PP-OCRv3 detection and recognition ONNX models.
//
// Usage: node scripts/setup-ocr-model.mjs
//
// Models:
//   1. ch_PP-OCRv3_det_infer.onnx (~2.43 MB) - DBNet text detection
//   2. en_PP-OCRv3_rec_infer.onnx (~8.96 MB) - CRNN English text recognition
//
// Both models are Apache-2.0 licensed from PaddleOCR/RapidOCR.
// The script is idempotent — if files exist with matching SHA-256, it skips download.

import { createHash } from 'crypto';
import { readFile, writeFile, stat, mkdir } from 'fs/promises';
import { existsSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import https from 'https';
import http from 'http';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MODELS_DIR = resolve(__dirname, '..', 'models');

const OCR_MODELS = [
  {
    filename: 'ch_PP-OCRv3_det_infer.onnx',
    expectedHash: '3439588c030faea393a54515f51e983d8e155b19a2e8aba7891934c1cf0de526',
    url: 'https://huggingface.co/SWHL/RapidOCR/resolve/main/PP-OCRv3/ch_PP-OCRv3_det_infer.onnx',
    description: 'PP-OCRv3 DBNet Text Detector',
    license: 'Apache-2.0',
  },
  {
    filename: 'en_PP-OCRv3_rec_infer.onnx',
    expectedHash: 'ef7abd8bd3629ae57ea2c28b425c1bd258a871b93fd2fe7c433946ade9b5d9ea',
    url: 'https://huggingface.co/SWHL/RapidOCR/resolve/main/PP-OCRv3/en_PP-OCRv3_rec_infer.onnx',
    description: 'PP-OCRv3 CRNN English Text Recognizer',
    license: 'Apache-2.0',
  },
];

function computeHash(data) {
  const hash = createHash('sha256');
  hash.update(data);
  return hash.digest('hex');
}

function download(url) {
  return new Promise((resolvePromise, reject) => {
    const handler = (response) => {
      if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
        const redirectUrl = response.headers.location;
        const protocol = redirectUrl.startsWith('https') ? https : http;
        protocol.get(redirectUrl, { headers: { 'User-Agent': 'sih26171-ocr-setup' } }, handler).on('error', reject);
        return;
      }

      if (response.statusCode !== 200) {
        reject(new Error(`HTTP ${response.statusCode}: ${url}`));
        return;
      }

      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolvePromise(Buffer.concat(chunks)));
      response.on('error', reject);
    };

    const protocol = url.startsWith('https') ? https : http;
    protocol.get(url, { headers: { 'User-Agent': 'sih26171-ocr-setup' } }, handler)
      .on('error', reject);
  });
}

async function main() {
  console.log('╔══════════════════════════════════════════════════╗');
  console.log('║  SIH 26171 — Local OCR Model Setup (PP-OCRv3)   ║');
  console.log('╚══════════════════════════════════════════════════╝');
  console.log('');

  if (!existsSync(MODELS_DIR)) {
    await mkdir(MODELS_DIR, { recursive: true });
    console.log(`📁 Created models directory: ${MODELS_DIR}`);
  }

  for (const m of OCR_MODELS) {
    const targetPath = resolve(MODELS_DIR, m.filename);
    console.log(`\n📦 Checking ${m.description} (${m.filename})...`);

    if (existsSync(targetPath)) {
      const data = await readFile(targetPath);
      const hash = computeHash(data);
      const stats = await stat(targetPath);

      if (hash === m.expectedHash) {
        console.log(`   ✅ Existing model verified:`);
        console.log(`      Size: ${stats.size.toLocaleString()} bytes`);
        console.log(`      SHA-256: ${hash}`);
        console.log(`      License: ${m.license}`);
        continue;
      } else {
        console.log(`   ⚠️ Hash mismatch for existing file. Re-downloading...`);
      }
    }

    console.log(`   📥 Downloading from: ${m.url}`);
    const data = await download(m.url);
    const hash = computeHash(data);

    if (hash !== m.expectedHash) {
      throw new Error(`SHA-256 mismatch for ${m.filename}! Expected ${m.expectedHash}, got ${hash}`);
    }

    await writeFile(targetPath, data);
    console.log(`   ✅ Downloaded and verified: ${data.length.toLocaleString()} bytes`);
    console.log(`      SHA-256: ${hash}`);
    console.log(`      Saved to: ${targetPath}`);
  }

  console.log('\n✨ All OCR models verified and ready for local offline inference.');
}

main().catch((err) => {
  console.error('\n❌ OCR model setup failed:', err.message);
  process.exit(1);
});
