import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createTsSolver } from "./solver-ts";
import {
  SIMD_PROBE,
  createBestSolver,
  createWasmSolver,
  simdSupported,
  wasmModuleUrl,
} from "./solver-wasm";
import type { NnlsSolver, SolverParams } from "./solver-types";

const wasmDir = join(dirname(fileURLToPath(import.meta.url)), "../../../../public/wasm");

const ABS: SolverParams = {
  lambdaMode: "absolute",
  alpha: 0,
  lambdaAbs: 0,
  maxSweeps: 50,
  tol: 1e-8,
  timeBudgetMs: 1e9,
  silenceGateFactor: 0,
};

function wasmBytes(name: string): Uint8Array<ArrayBuffer> {
  const file = readFileSync(join(wasmDir, name));
  const copy = new ArrayBuffer(file.byteLength);
  const bytes = new Uint8Array(copy);
  bytes.set(file);
  return bytes;
}

function responseFor(url: string, contentType: string): Response {
  const name = url.includes("nnls-simd.wasm") ? "nnls-simd.wasm" : "nnls-scalar.wasm";
  return new Response(wasmBytes(name), { status: 200, headers: { "content-type": contentType } });
}

describe("wasm loader", () => {
  it("validates the SIMD probe on this engine", () => {
    expect(SIMD_PROBE.length).toBeGreaterThan(20);
    expect(simdSupported()).toBe(true);
    expect(simdSupported()).toBe(true);
  });

  it("solves a 2×2 identity and reconstructs it", async () => {
    const compiled = await WebAssembly.compile(wasmBytes("nnls-simd.wasm"));
    const solver = await createWasmSolver(compiled, "wasm-simd", 2, 2);
    solver.dictionary().set([1, 0, 0, 1]);
    solver.loadDictionary();
    solver.observation().set([3, 1]);
    const solved = solver.solve(ABS, false);
    expect(solved.status).toBe("ok");
    expect(solver.solution()[0]).toBeCloseTo(3, 5);
    expect(solver.solution()[1]).toBeCloseTo(1, 5);
    const out = new Float32Array(2);
    solver.reconstruct(out);
    expect(out[0]).toBeCloseTo(3, 5);
    expect(out[1]).toBeCloseTo(1, 5);
    const subset = solver.solveSubset([0, 1], 0);
    expect(subset.h[0]).toBeCloseTo(3, 4);
    expect(subset.h[1]).toBeCloseTo(1, 4);
    expect(solver.solution()[0]).toBeCloseTo(3, 5);
    solver.dispose();
    expect(() => solver.solve(ABS, false)).toThrow(/disposed/);
  });

  it("falls back to the TypeScript solver when fetch fails", async () => {
    const fetchImpl: typeof fetch = async () => {
      throw new Error("network down");
    };
    const result = await createBestSolver({
      wasmBaseUrl: "https://nnls.test/fetch-fail",
      preferred: "wasm-simd",
      F: 4,
      K: 2,
      fetchImpl,
      simdSupported: true,
    });
    expect(result.backend).toBe("ts");
    expect(result.simd).toBe(true);
    expect(result.fallbackReason).toContain("network down");
    expect(result.solver.backend).toBe("ts");
    result.solver.dispose();
  });

  it("uses the scalar module when SIMD is forced off", async () => {
    let sawSimd = false;
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("nnls-simd.wasm")) sawSimd = true;
      return responseFor(url, "application/wasm");
    };
    const explicit = await createBestSolver({
      wasmBaseUrl: "https://nnls.test/force-off-explicit",
      preferred: "wasm-simd",
      F: 4,
      K: 2,
      fetchImpl,
      simdSupported: false,
    });
    expect(explicit.backend).toBe("wasm-scalar");
    expect(explicit.simd).toBe(false);
    expect(explicit.fallbackReason).toContain("SIMD is not supported");
    expect(sawSimd).toBe(false);
    explicit.solver.dispose();

    const automatic = await createBestSolver({
      wasmBaseUrl: "https://nnls.test/force-off-auto",
      preferred: "auto",
      F: 4,
      K: 2,
      fetchImpl,
      simdSupported: false,
    });
    expect(automatic.backend).toBe("wasm-scalar");
    expect(automatic.fallbackReason).toBeUndefined();
    automatic.solver.dispose();
  });

  it("loads through arrayBuffer when the content type is not wasm", async () => {
    const fetchImpl: typeof fetch = async (input) => responseFor(String(input), "application/octet-stream");
    const result = await createBestSolver({
      wasmBaseUrl: "https://nnls.test/array-buffer",
      preferred: "wasm-scalar",
      F: 4,
      K: 2,
      fetchImpl,
      simdSupported: false,
    });
    expect(result.backend).toBe("wasm-scalar");
    result.solver.dispose();
  });

  it("selects wasm-simd for auto when the probe passes", async () => {
    const fetchImpl: typeof fetch = async (input) => responseFor(String(input), "application/wasm");
    const result = await createBestSolver({
      wasmBaseUrl: "https://nnls.test/auto-simd",
      preferred: "auto",
      F: 4,
      K: 2,
      fetchImpl,
    });
    expect(result.backend).toBe("wasm-simd");
    expect(result.simd).toBe(true);
    expect(result.fallbackReason).toBeUndefined();
    expect(wasmModuleUrl("https://nnls.test/auto-simd", "simd")).toBe("https://nnls.test/auto-simd/nnls-simd.wasm");
    result.solver.dispose();
  });

  it("matches the TypeScript solver on a warm repeat", async () => {
    const scalar = await WebAssembly.compile(wasmBytes("nnls-scalar.wasm"));
    const wasmSolver = await createWasmSolver(scalar, "wasm-scalar", 2, 2);
    const tsSolver = createTsSolver(2, 2, () => 0);
    for (const solver of [wasmSolver, tsSolver] as NnlsSolver[]) {
      solver.dictionary().set([1, 0, 0.6, 0.8]);
      solver.loadDictionary();
      solver.observation().set([1, 0.5]);
    }
    const cold = wasmSolver.solve(ABS, false);
    wasmSolver.observation().set([1, 0.5]);
    const warm = wasmSolver.solve(ABS, true);
    const reference = tsSolver.solve(ABS, false);
    expect(warm.iterations).toBeLessThan(cold.iterations);
    expect(Math.abs(warm.objective - reference.objective)).toBeLessThan(1e-6);
    wasmSolver.dispose();
    tsSolver.dispose();
  });

  it("matches the TypeScript objective when continuity is active and when a subset drops a position", async () => {
    const compiled = await WebAssembly.compile(wasmBytes("nnls-simd.wasm"));
    const wasmSolver = await createWasmSolver(compiled, "wasm-simd", 1, 2);
    const tsSolver = createTsSolver(1, 2, () => 0);
    for (const solver of [wasmSolver, tsSolver] as NnlsSolver[]) {
      solver.dictionary().set([1, 0.5]);
      solver.loadDictionary();
      solver.observation().set([1]);
      solver.setTemporal({ mu: [0.4, 0.2], zPrev: [0.5, 0.25], columnPosition: [0, 1] });
    }
    const tsSolved = tsSolver.solve(ABS, false);
    const wasmSolved = wasmSolver.solve(ABS, false);
    expect(wasmSolved.objective).toBeCloseTo(tsSolved.objective, 6);
    expect(wasmSolved.temporal ?? 0).toBeCloseTo(tsSolved.temporal ?? 0, 6);
    const tsSubset = tsSolver.solveSubset([], 0);
    const wasmSubset = wasmSolver.solveSubset([], 0);
    expect(wasmSubset.objective).toBeCloseTo(tsSubset.objective, 6);
    expect(wasmSubset.temporal ?? 0).toBeCloseTo(0.5 * (0.4 * 0.5 * 0.5 + 0.2 * 0.25 * 0.25), 6);
    wasmSolver.dispose();
    tsSolver.dispose();
  });
});
