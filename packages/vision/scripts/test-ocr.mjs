// ─── packages/vision/scripts/test-ocr.mjs ───
import { readFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import ort from 'onnxruntime-node';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURE_PATH = resolve(__dirname, '..', 'fixtures', 'ocr-pii-fixture.bmp');
const DET_MODEL_PATH = resolve(__dirname, '..', 'models', 'ch_PP-OCRv3_det_infer.onnx');
const REC_MODEL_PATH = resolve(__dirname, '..', 'models', 'en_PP-OCRv3_rec_infer.onnx');

// 95-character PaddleOCR English vocabulary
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
  const recSession = await ort.InferenceSession.create(REC_MODEL_PATH);

  const testLines = [
    { name: 'Header', box: [25, 38, 520, 72] },
    { name: 'Subtitle', box: [25, 75, 480, 108] },
    { name: 'Email', box: [25, 140, 480, 172] },
    { name: 'Phone', box: [25, 200, 320, 232] },
    { name: 'Aadhaar', box: [25, 260, 320, 292] },
    { name: 'PAN', box: [25, 320, 240, 352] },
    { name: 'Footer', box: [25, 400, 580, 432] },
  ];

  for (const item of testLines) {
    const [x0, y0, x1, y1] = item.box;
    const boxW = x1 - x0;
    const boxH = y1 - y0;
    const targetH = 48;
    // Calculate dynamic width, rounded up to multiple of 32
    let targetW = Math.max(64, Math.round(targetH * (boxW / boxH)));
    targetW = Math.ceil(targetW / 32) * 32;

    const recInput = new Float32Array(3 * targetH * targetW);
    const scaleX = boxW / targetW;
    const scaleY = boxH / targetH;

    for (let ty = 0; ty < targetH; ty++) {
      for (let tx = 0; tx < targetW; tx++) {
        const cropX = Math.min(x1 - 1, x0 + Math.floor(tx * scaleX));
        const cropY = Math.min(y1 - 1, y0 + Math.floor(ty * scaleY));
        const idx = (cropY * width + cropX) * 4;
        const normR = (rgba[idx + 0] / 255.0 - 0.5) / 0.5;
        const normG = (rgba[idx + 1] / 255.0 - 0.5) / 0.5;
        const normB = (rgba[idx + 2] / 255.0 - 0.5) / 0.5;
        const pixIdx = ty * targetW + tx;
        recInput[pixIdx] = normR;
        recInput[targetH * targetW + pixIdx] = normG;
        recInput[2 * targetH * targetW + pixIdx] = normB;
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
    const recognized = chars.join('');
    const conf = scoreCount > 0 ? (totalScore / scoreCount).toFixed(3) : '0.000';
    console.log(`[${item.name.padEnd(8)}] Conf: ${conf} | Text: "${recognized}"`);
  }
}

main().catch(console.error);
