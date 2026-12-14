import type { SolverConfig } from "@/lib/audio-detection/shared/config";
import type { SolverBackendName } from "@/lib/audio-detection/shared/types";
import { createTsSolver } from "./solver-ts";
import {
  SOLVER_STATUS_CODES,
  type NnlsSolver,
  type SolverParams,
  type SolveResult,
  type SubsetResult,
  type SubsetSolveOptions,
  type TemporalParams,
} from "./solver-types";

/**
 * Minimal SIMD module from the wasm-feature-detect probe (`v128.const` / `i32x4.splat`).
 * `WebAssembly.validate` accepts it only when the engine implements `simd128`.
 */
export const SIMD_PROBE = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7b, 0x03, 0x02, 0x01, 0x00,
  0x0a, 0x0a, 0x01, 0x08, 0x00, 0x41, 0x00, 0xfd, 0x0f, 0xfd, 0x62, 0x0b,
]);

const SUBSET_CAP = 16;

type WasmExports = {
  memory: WebAssembly.Memory;
  nnls_abi_version: () => number;
  nnls_create: (f: number, k: number) => number;
  nnls_dict_ptr: (state: number) => number;
  nnls_obs_ptr: (state: number) => number;
  nnls_h_ptr: (state: number) => number;
  nnls_subset_idx_ptr: (state: number) => number;
  nnls_subset_h_ptr: (state: number) => number;
  nnls_stats_ptr: (state: number) => number;
  nnls_column_position_ptr: (state: number) => number;
  nnls_mu_ptr: (state: number) => number;
  nnls_z_prev_ptr: (state: number) => number;
  nnls_set_temporal_count: (state: number, positions: number) => void;
  nnls_load_dictionary: (state: number) => void;
  nnls_set_noise_norm: (state: number, norm: number) => void;
  nnls_solve: (
    state: number,
    lambdaMode: number,
    lambdaAbs: number,
    alpha: number,
    maxSweeps: number,
    tol: number,
    budgetMs: number,
    silenceGate: number,
    warm: number,
  ) => number;
  nnls_solve_subset: (state: number, n: number, lambda: number) => number;
  nnls_solve_subset_ex: (state: number, n: number, lambda: number, maxSweeps: number, tol: number) => number;
  nnls_reconstruct: (state: number, out: number) => void;
  nnls_alloc_f32: (n: number) => number;
  nnls_reset: (state: number) => void;
  nnls_destroy: (state: number) => void;
};

type Views = {
  buffer: ArrayBuffer;
  dict: Float32Array;
  obs: Float32Array;
  h: Float64Array;
  subsetIdx: Int32Array;
  subsetH: Float64Array;
  stats: Float64Array;
  columnPosition: Int32Array;
  mu: Float64Array;
  zPrev: Float64Array;
  recon: Float32Array;
};

let simdCache: boolean | undefined;
const moduleCache = new Map<string, Promise<WebAssembly.Module>>();

/** True when this engine can validate a `v128` module. The result is cached. */
export function simdSupported(): boolean {
  if (simdCache !== undefined) return simdCache;
  try {
    simdCache = WebAssembly.validate(SIMD_PROBE);
  } catch {
    simdCache = false;
  }
  return simdCache;
}

/** Absolute URL of one committed artifact under `wasmBaseUrl`. */
export function wasmModuleUrl(wasmBaseUrl: string, kind: "simd" | "scalar"): string {
  const file = kind === "simd" ? "nnls-simd.wasm" : "nnls-scalar.wasm";
  return `${wasmBaseUrl.replace(/\/+$/, "")}/${file}`;
}

/**
 * Compile `url`, caching the module for the page.
 * `compileStreaming` is used when the response type contains `application/wasm`;
 * any other response, or a streaming failure, compiles the buffered bytes.
 */
export async function loadWasmModule(url: string, fetchImpl: typeof fetch = globalThis.fetch): Promise<WebAssembly.Module> {
  const cached = moduleCache.get(url);
  if (cached) return cached;
  const pending = compileModule(url, fetchImpl);
  moduleCache.set(url, pending);
  try {
    return await pending;
  } catch (err) {
    if (moduleCache.get(url) === pending) moduleCache.delete(url);
    throw err;
  }
}

async function compileModule(url: string, fetchImpl: typeof fetch): Promise<WebAssembly.Module> {
  const response = await fetchImpl(url);
  if (!response.ok) throw new Error(`failed to fetch ${url}: ${response.status}`);
  const contentType = response.headers.get("content-type") ?? "";
  const canStream = typeof WebAssembly.compileStreaming === "function" && contentType.includes("application/wasm");
  if (canStream) {
    try {
      return await WebAssembly.compileStreaming(response.clone());
    } catch {
      /* The original body is still readable. */
    }
  }
  if (response.bodyUsed) throw new Error(`failed to compile ${url}`);
  return WebAssembly.compile(await response.arrayBuffer());
}

/**
 * Instantiate `module` into one solver. Each call has its own memory.
 * `backend` is recorded on the instance; it does not change which module is used.
 */
export async function createWasmSolver(
  module: WebAssembly.Module,
  backend: "wasm-simd" | "wasm-scalar",
  F: number,
  K: number,
): Promise<NnlsSolver> {
  if (!Number.isInteger(F) || !Number.isInteger(K) || F < 0 || K < 0) {
    throw new Error("F and K must be non-negative integers");
  }
  const instance = await WebAssembly.instantiate(module, {
    env: { now_ms: () => performance.now() },
  });
  const wasm = instance.exports as unknown as WasmExports;
  if (typeof wasm.nnls_abi_version !== "function" || wasm.nnls_abi_version() !== 2) {
    throw new Error("NNLS wasm ABI is not version 2");
  }
  const state = wasm.nnls_create(F, K);
  if (state === 0) throw new Error("nnls_create failed");
  try {
    return wrapSolver(wasm, state, backend, F, K);
  } catch (err) {
    wasm.nnls_destroy(state);
    throw err;
  }
}

function wrapSolver(
  wasm: WasmExports,
  statePtr: number,
  backend: "wasm-simd" | "wasm-scalar",
  F: number,
  K: number,
): NnlsSolver {
  const dictPtr = wasm.nnls_dict_ptr(statePtr);
  const obsPtr = wasm.nnls_obs_ptr(statePtr);
  const hPtr = wasm.nnls_h_ptr(statePtr);
  const subsetIdxPtr = wasm.nnls_subset_idx_ptr(statePtr);
  const subsetHPtr = wasm.nnls_subset_h_ptr(statePtr);
  const statsPtr = wasm.nnls_stats_ptr(statePtr);
  const columnPtr = wasm.nnls_column_position_ptr(statePtr);
  const muPtr = wasm.nnls_mu_ptr(statePtr);
  const zPrevPtr = wasm.nnls_z_prev_ptr(statePtr);
  const reconPtr = F > 0 ? wasm.nnls_alloc_f32(F) : 0;
  if (F > 0 && reconPtr === 0) throw new Error("nnls_alloc_f32 failed");

  let state = statePtr;
  let views: Views | null = null;
  const subsetSeen = new Uint8Array(K);

  function live(): void {
    if (state === 0) throw new Error("solver disposed");
  }

  function refresh(): Views {
    live();
    const buffer = wasm.memory.buffer;
    if (views && views.buffer === buffer) return views;
    views = {
      buffer,
      dict: new Float32Array(buffer, dictPtr, F * K),
      obs: new Float32Array(buffer, obsPtr, F),
      h: new Float64Array(buffer, hPtr, K),
      subsetIdx: new Int32Array(buffer, subsetIdxPtr, SUBSET_CAP),
      subsetH: new Float64Array(buffer, subsetHPtr, SUBSET_CAP),
      stats: new Float64Array(buffer, statsPtr, 9),
      columnPosition: K > 0 ? new Int32Array(buffer, columnPtr, K) : new Int32Array(),
      mu: K > 0 ? new Float64Array(buffer, muPtr, K) : new Float64Array(),
      zPrev: K > 0 ? new Float64Array(buffer, zPrevPtr, K) : new Float64Array(),
      recon: F > 0 ? new Float32Array(buffer, reconPtr, F) : new Float32Array(),
    };
    return views;
  }

  return {
    backend,
    F,
    K,
    dictionary() {
      return refresh().dict;
    },
    loadDictionary() {
      live();
      wasm.nnls_load_dictionary(state);
    },
    observation() {
      return refresh().obs;
    },
    solution() {
      return refresh().h;
    },
    setNoiseNorm(norm: number) {
      live();
      wasm.nnls_set_noise_norm(state, norm);
    },
    setTemporal(params: TemporalParams | null) {
      const current = refresh();
      if (!params || params.mu.length === 0 || K === 0) {
        wasm.nnls_set_temporal_count(state, 0);
        return;
      }
      const count = Math.min(K, params.mu.length, params.zPrev.length);
      current.columnPosition.fill(-1);
      const mapped = Math.min(K, params.columnPosition.length);
      for (let column = 0; column < mapped; column++) {
        const position = Number(params.columnPosition[column] ?? -1);
        current.columnPosition[column] = Number.isInteger(position) ? position : -1;
      }
      for (let position = 0; position < count; position++) {
        current.mu[position] = Number(params.mu[position] ?? 0);
        current.zPrev[position] = Number(params.zPrev[position] ?? 0);
      }
      wasm.nnls_set_temporal_count(state, count);
    },
    solve(params: SolverParams, warm: boolean): SolveResult {
      const current = refresh();
      const mode = params.lambdaMode === "relative" ? 0 : params.lambdaMode === "absolute" ? 1 : 2;
      const code = wasm.nnls_solve(
        state,
        mode,
        params.lambdaAbs,
        params.alpha,
        params.maxSweeps,
        params.tol,
        params.timeBudgetMs,
        params.silenceGateFactor,
        warm ? 1 : 0,
      );
      return {
        status: SOLVER_STATUS_CODES[code] ?? "invalid",
        iterations: current.stats[0] ?? 0,
        objective: current.stats[1] ?? 0,
        kkt: current.stats[2] ?? 0,
        lambda: current.stats[3] ?? 0,
        normB2: current.stats[5] ?? 0,
        residual2: current.stats[6] ?? 0,
        solveMs: current.stats[7] ?? 0,
        temporal: current.stats[8] ?? 0,
      };
    },
    solveSubset(indices: ArrayLike<number>, lambda: number, options?: SubsetSolveOptions): SubsetResult {
      const current = refresh();
      const n = indices.length;
      if (!Number.isInteger(n) || n < 0 || n > SUBSET_CAP) {
        throw new Error("solveSubset expects 0..16 indices");
      }
      for (let i = 0; i < n; i++) {
        const index = indices[i];
        if (!Number.isInteger(index) || index < 0 || index >= K || subsetSeen[index]) {
          for (let j = 0; j <= i; j++) subsetSeen[indices[j] ?? 0] = 0;
          throw new Error("solveSubset index is out of range or duplicated");
        }
        subsetSeen[index] = 1;
        current.subsetIdx[i] = index;
      }
      for (let i = 0; i < n; i++) subsetSeen[indices[i] ?? 0] = 0;
      const code = wasm.nnls_solve_subset_ex(state, n, lambda, options?.maxSweeps ?? 100, options?.tol ?? 1e-6);
      if (code === 4) throw new Error("solveSubset failed");
      return {
        objective: current.stats[1] ?? 0,
        residual2: current.stats[6] ?? 0,
        iterations: current.stats[0] ?? 0,
        h: current.subsetH.subarray(0, n),
        status: SOLVER_STATUS_CODES[code] ?? "invalid",
        temporal: current.stats[8] ?? 0,
      };
    },
    reconstruct(out: Float32Array) {
      const current = refresh();
      if (out.length < F) throw new Error("reconstruct output is shorter than F");
      if (F === 0) return;
      wasm.nnls_reconstruct(state, reconPtr);
      out.set(current.recon);
    },
    reset() {
      live();
      wasm.nnls_reset(state);
    },
    dispose() {
      if (state === 0) return;
      const ptr = state;
      state = 0;
      views = null;
      wasm.nnls_destroy(ptr);
    },
  };
}

export type BestSolver = {
  solver: NnlsSolver;
  backend: SolverBackendName;
  /** True when `WebAssembly.validate` accepts the SIMD probe on this engine. */
  simd: boolean;
  /** Set when a backend was tried and a later one was used. */
  fallbackReason?: string;
};

/**
 * Pick a backend and instantiate it.
 * `auto` tries `wasm-simd` when SIMD validates, then `wasm-scalar`, then `ts`.
 * An explicit backend is tried first; failure continues down that same chain.
 * `simdSupported` overrides the probe for tests.
 */
export async function createBestSolver(opts: {
  wasmBaseUrl: string;
  preferred: SolverConfig["backend"];
  F: number;
  K: number;
  fetchImpl?: typeof fetch;
  simdSupported?: boolean;
}): Promise<BestSolver> {
  const simd = opts.simdSupported ?? simdSupported();
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const order = candidateOrder(opts.preferred, simd);
  const errors: string[] = [];
  for (const name of order) {
    try {
      const solver = await openBackend(name, opts.F, opts.K, opts.wasmBaseUrl, fetchImpl, simd);
      return {
        solver,
        backend: name,
        simd,
        fallbackReason: errors.length > 0 ? errors.join("; ") : undefined,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      errors.push(`${name}: ${message}`);
    }
  }
  throw new Error(errors.join("; ") || "no NNLS backend is available");
}

function candidateOrder(preferred: SolverConfig["backend"], simd: boolean): SolverBackendName[] {
  const chain: SolverBackendName[] = [];
  if (simd) chain.push("wasm-simd");
  chain.push("wasm-scalar", "ts");
  if (preferred === "auto") return chain;
  return [preferred, ...chain.filter((name) => name !== preferred)];
}

async function openBackend(
  name: SolverBackendName,
  F: number,
  K: number,
  wasmBaseUrl: string,
  fetchImpl: typeof fetch,
  simd: boolean,
): Promise<NnlsSolver> {
  if (name === "ts") return createTsSolver(F, K);
  if (name === "wasm-simd" && !simd) throw new Error("SIMD is not supported");
  const kind = name === "wasm-simd" ? "simd" : "scalar";
  const compiled = await loadWasmModule(wasmModuleUrl(wasmBaseUrl, kind), fetchImpl);
  return createWasmSolver(compiled, name, F, K);
}
