// ─── packages/vision/src/runtime.ts ───
// Runtime detection and selection for ONNX Runtime Web.
// Probes WebGPU availability and falls back to WASM.
// No model loading happens here — this is pure capability detection.

import type { VisionRuntime, RuntimeInfo, RuntimeProbeResult } from './types.js';

/**
 * Detects whether WebGPU is available in the current environment.
 *
 * WebGPU availability requires:
 *   1. `navigator.gpu` exists (API is exposed).
 *   2. `navigator.gpu.requestAdapter()` returns a valid adapter.
 *
 * In Node.js or service workers without GPU, this returns false.
 */
export async function detectWebGPU(): Promise<RuntimeInfo> {
  const info: RuntimeInfo = {
    runtime: 'webgpu',
    available: false,
    userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : 'node',
  };

  try {
    // Check if navigator.gpu exists
    const nav = typeof navigator !== 'undefined' ? (navigator as unknown as {
      gpu?: {
        requestAdapter: () => Promise<{ info?: { vendor?: string } } | null>;
      };
    }) : undefined;

    if (!nav?.gpu) {
      info.reason = 'navigator.gpu is not available in this environment';
      return info;
    }

    // Attempt to request an adapter
    const adapter = await nav.gpu.requestAdapter();
    if (!adapter) {
      info.reason = 'WebGPU adapter request returned null — no compatible GPU found';
      return info;
    }

    info.available = true;
    info.reason = `WebGPU adapter available: ${adapter.info?.vendor || 'unknown vendor'}`;
    return info;
  } catch (err) {
    info.reason = `WebGPU probe failed: ${err instanceof Error ? err.message : String(err)}`;
    return info;
  }
}

/**
 * Detects whether WASM execution is available.
 * WASM is the universal fallback — it works in all modern browsers and Node.js.
 */
export function detectWASM(): RuntimeInfo {
  const info: RuntimeInfo = {
    runtime: 'wasm',
    available: false,
    userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : 'node',
  };

  try {
    if (typeof WebAssembly === 'undefined') {
      info.reason = 'WebAssembly is not available in this environment';
      return info;
    }

    // Check for required features
    const hasInstantiate = typeof WebAssembly.instantiate === 'function';
    const hasCompile = typeof WebAssembly.compile === 'function';

    if (!hasInstantiate || !hasCompile) {
      info.reason = 'WebAssembly.instantiate or WebAssembly.compile not available';
      return info;
    }

    info.available = true;
    info.reason = 'WebAssembly runtime available';
    return info;
  } catch (err) {
    info.reason = `WASM probe failed: ${err instanceof Error ? err.message : String(err)}`;
    return info;
  }
}

/**
 * Probes all available runtimes and selects the best one.
 * Priority: WebGPU > WASM.
 *
 * Returns structured probe result with timing.
 */
export async function probeRuntimes(): Promise<RuntimeProbeResult> {
  const start = performance.now();

  const webgpuInfo = await detectWebGPU();
  const wasmInfo = detectWASM();

  let selected: VisionRuntime;
  if (webgpuInfo.available) {
    selected = 'webgpu';
  } else if (wasmInfo.available) {
    selected = 'wasm';
  } else {
    // This should not happen in any modern environment,
    // but we default to wasm and let the session creation fail gracefully.
    selected = 'wasm';
  }

  const probeMs = performance.now() - start;

  return {
    selected,
    webgpu: webgpuInfo,
    wasm: wasmInfo,
    probeMs,
  };
}

/**
 * Returns the ONNX Runtime execution provider names for a given VisionRuntime.
 * These are passed to `InferenceSession.create()`.
 */
export function getExecutionProviders(runtime: VisionRuntime): string[] {
  switch (runtime) {
    case 'webgpu':
      return ['webgpu', 'wasm']; // WebGPU with WASM fallback for unsupported ops
    case 'wasm':
      return ['wasm'];
  }
}
