// ─── packages/vision/scripts/test-e2e-ocr.mjs ───
import { readFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import ort from 'onnxruntime-node';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURE_PATH = resolve(__dirname, '..', 'fixtures', 'ocr-pii-fixture.bmp');
const DET_MODEL_PATH = resolve(__dirname, '..', 'models', 'ch_PP-OCRv3_det_infer.onnx');
const REC_MODEL_PATH = resolve(__dirname, '..', 'models', 'en_PP-OCRv3_rec_infer.onnx');

const EN_DICT = "0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_`abcdefghijklmnopqrstuvwxyz{|}~!\"#$%&'()*+,-./ ";

function decodeBmp(buffer) {
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const width = view.getInt32(18, true);
  const height = view.getInt32(22, true);
  const rowSize = Math.floor((24 * width + 31) / 32) * 4;
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const srcY = height - 1 - y;
    const rowOffset = 54 + y * rowSize;
    for (let x = 0; x < width; x++) {
      const srcOffset = rowOffset + x * 3;
      const destOffset = (srcY * width + x) * 4;
      rgba[destOffset + 0] = buffer[srcOffset + 2];
      rgba[destOffset + 1] = buffer[srcOffset + 1];
      rgba[destOffset + 2] = buffer[srcOffset + 0];
      rgba[destOffset + 3] = 255;
    }
  }
  return { rgba, width, height };
}

async function main() {
  const bmpBuf = readFileSync(FIXTURE_PATH);
  const { rgba, width, height } = decodeBmp(bmpBuf);
  const detSession = await ort.InferenceSession.create(DET_MODEL_PATH);
  const recSession = await ort.InferenceSession.create(REC_MODEL_PATH);

  const detInput = new Float32Array(3 * height * width);
  const planeSize = width * height;
  for (let i = 0; i < planeSize; i++) {
    detInput[i] = (rgba[i * 4 + 0] / 255.0 - 0.485) / 0.229;
    detInput[planeSize + i] = (rgba[i * 4 + 1] / 255.0 - 0.456) / 0.224;
    detInput[planeSize * 2 + i] = (rgba[i * 4 + 2] / 255.0 - 0.406) / 0.225;
  }

  const detTensor = new ort.Tensor('float32', detInput, [1, 3, height, width]);
  const detResults = await detSession.run({ x: detTensor });
  const probMap = detResults['sigmoid_0.tmp_0'].data;

  // Extract components
  const visited = new Uint8Array(width * height);
  const boxes = [];
  const thresh = 0.3;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      if (visited[idx] || probMap[idx] < thresh) continue;

      let minX = x, maxX = x, minY = y, maxY = y;
      let totalP = 0, count = 0;
      const queue = [idx];
      visited[idx] = 1;

      let head = 0;
      while (head < queue.length) {
        const cur = queue[head++];
        const cx = cur % width;
        const cy = Math.floor(cur / width);
        totalP += probMap[cur];
        count++;

        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;

        const neighbors = [
          cx > 0 ? cur - 1 : -1,
          cx < width - 1 ? cur + 1 : -1,
          cy > 0 ? cur - width : -1,
          cy < height - 1 ? cur + width : -1,
        ];
        for (const n of neighbors) {
          if (n >= 0 && !visited[n] && probMap[n] >= thresh) {
            visited[n] = 1;
            queue.push(n);
          }
        }
      }

      const avgP = totalP / count;
      const bw = maxX - minX + 1;
      const bh = maxY - minY + 1;
      if (avgP >= 0.5 && bw >= 8 && bh >= 6) {
        // Expand box vertically and horizontally for clean character capture
        // DBNet probability maps contract text boxes by design, so expansion is required
        const padX = Math.max(6, Math.round(bh * 0.4));
        const padY = Math.max(6, Math.round(bh * 0.4));
        const bx0 = Math.max(0, minX - padX);
        const by0 = Math.max(0, minY - padY);
        const bx1 = Math.min(width, maxX + padX + 1);
        const by1 = Math.min(height, maxY + padY + 1);
        boxes.push({
          x: bx0,
          y: by0,
          width: bx1 - bx0,
          height: by1 - by0,
          confidence: avgP,
        });
      }
    }
  }

  boxes.sort((a, b) => a.y - b.y);

  console.log('--- END-TO-END OCR INFERENCE RESULTS ---');
  for (let i = 0; i < boxes.length; i++) {
    const b = boxes[i];
    const targetH = 48;
    let targetW = Math.max(64, Math.round(targetH * (b.width / b.height)));
    targetW = Math.ceil(targetW / 32) * 32;

    const recInput = new Float32Array(3 * targetH * targetW);
    const scaleX = b.width / targetW;
    const scaleY = b.height / targetH;

    for (let ty = 0; ty < targetH; ty++) {
      for (let tx = 0; tx < targetW; tx++) {
        const cropX = Math.min(b.x + b.width - 1, b.x + Math.floor(tx * scaleX));
        const cropY = Math.min(b.y + b.height - 1, b.y + Math.floor(ty * scaleY));
        const idx = (cropY * width + cropX) * 4;
        recInput[ty * targetW + tx] = (rgba[idx + 0] / 255.0 - 0.5) / 0.5;
        recInput[targetH * targetW + ty * targetW + tx] = (rgba[idx + 1] / 255.0 - 0.5) / 0.5;
        recInput[2 * targetH * targetW + ty * targetW + tx] = (rgba[idx + 2] / 255.0 - 0.5) / 0.5;
      }
    }

    const recTensor = new ort.Tensor('float32', recInput, [1, 3, targetH, targetW]);
    const recRes = await recSession.run({ x: recTensor });
    const outputData = recRes['softmax_2.tmp_0'].data;
    const [_, L, numClasses] = recRes['softmax_2.tmp_0'].dims;

    let chars = [];
    let prevIdx = -1;
    let totalScore = 0;
    let scoreCount = 0;

    for (let t = 0; t < L; t++) {
      let maxVal = -Infinity;
      let maxIdx = -1;
      const offset = t * numClasses;
      for (let c = 0; c < numClasses; c++) {
        if (outputData[offset + c] > maxVal) {
          maxVal = outputData[offset + c];
          maxIdx = c;
        }
      }
      if (maxIdx !== prevIdx && maxIdx > 0 && maxIdx <= EN_DICT.length) {
        chars.push(EN_DICT[maxIdx - 1]);
        totalScore += maxVal;
        scoreCount++;
      }
      prevIdx = maxIdx;
    }
    const text = chars.join('');
    const conf = scoreCount > 0 ? (totalScore / scoreCount).toFixed(3) : '0.000';
    console.log(`[${i + 1}] Box (${b.x},${b.y} ${b.width}x${b.height}) conf: ${conf} -> "${text}"`);
  }
}

main().catch(console.error);
