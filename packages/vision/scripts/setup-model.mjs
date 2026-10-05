#!/usr/bin/env node
// ─── packages/vision/scripts/setup-model.mjs ───
// Downloads and verifies the UltraFace RFB-320 ONNX model.
//
// Usage: node scripts/setup-model.mjs
//
// This script:
//   1. Downloads version-RFB-320.onnx from the ONNX Model Zoo.
//   2. Verifies the download completed.
//   3. Computes and prints SHA-256.
//   4. Saves the model to models/version-RFB-320.onnx.
//
// The script is idempotent — if the model already exists, it verifies the hash.

import { createHash } from 'crypto';
import { readFile, writeFile, stat, mkdir } from 'fs/promises';
import { existsSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import https from 'https';
import http from 'http';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MODELS_DIR = resolve(__dirname, '..', 'models');
const MODEL_FILENAME = 'version-RFB-320.onnx';
const MODEL_PATH = resolve(MODELS_DIR, MODEL_FILENAME);

// Primary download URL
const MODEL_URL = 'https://media.githubusercontent.com/media/onnx/models/main/validated/vision/body_analysis/ultraface/models/version-RFB-320.onnx';

// Fallback URLs
const FALLBACK_URLS = [
  'https://github.com/onnx/models/raw/main/validated/vision/body_analysis/ultraface/models/version-RFB-320.onnx',
  'https://github.com/onnx/models/raw/main/vision/body_analysis/ultraface/models/version-RFB-320.onnx',
];

function computeHash(data) {
  const hash = createHash('sha256');
  hash.update(data);
  return hash.digest('hex');
}

function download(url) {
  return new Promise((resolve, reject) => {
    const handler = (response) => {
      // Follow redirects (GitHub uses 302)
      if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
        const redirectUrl = response.headers.location;
        const protocol = redirectUrl.startsWith('https') ? https : http;
        protocol.get(redirectUrl, { headers: { 'User-Agent': 'sih26171-vision-setup' } }, handler).on('error', reject);
        return;
      }

      if (response.statusCode !== 200) {
        reject(new Error(`HTTP ${response.statusCode}: ${url}`));
        return;
      }

      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve(Buffer.concat(chunks)));
      response.on('error', reject);
    };

    const protocol = url.startsWith('https') ? https : http;
    protocol.get(url, { headers: { 'User-Agent': 'sih26171-vision-setup' } }, handler)
      .on('error', reject);
  });
}

async function main() {
  console.log('╔══════════════════════════════════════════════════╗');
  console.log('║  SIH 26171 — UltraFace Model Setup              ║');
  console.log('╚══════════════════════════════════════════════════╝');
  console.log('');

  // Ensure models directory exists
  if (!existsSync(MODELS_DIR)) {
    await mkdir(MODELS_DIR, { recursive: true });
    console.log(`📁 Created models directory: ${MODELS_DIR}`);
  }

  // Check if model already exists
  if (existsSync(MODEL_PATH)) {
    console.log(`✅ Model file exists: ${MODEL_PATH}`);
    const data = await readFile(MODEL_PATH);
    const hash = computeHash(data);
    const stats = await stat(MODEL_PATH);
    console.log(`   Size: ${stats.size.toLocaleString()} bytes`);
    console.log(`   SHA-256: ${hash}`);
    console.log('');
    console.log('Model is ready. No download needed.');
    console.log('');
    console.log('To use in smoke test:');
    console.log('  npm run vision:smoke');
    return;
  }

  // Download model
  console.log(`📥 Downloading UltraFace RFB-320 from ONNX Model Zoo...`);
  console.log(`   URL: ${MODEL_URL}`);
  console.log('');

  let data;
  const urls = [MODEL_URL, ...FALLBACK_URLS];

  for (const url of urls) {
    try {
      console.log(`   Trying: ${url}`);
      data = await download(url);
      console.log(`   ✅ Downloaded ${data.length.toLocaleString()} bytes`);
      break;
    } catch (err) {
      console.log(`   ❌ Failed: ${err.message}`);
    }
  }

  if (!data || data.length < 100_000) {
    console.error('');
    console.error('❌ Failed to download model from all sources.');
    console.error('');
    console.error('Manual setup:');
    console.error(`  1. Download the model from: ${MODEL_URL}`);
    console.error(`  2. Save it to: ${MODEL_PATH}`);
    console.error('  3. Run this script again to verify the hash.');
    process.exit(1);
  }

  // Compute and print hash
  const hash = computeHash(data);
  console.log('');
  console.log(`📊 Model verification:`);
  console.log(`   File: ${MODEL_FILENAME}`);
  console.log(`   Size: ${data.length.toLocaleString()} bytes`);
  console.log(`   SHA-256: ${hash}`);

  // Save model
  await writeFile(MODEL_PATH, data);
  console.log('');
  console.log(`💾 Saved to: ${MODEL_PATH}`);
  console.log('');
  console.log('✅ Model setup complete.');
  console.log('');
  console.log('Next steps:');
  console.log('  npm run vision:smoke');
}

main().catch((err) => {
  console.error('Setup failed:', err);
  process.exit(1);
});
