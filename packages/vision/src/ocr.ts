// ─── packages/vision/src/ocr.ts ───
// Production on-device OCR inference engine using PP-OCRv3 via ONNX Runtime Web.
//
// Pipeline:
// 1. Input: RGBA image buffer [width x height]
// 2. Text Detection (DBNet / ch_PP-OCRv3_det_infer):
//    - Normalizes image with ImageNet mean/std
//    - Infers text probability segmentation map
//    - Connected-component analysis extracts high-confidence text bounding boxes
// 3. Text Recognition (CRNN / en_PP-OCRv3_rec_infer):
//    - Crops each text box, resizes to height 48 with aspect-ratio-scaled width
//    - Runs CTC sequence recognition
//    - Greedy CTC decodes characters from the 95-char ASCII vocabulary
// 4. Output: Structured OCRTextRegion list with normalized & pixel coordinates

import { CH_PP_OCRV3_DET, EN_PP_OCRV3_REC } from './model-registry.js';
import { loadModel } from './model-loader.js';
import type { VisionRuntime, VisionSession, LocalModel } from './types.js';
import type {
  OCRTextRegion,
  OCROptions,
  OCRInferenceResult,
  OCRPixelBox,
  OCRNormalizedBox,
} from './ocr-types.js';

// 95-character PaddleOCR English vocabulary (standard ASCII 32..126)
// Index 0 is CTC blank token; indices 1..95 map to characters below; index 96 is space.
export const PADDLE_OCR_EN_DICT =
  "0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_`abcdefghijklmnopqrstuvwxyz{|}~!\"#$%&'()*+,-./ ";

export class LocalOCREngine {
  private detSession: VisionSession | null = null;
  private recSession: VisionSession | null = null;
  private readonly runtime: VisionRuntime;
  private readonly detModel: LocalModel;
  private readonly recModel: LocalModel;
  private cache = new Map<string, { result: OCRInferenceResult; timestamp: number }>();

  constructor(options: {
    runtime?: VisionRuntime;
    detModel?: LocalModel;
    recModel?: LocalModel;
  } = {}) {
    this.runtime = options.runtime ?? 'wasm';
    this.detModel = options.detModel ?? CH_PP_OCRV3_DET;
    this.recModel = options.recModel ?? EN_PP_OCRV3_REC;
  }

  /**
   * Initializes the detection and recognition ONNX sessions from local files.
   */
  async initialize(customDetPath?: string, customRecPath?: string): Promise<void> {
    const detLoad = await loadModel(this.detModel, this.runtime, customDetPath);
    if (!detLoad.success || !detLoad.session) {
      throw new Error(`Failed to load OCR detection model: ${detLoad.error}`);
    }
    this.detSession = detLoad.session;

    const recLoad = await loadModel(this.recModel, this.runtime, customRecPath);
    if (!recLoad.success || !recLoad.session) {
      await this.detSession.dispose();
      this.detSession = null;
      throw new Error(`Failed to load OCR recognition model: ${recLoad.error}`);
    }
    this.recSession = recLoad.session;
  }

  /**
   * Runs end-to-end OCR on an RGBA pixel buffer.
   */
  async recognize(
    rgba: Uint8Array,
    width: number,
    height: number,
    options: OCROptions = {},
  ): Promise<OCRInferenceResult> {
    if (!this.detSession || !this.recSession) {
      throw new Error('OCREngine is not initialized. Call initialize() first.');
    }

    const tStart = performance.now();

    // Fast Cache Hit check: returns instantly (<1ms) if screen & DOM epoch are unchanged
    if (options.cacheKey && this.cache.has(options.cacheKey)) {
      const cached = this.cache.get(options.cacheKey)!.result;
      return {
        ...cached,
        totalMs: Number((performance.now() - tStart).toFixed(2)),
        fromCache: true,
      };
    }

    const detThreshold = options.detThreshold ?? 0.3;
    const boxThreshold = options.boxThreshold ?? 0.5;
    const minBoxWidth = options.minBoxWidth ?? 8;
    const minBoxHeight = options.minBoxHeight ?? 6;
    const boxPaddingRatio = options.boxPaddingRatio ?? 0.4;

    // 1. Detection Preprocessing: [1, 3, height, width]
    const tPre0 = performance.now();
    const detInput = new Float32Array(3 * height * width);
    const planeSize = width * height;

    for (let i = 0; i < planeSize; i++) {
      const offset = i * 4;
      detInput[i] = (rgba[offset + 0] / 255.0 - 0.485) / 0.229;
      detInput[planeSize + i] = (rgba[offset + 1] / 255.0 - 0.456) / 0.224;
      detInput[planeSize * 2 + i] = (rgba[offset + 2] / 255.0 - 0.406) / 0.225;
    }
    const preprocessMs = performance.now() - tPre0;

    // 2. Detection Inference (DBNet)
    const tDet0 = performance.now();
    const detOutput = await this.detSession.infer(detInput, [1, 3, height, width]);
    const detInferenceMs = performance.now() - tDet0;

    const probMapData = detOutput.outputs.get('sigmoid_0.tmp_0');
    if (!probMapData) {
      throw new Error('Detection model did not return sigmoid_0.tmp_0 output');
    }
    const probMap = probMapData.data as Float32Array;

    // 3. Postprocess Probability Map -> Bounding Boxes
    const tPost0 = performance.now();
    const rawBoxes = this.extractConnectedBoxes(
      probMap,
      width,
      height,
      detThreshold,
      boxThreshold,
      minBoxWidth,
      minBoxHeight,
      boxPaddingRatio,
    );
    let postprocessMs = performance.now() - tPost0;

    // Selective Region-of-Interest Filtering:
    // If task-relevant ROI boxes are provided (e.g. form fields or visible viewport),
    // only run expensive sequential CRNN recognition on intersecting boxes!
    const boxesToRecognize = options.roiBoxes && options.roiBoxes.length > 0
      ? rawBoxes.filter(box => options.roiBoxes!.some(roi => this.boxesIntersect(box, roi)))
      : rawBoxes;

    // 4. Batch/Parallel Crop Preprocessing across candidate boxes
    const tRec0 = performance.now();
    const regions: OCRTextRegion[] = [];

    const preparedCrops = boxesToRecognize.map(box => {
      const targetH = 48;
      let targetW = Math.max(64, Math.round(targetH * (box.width / box.height)));
      targetW = Math.ceil(targetW / 32) * 32;

      const recInput = new Float32Array(3 * targetH * targetW);
      const scaleX = box.width / targetW;
      const scaleY = box.height / targetH;

      for (let ty = 0; ty < targetH; ty++) {
        for (let tx = 0; tx < targetW; tx++) {
          const cropX = Math.min(box.x + box.width - 1, box.x + Math.floor(tx * scaleX));
          const cropY = Math.min(box.y + box.height - 1, box.y + Math.floor(ty * scaleY));
          const idx = (cropY * width + cropX) * 4;

          const pixIdx = ty * targetW + tx;
          recInput[pixIdx] = (rgba[idx + 0] / 255.0 - 0.5) / 0.5;
          recInput[targetH * targetW + pixIdx] = (rgba[idx + 1] / 255.0 - 0.5) / 0.5;
          recInput[2 * targetH * targetW + pixIdx] = (rgba[idx + 2] / 255.0 - 0.5) / 0.5;
        }
      }
      return { box, targetH, targetW, recInput };
    });

    for (const { box, targetH, targetW, recInput } of preparedCrops) {
      const recOutput = await this.recSession.infer(recInput, [1, 3, targetH, targetW]);
      const recData = recOutput.outputs.get('softmax_2.tmp_0');
      if (!recData) continue;

      const shape = recData.shape || (recData as any).dims || [1, 10, 97];
      const { text, confidence: recConfidence } = this.ctcDecode(
        recData.data as Float32Array,
        shape[1],
        shape[2],
      );

      if (text.trim().length > 0) {
        const pixelBox: OCRPixelBox = {
          x: box.x,
          y: box.y,
          width: box.width,
          height: box.height,
        };

        const normalizedBox: OCRNormalizedBox = {
          x: Number((box.x / width).toFixed(4)),
          y: Number((box.y / height).toFixed(4)),
          width: Number((box.width / width).toFixed(4)),
          height: Number((box.height / height).toFixed(4)),
        };

        const overallConfidence = Number(((box.confidence + recConfidence) / 2).toFixed(3));

        regions.push({
          text,
          confidence: overallConfidence,
          box: normalizedBox,
          pixelBox,
          detConfidence: Number(box.confidence.toFixed(3)),
          recConfidence: Number(recConfidence.toFixed(3)),
        });
      }
    }
    const recInferenceMs = performance.now() - tRec0;

    const totalMs = performance.now() - tStart;

    const result: OCRInferenceResult = {
      regions,
      detModel: this.detModel,
      recModel: this.recModel,
      runtime: this.runtime,
      imageWidth: width,
      imageHeight: height,
      preprocessMs: Number(preprocessMs.toFixed(1)),
      detInferenceMs: Number(detInferenceMs.toFixed(1)),
      recInferenceMs: Number(recInferenceMs.toFixed(1)),
      postprocessMs: Number(postprocessMs.toFixed(1)),
      totalMs: Number(totalMs.toFixed(1)),
      fromCache: false,
      totalBoxesDetected: rawBoxes.length,
      recognizedBoxesCount: boxesToRecognize.length,
    };

    if (options.cacheKey) {
      this.cache.set(options.cacheKey, { result, timestamp: Date.now() });
    }

    return result;
  }

  /**
   * Helper to check if two bounding boxes intersect in pixel space.
   */
  private boxesIntersect(a: { x: number; y: number; width: number; height: number }, b: OCRPixelBox): boolean {
    return !(
      a.x + a.width <= b.x ||
      b.x + b.width <= a.x ||
      a.y + a.height <= b.y ||
      b.y + b.height <= a.y
    );
  }

  /**
   * Clears the in-memory OCR observation cache.
   */
  clearCache(): void {
    this.cache.clear();
  }

  /**
   * Extracts bounding boxes from DBNet probability map via connected component flood-fill.
   */
  private extractConnectedBoxes(
    probMap: Float32Array,
    width: number,
    height: number,
    detThresh: number,
    boxThresh: number,
    minW: number,
    minH: number,
    padRatio: number,
  ): Array<{ x: number; y: number; width: number; height: number; confidence: number }> {
    const visited = new Uint8Array(width * height);
    const boxes: Array<{ x: number; y: number; width: number; height: number; confidence: number }> = [];

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = y * width + x;
        if (visited[idx] || probMap[idx] < detThresh) continue;

        let minX = x;
        let maxX = x;
        let minY = y;
        let maxY = y;
        let totalP = 0;
        let count = 0;
        const queue: number[] = [idx];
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

          // 4-connected neighbors
          const neighbors = [
            cx > 0 ? cur - 1 : -1,
            cx < width - 1 ? cur + 1 : -1,
            cy > 0 ? cur - width : -1,
            cy < height - 1 ? cur + width : -1,
          ];

          for (const n of neighbors) {
            if (n >= 0 && !visited[n] && probMap[n] >= detThresh) {
              visited[n] = 1;
              queue.push(n);
            }
          }
        }

        const avgP = totalP / count;
        const bw = maxX - minX + 1;
        const bh = maxY - minY + 1;

        if (avgP >= boxThresh && bw >= minW && bh >= minH) {
          // DBNet probability map boundaries are shrunken text cores.
          // Expand symmetrically to capture full character glyphs.
          const padX = Math.max(6, Math.round(bh * padRatio));
          const padY = Math.max(6, Math.round(bh * padRatio));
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

    // Sort boxes top-to-bottom, then left-to-right
    boxes.sort((a, b) => {
      const diffY = a.y - b.y;
      if (Math.abs(diffY) > 10) return diffY;
      return a.x - b.x;
    });

    return boxes;
  }

  /**
   * Greedy CTC decoding on the recognition probability output.
   */
  private ctcDecode(
    probs: Float32Array,
    timeSteps: number,
    vocabSize: number,
  ): { text: string; confidence: number } {
    const chars: string[] = [];
    let prevIdx = -1;
    let totalScore = 0;
    let scoreCount = 0;

    for (let t = 0; t < timeSteps; t++) {
      let maxVal = -Infinity;
      let maxIdx = -1;
      const offset = t * vocabSize;

      for (let c = 0; c < vocabSize; c++) {
        const val = probs[offset + c];
        if (val > maxVal) {
          maxVal = val;
          maxIdx = c;
        }
      }

      // Ignore blank (index 0) and identical consecutive characters (CTC collapse)
      if (maxIdx !== prevIdx && maxIdx > 0 && maxIdx <= PADDLE_OCR_EN_DICT.length) {
        chars.push(PADDLE_OCR_EN_DICT[maxIdx - 1]);
        totalScore += maxVal;
        scoreCount++;
      }
      prevIdx = maxIdx;
    }

    const text = chars.join('');
    const confidence = scoreCount > 0 ? totalScore / scoreCount : 0.0;
    return { text, confidence };
  }

  /**
   * Releases resources for both models.
   */
  async dispose(): Promise<void> {
    if (this.detSession) {
      await this.detSession.dispose();
      this.detSession = null;
    }
    if (this.recSession) {
      await this.recSession.dispose();
      this.recSession = null;
    }
  }
}
