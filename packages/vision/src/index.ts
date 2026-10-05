// ─── packages/vision/src/index.ts ───
// Public API for the vision package.

export type {
  VisionRuntime,
  RuntimeInfo,
  RuntimeProbeResult,
  LocalModel,
  TensorSpec,
  VisionSession,
  InferenceOutput,
  FaceDetection,
  FaceDetectionResult,
  BenchmarkResult,
  ModelLoadResult,
} from './types.js';

export { detectWebGPU, detectWASM, probeRuntimes, getExecutionProviders } from './runtime.js';
export {
  ULTRAFACE_RFB_320,
  CH_PP_OCRV3_DET,
  EN_PP_OCRV3_REC,
  MODEL_REGISTRY,
  getModelPath,
} from './model-registry.js';
export { loadModel, computeModelHash, resolveModelPath } from './model-loader.js';
export {
  LocalOCREngine,
  PADDLE_OCR_EN_DICT,
} from './ocr.js';
export type {
  OCRNormalizedBox,
  OCRPixelBox,
  OCRTextRegion,
  OCROptions,
  OCRInferenceResult,
} from './ocr-types.js';
export {
  detectFaces,
  detectAndRedactFaces,
  preprocessImage,
  postprocessDetections,
  resizeRGBA,
  type DetectAndRedactOptions,
  type DetectAndRedactResult,
} from './face-detector.js';
export {
  mapModelBoxesToImageCoordinates,
  mapOCRBoxesToImageCoordinates,
  type CoordinateMappingOptions,
  type MappedPixelRegion,
} from './coordinate-mapper.js';
export {
  createSyntheticFaceFixture,
  encodeRgbaToBmp,
  encodeBmpToDataUrl,
  type SyntheticFaceAnnotation,
  type SyntheticFixtureResult,
} from './image.js';
export { runBenchmark } from './benchmark.js';

