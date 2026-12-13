import { describe, expect, it } from "vitest";
import { nnlsLawsonHanson } from "./solver-reference-lh";
import { createTsSolver } from "./solver-ts";
import type { SolverParams } from "./solver-types";

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function promote(values: Float32Array): Float64Array {
  return Float64Array.from(values);
}

function gramSolve(A: Float64Array, F: number, K: number, h: Float64Array, b: Float64Array, lambda: number): {
  maxViol: number;
  objective: number;
  reconstruction: Float64Array;
} {
  const recon = new Float64Array(F);
  for (let col = 0; col < K; col++) {
    const coeff = h[col];
    if (coeff === 0) continue;
    const base = col * F;
    for (let row = 0; row < F; row++) recon[row] += A[base + row] * coeff;
  }
  let residual = 0;
  let sumH = 0;
  let maxViol = 0;
  for (let row = 0; row < F; row++) {
    const diff = recon[row] - b[row];
    residual += diff * diff;
  }
  for (let i = 0; i < K; i++) {
    sumH += h[i];
    let gh = 0;
    let q = 0;
    for (let col = 0; col < K; col++) {
      let g = 0;
      const left = i * F;
      const right = col * F;
      for (let row = 0; row < F; row++) g += A[left + row] * A[right + row];
      gh += g * h[col];
    }
    const base = i * F;
    for (let row = 0; row < F; row++) q += A[base + row] * b[row];
    const grad = gh - q + lambda;
    const viol = h[i] > 0 ? Math.abs(grad) : Math.max(0, -grad);
    if (viol > maxViol) maxViol = viol;
  }
  return { maxViol, objective: 0.5 * residual + lambda * sumH, reconstruction: recon };
}

function relativeGap(left: number, right: number): number {
  return Math.abs(left - right) / Math.max(Math.abs(right), 1e-12);
}

function reconstructionGap(left: Float64Array, right: Float64Array): number {
  let num = 0;
  let den = 0;
  for (let i = 0; i < left.length; i++) {
    const diff = left[i] - right[i];
    num += diff * diff;
    den += right[i] * right[i];
  }
  return Math.sqrt(num) / Math.max(Math.sqrt(den), 1e-12);
}

function randomColumns(F: number, K: number, rng: () => number): Float32Array {
  const A = new Float32Array(F * K);
  for (let col = 0; col < K; col++) {
    let norm = 0;
    const base = col * F;
    for (let row = 0; row < F; row++) {
      const value = rng() * 2 - 1;
      A[base + row] = value;
      norm += value * value;
    }
    norm = Math.sqrt(norm);
    for (let row = 0; row < F; row++) A[base + row] /= norm;
  }
  return A;
}

describe("nnlsLawsonHanson", () => {
  const solveParams: SolverParams = {
    lambdaMode: "absolute",
    alpha: 0,
    lambdaAbs: 0,
    maxSweeps: 200,
    tol: 1e-10,
    timeBudgetMs: 1e9,
    silenceGateFactor: 0,
  };

  it("satisfies KKT to 1e-8 on random small problems", () => {
    const rng = mulberry32(11);
    for (let trial = 0; trial < 8; trial++) {
      const F = 8;
      const K = 5;
      const A32 = randomColumns(F, K, rng);
      const b32 = new Float32Array(F);
      for (let row = 0; row < F; row++) b32[row] = rng();
      const lambda = trial % 2 === 0 ? 0 : 0.05 * rng();
      const h = nnlsLawsonHanson(promote(A32), F, K, promote(b32), lambda);
      for (let i = 0; i < K; i++) expect(h[i]).toBeGreaterThanOrEqual(-1e-10);
      const metrics = gramSolve(promote(A32), F, K, h, promote(b32), lambda);
      expect(metrics.maxViol).toBeLessThan(1e-8);
    }
  });

  it("matches the TypeScript solver on objective and reconstruction", () => {
    const rng = mulberry32(29);
    for (let trial = 0; trial < 6; trial++) {
      const F = 7;
      const K = 4;
      const A32 = randomColumns(F, K, rng);
      if (trial === 0) {
        // Duplicate columns: h is not unique, the objective still is.
        A32.set(A32.subarray(0, F), F);
      }
      const b32 = new Float32Array(F);
      for (let row = 0; row < F; row++) b32[row] = rng();
      const lambda = trial % 2 === 0 ? 0 : 0.02;
      const reference = nnlsLawsonHanson(promote(A32), F, K, promote(b32), lambda);
      const refMetrics = gramSolve(promote(A32), F, K, reference, promote(b32), lambda);

      const solver = createTsSolver(F, K, () => 0);
      solver.dictionary().set(A32);
      solver.loadDictionary();
      solver.observation().set(b32);
      const solved = solver.solve({ ...solveParams, lambdaAbs: lambda }, false);
      expect(solved.status).toBe("ok");
      const got = gramSolve(promote(A32), F, K, Float64Array.from(solver.solution()), promote(b32), lambda);
      expect(relativeGap(got.objective, refMetrics.objective)).toBeLessThan(1e-4);
      expect(relativeGap(solved.objective, refMetrics.objective)).toBeLessThan(1e-4);
      expect(reconstructionGap(got.reconstruction, refMetrics.reconstruction)).toBeLessThan(1e-4);
    }
  });
});
