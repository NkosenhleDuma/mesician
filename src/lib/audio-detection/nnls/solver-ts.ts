import type { SolverBackendName, SolverStatus } from "@/lib/audio-detection/shared/types";
import type { NnlsSolver, SolverParams, SolveResult, SubsetResult } from "./solver-types";

const SUBSET_CAP = 16;
const DIAG_EPS = 1e-12;

type DescentOutcome = {
  status: SolverStatus;
  iterations: number;
  kkt: number;
};

/**
 * Pure TypeScript NNLS. All buffers are allocated in `createTsSolver`.
 * `solve` does not allocate typed arrays; it only returns a result object.
 */
export function createTsSolver(
  F: number,
  K: number,
  now: () => number = () => performance.now(),
): NnlsSolver {
  if (!Number.isInteger(F) || !Number.isInteger(K) || F < 0 || K < 0) {
    throw new Error("F and K must be non-negative integers");
  }

  const A = new Float32Array(F * K);
  const G = new Float64Array(K * K);
  const q = new Float64Array(K);
  const h = new Float64Array(K);
  const Gh = new Float64Array(K);
  const b = new Float32Array(F);
  const subsetH = new Float64Array(SUBSET_CAP);
  const Gs = new Float64Array(SUBSET_CAP * SUBSET_CAP);
  const qs = new Float64Array(SUBSET_CAP);
  const Ghs = new Float64Array(SUBSET_CAP);
  const subsetSeen = new Uint8Array(K);

  let noiseNorm = 0;
  let cachedNormB2 = 0;
  let lastStatus: SolverStatus | "none" = "none";

  function zero(buf: Float64Array, n: number): void {
    for (let i = 0; i < n; i++) buf[i] = 0;
  }

  function hAllZero(): boolean {
    for (let i = 0; i < K; i++) {
      if (h[i] !== 0) return false;
    }
    return true;
  }

  function applyGram(n: number, gram: Float64Array, coeff: Float64Array, out: Float64Array): void {
    zero(out, n);
    for (let col = 0; col < n; col++) {
      const coeffCol = coeff[col];
      if (coeffCol === 0) continue;
      const base = col * n;
      for (let row = 0; row < n; row++) out[row] += coeffCol * gram[base + row];
    }
  }

  function descent(
    n: number,
    gram: Float64Array,
    rhs: Float64Array,
    coeff: Float64Array,
    grad: Float64Array,
    lambda: number,
    maxSweeps: number,
    tol: number,
    budgetMs: number,
    t0: number,
    qMax: number,
    checkBudget: boolean,
  ): DescentOutcome {
    let status: SolverStatus = "maxIter";
    let iterations = 0;
    let kkt = 0;
    const denom = qMax + 1e-12;
    const sweeps = maxSweeps > 0 ? maxSweeps : 0;

    for (let sweep = 1; sweep <= sweeps; sweep++) {
      for (let i = 0; i < n; i++) {
        const gii = gram[i * n + i];
        if (gii < DIAG_EPS) continue;
        const hNew = Math.max(0, coeff[i] + (rhs[i] - lambda - grad[i]) / gii);
        const d = hNew - coeff[i];
        if (d !== 0) {
          coeff[i] = hNew;
          const base = i * n;
          for (let row = 0; row < n; row++) grad[row] += d * gram[base + row];
        }
      }

      let maxViol = 0;
      for (let i = 0; i < n; i++) {
        if (gram[i * n + i] < DIAG_EPS) continue;
        const g = grad[i] - rhs[i] + lambda;
        const viol = coeff[i] > 0 ? Math.abs(g) : Math.max(0, -g);
        if (viol > maxViol) maxViol = viol;
      }
      kkt = maxViol / denom;
      iterations = sweep;
      if (kkt < tol) {
        status = "ok";
        break;
      }
      if (checkBudget && now() - t0 > budgetMs) {
        status = "budget";
        break;
      }
    }

    return { status, iterations, kkt };
  }

  function dot(x: Float64Array, y: Float64Array, n: number): number {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += x[i] * y[i];
    return sum;
  }

  function sums(coeff: Float64Array, n: number): number {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += coeff[i];
    return sum;
  }

  function objectiveOf(normB2: number, hq: number, hGh: number, lambda: number, sumH: number): number {
    return 0.5 * normB2 - hq + 0.5 * hGh + lambda * sumH;
  }

  function residualOf(normB2: number, hq: number, hGh: number): number {
    return Math.max(0, normB2 - 2 * hq + hGh);
  }

  function nonFiniteSolution(lambda: number, objective: number, kkt: number, residual2: number, normB2: number): boolean {
    if (!Number.isFinite(lambda) || !Number.isFinite(objective) || !Number.isFinite(kkt)) return true;
    if (!Number.isFinite(residual2) || !Number.isFinite(normB2)) return true;
    for (let i = 0; i < K; i++) {
      if (!Number.isFinite(h[i]) || !Number.isFinite(Gh[i]) || !Number.isFinite(q[i])) return true;
    }
    return false;
  }

  function emptyResult(status: SolverStatus, solveMs: number, normB2 = 0): SolveResult {
    return {
      status,
      iterations: 0,
      objective: status === "silent" ? 0.5 * normB2 : 0,
      kkt: 0,
      lambda: 0,
      normB2: status === "silent" ? normB2 : 0,
      residual2: status === "silent" ? Math.max(0, normB2) : 0,
      solveMs,
    };
  }

  const solver: NnlsSolver = {
    backend: "ts" satisfies SolverBackendName,
    F,
    K,

    dictionary() {
      return A;
    },

    loadDictionary() {
      for (let col = 0; col < K; col++) {
        const colBase = col * F;
        for (let row = 0; row <= col; row++) {
          const rowBase = row * F;
          let acc = 0;
          for (let i = 0; i < F; i++) acc += A[rowBase + i] * A[colBase + i];
          G[col * K + row] = acc;
          G[row * K + col] = acc;
        }
      }
      zero(h, K);
      zero(Gh, K);
      zero(q, K);
      cachedNormB2 = 0;
      lastStatus = "none";
    },

    observation() {
      return b;
    },

    solution() {
      return h;
    },

    setNoiseNorm(norm: number) {
      noiseNorm = norm;
    },

    solve(params: SolverParams, warm: boolean): SolveResult {
      const t0 = now();
      let normB2 = 0;
      let nonFinite = false;
      for (let i = 0; i < F; i++) {
        const value = b[i];
        if (!Number.isFinite(value)) nonFinite = true;
        else normB2 += value * value;
      }

      if (noiseNorm > 0 && Math.sqrt(normB2) < params.silenceGateFactor * noiseNorm && !nonFinite) {
        zero(h, K);
        zero(Gh, K);
        lastStatus = "silent";
        return emptyResult("silent", now() - t0, normB2);
      }

      if (nonFinite) {
        zero(h, K);
        solver.reset();
        lastStatus = "invalid";
        return emptyResult("invalid", now() - t0);
      }

      let qMax = -Infinity;
      for (let col = 0; col < K; col++) {
        const base = col * F;
        let acc = 0;
        for (let i = 0; i < F; i++) acc += A[base + i] * b[i];
        q[col] = acc;
        if (acc > qMax) qMax = acc;
      }
      if (K === 0) qMax = 0;
      cachedNormB2 = normB2;

      const lambda = params.lambdaMode === "relative" ? params.alpha * Math.max(qMax, 0) : params.lambdaAbs;

      if (warm && lastStatus !== "invalid") {
        if (hAllZero()) zero(Gh, K);
        else applyGram(K, G, h, Gh);
      } else {
        zero(h, K);
        zero(Gh, K);
      }

      const ran = descent(
        K,
        G,
        q,
        h,
        Gh,
        lambda,
        params.maxSweeps,
        params.tol,
        params.timeBudgetMs,
        t0,
        qMax,
        true,
      );

      const hq = dot(h, q, K);
      const hGh = dot(h, Gh, K);
      const sumH = sums(h, K);
      const objective = objectiveOf(normB2, hq, hGh, lambda, sumH);
      const residual2 = residualOf(normB2, hq, hGh);
      const solveMs = now() - t0;

      if (nonFiniteSolution(lambda, objective, ran.kkt, residual2, normB2)) {
        zero(h, K);
        solver.reset();
        lastStatus = "invalid";
        return {
          status: "invalid",
          iterations: ran.iterations,
          objective: 0,
          kkt: 0,
          lambda: 0,
          normB2: 0,
          residual2: 0,
          solveMs,
        };
      }

      lastStatus = ran.status;
      return {
        status: ran.status,
        iterations: ran.iterations,
        objective,
        kkt: ran.kkt,
        lambda,
        normB2,
        residual2,
        solveMs,
      };
    },

    solveSubset(indices: ArrayLike<number>, lambda: number): SubsetResult {
      const n = indices.length;
      if (!Number.isInteger(n) || n < 0 || n > SUBSET_CAP) {
        throw new Error("solveSubset expects 0..16 indices");
      }
      for (let i = 0; i < n; i++) {
        const index = indices[i];
        if (!Number.isInteger(index) || index < 0 || index >= K || subsetSeen[index]) {
          for (let j = 0; j < i; j++) subsetSeen[indices[j]] = 0;
          throw new Error("solveSubset index is out of range or duplicated");
        }
        subsetSeen[index] = 1;
      }
      for (let i = 0; i < n; i++) subsetSeen[indices[i]] = 0;

      for (let col = 0; col < n; col++) {
        const indexCol = indices[col];
        qs[col] = q[indexCol];
        for (let row = 0; row < n; row++) {
          Gs[col * n + row] = G[indexCol * K + indices[row]];
        }
      }
      zero(subsetH, n);
      zero(Ghs, n);

      let qMax = -Infinity;
      for (let i = 0; i < n; i++) {
        if (qs[i] > qMax) qMax = qs[i];
      }
      if (n === 0) qMax = 0;

      const ran =
        n === 0
          ? { status: "ok" as SolverStatus, iterations: 0, kkt: 0 }
          : descent(n, Gs, qs, subsetH, Ghs, lambda, 100, 1e-6, 0, 0, qMax, false);

      const hq = dot(subsetH, qs, n);
      const hGh = dot(subsetH, Ghs, n);
      const sumH = sums(subsetH, n);
      return {
        objective: objectiveOf(cachedNormB2, hq, hGh, lambda, sumH),
        residual2: residualOf(cachedNormB2, hq, hGh),
        iterations: ran.iterations,
        h: subsetH.subarray(0, n),
      };
    },

    reconstruct(out: Float32Array) {
      if (out.length < F) throw new Error("reconstruct output is shorter than F");
      for (let i = 0; i < F; i++) out[i] = 0;
      for (let col = 0; col < K; col++) {
        const coeff = h[col];
        if (coeff === 0) continue;
        const base = col * F;
        for (let i = 0; i < F; i++) out[i] += A[base + i] * coeff;
      }
    },

    reset() {
      zero(h, K);
      zero(Gh, K);
    },

    dispose() {
      /* The TypeScript buffers are garbage-collected with the solver. */
    },
  };

  return solver;
}
