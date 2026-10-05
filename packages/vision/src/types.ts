// ─── packages/vision/src/types.ts ───
// Type definitions for the vision inference subsystem.
// These types define the contract between the vision package and the rest
// of the PrivacySight Agent. No runtime dependencies.

// ─── Runtime Types ───

/** Supported execution providers for ONNX Runtime Web. */
export type VisionRuntime = 'webgpu' | 'wasm';

/** Information about the selected runtime environment. */
export interface RuntimeInfo {
  runtime: VisionRuntime;
  available: boolean;
  reason?: string;
  userAgent?: string;
}

/** Result of probing all available runtimes. */
export interface RuntimeProbeResult {
  selected: VisionRuntime;
  webgpu: RuntimeInfo;
  wasm: RuntimeInfo;
  probeMs: number;
}

// ─── Model Types ───

/** Metadata for a locally packaged ONNX model. */
export interface LocalModel {
  /** Human-readable model name. */
  name: string;
  /** Model version identifier. */
  version: string;
  /** SHA-256 hash of the model file for integrity verification. */
  sha256: string;
  /** Size of the model file in bytes. */
  sizeBytes: number;
  /** Input tensor specification. */
  inputSchema: TensorSpec;
  /** Output tensor specifications (models may have multiple outputs). */
  outputSchema: TensorSpec[];
  /** Model license (e.g., "MIT"). */
  license: string;
  /** Source URL where model was originally obtained. */
  sourceUrl: string;
  /** Known limitations of this model. */
  limitations: string[];
}

/** Specification for a tensor (input or output). */
export interface TensorSpec {
  name: string;
  shape: number[];
  dtype: 'float32' | 'int32' | 'uint8' | 'int64';
}

// ─── Inference Types ───

/** A vision inference session bound to a loaded model and runtime. */
export interface VisionSession {
  model: LocalModel;
  runtime: VisionRuntime;
  /** Run inference on preprocessed input tensor data. */
  infer(input: Float32Array, inputShape: number[]): Promise<InferenceOutput>;
  /** Release model resources. */
  dispose(): Promise<void>;
}

/** Raw inference output from a model. */
export interface InferenceOutput {
  /** Named output tensors. */
  outputs: Map<string, { data: Float32Array | Int32Array; shape: number[] }>;
  /** Inference latency in milliseconds. */
  inferenceMs: number;
}

// ─── Face Detection Types ───

/** A detected face bounding box. */
export interface FaceDetection {
  /** Normalized bounding box [0,1] relative to original image. */
  x: number;
  y: number;
  width: number;
  height: number;
  /** Confidence score [0,1]. */
  confidence: number;
}

/** Result of face detection on an image. */
export interface FaceDetectionResult {
  detections: FaceDetection[];
  modelName: string;
  runtime: VisionRuntime;
  inputWidth: number;
  inputHeight: number;
  preprocessMs: number;
  inferenceMs: number;
  postprocessMs: number;
  totalMs: number;
}

// ─── Benchmark Types ───

/** Timing results from a benchmark run. */
export interface BenchmarkResult {
  modelName: string;
  modelHash: string;
  modelSizeBytes: number;
  runtime: VisionRuntime;
  inputDimensions: string;
  detectionCount: number;
  coldLoadMs: number;
  warmInferenceMs: number;
  success: boolean;
  error?: string;
}

// ─── Model Loading Types ───

/** Status of a model loading attempt. */
export interface ModelLoadResult {
  success: boolean;
  session?: VisionSession;
  loadMs: number;
  hashVerified: boolean;
  actualHash: string;
  expectedHash: string;
  modelSizeBytes: number;
  error?: string;
}
