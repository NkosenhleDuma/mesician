import type { SolverBackendName, SolverStatus } from "@/lib/audio-detection/shared/types";
import type { NnlsSolver, SolverParams, SolveResult, SubsetResult, SubsetSolveOptions, TemporalParams } from "./solver-types";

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
  let temporalActive = false;
  let temporalP = 0;
  let mu = new Float64Array(0);
  let zPrev = new Float64Array(0);
  let z = new Float64Array(0);
  let columnPosition = new Int32Array(0);
  /** Local column → global column. Null means the local index is the global index. */
  let temporalMap: ArrayLike<number> | null = null;

  function positionOf(local: number): number {
    const global = temporalMap ? Number(temporalMap[local] ?? -1) : local;
    if (global < 0 || global >= columnPosition.length) return -1;
    const position = columnPosition[global] ?? -1;
    return position >= 0 && position < temporalP ? position : -1;
  }

  function recomputeZ(coeff: Float64Array, n: number): void {
    z.fill(0, 0, temporalP);
    for (let i = 0; i < n; i++) {
      const position = positionOf(i);
      if (position >= 0) z[position] += coeff[i] ?? 0;
    }
  }

  function temporalEnergy(): number {
    let sum = 0;
    for (let position = 0; position < temporalP; position++) {
      const delta = z[position] - zPrev[position];
      sum += mu[position] * delta * delta;
    }
    return 0.5 * sum;
  }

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
    if (temporalActive) return descentTemporal(n, gram, rhs, coeff, grad, lambda, maxSweeps, tol, budgetMs, t0, qMax, checkBudget);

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

  function descentTemporal(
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
    recomputeZ(coeff, n);
    let status: SolverStatus = "maxIter";
    let iterations = 0;
    let kkt = 0;
    const denom = qMax + 1e-12;
    const sweeps = maxSweeps > 0 ? maxSweeps : 0;

    for (let sweep = 1; sweep <= sweeps; sweep++) {
      for (let i = 0; i < n; i++) {
        const gii = gram[i * n + i] ?? 0;
        const position = positionOf(i);
        const weight = position >= 0 ? mu[position] : 0;
        const curvature = gii + weight;
        if (!(curvature > DIAG_EPS) || !Number.isFinite(curvature)) continue;
        const pull = position >= 0 ? weight * ((z[position] ?? 0) - zPrev[position]) : 0;
        const hNew = Math.max(0, (coeff[i] ?? 0) + ((rhs[i] ?? 0) - lambda - (grad[i] ?? 0) - pull) / curvature);
        const delta = hNew - (coeff[i] ?? 0);
        if (delta !== 0) {
          coeff[i] = hNew;
          const base = i * n;
          for (let row = 0; row < n; row++) grad[row] += delta * (gram[base + row] ?? 0);
          if (position >= 0) z[position] += delta;
        }
      }

      let maxViol = 0;
      for (let i = 0; i < n; i++) {
        const gii = gram[i * n + i] ?? 0;
        const position = positionOf(i);
        const weight = position >= 0 ? mu[position] : 0;
        if (!(gii + weight > DIAG_EPS)) continue;
        const pull = position >= 0 ? weight * ((z[position] ?? 0) - zPrev[position]) : 0;
        const violation = (grad[i] ?? 0) - (rhs[i] ?? 0) + lambda + pull;
        const viol = (coeff[i] ?? 0) > 0 ? Math.abs(violation) : Math.max(0, -violation);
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

    setTemporal(params: TemporalParams | null) {
      temporalMap = null;
      if (!params || params.mu.length === 0) {
        temporalActive = false;
        temporalP = 0;
        return;
      }
      const count = params.mu.length;
      if (params.zPrev.length < count) throw new Error("zPrev is shorter than mu");
      if (mu.length < count) {
        mu = new Float64Array(count);
        zPrev = new Float64Array(count);
        z = new Float64Array(count);
      }
      if (columnPosition.length !== K) columnPosition = new Int32Array(K);
      columnPosition.fill(-1);
      const mapped = Math.min(K, params.columnPosition.length);
      for (let column = 0; column < mapped; column++) {
        const position = Number(params.columnPosition[column] ?? -1);
        columnPosition[column] = Number.isInteger(position) ? position : -1;
      }
      let any = false;
      for (let position = 0; position < count; position++) {
        const weight = Number(params.mu[position] ?? 0);
        const previous = Number(params.zPrev[position] ?? 0);
        if (!Number.isFinite(weight) || !Number.isFinite(previous) || weight < 0) {
          temporalActive = false;
          temporalP = 0;
          return;
        }
        mu[position] = weight;
        zPrev[position] = previous;
        if (weight > 0) any = true;
      }
      temporalP = count;
      temporalActive = any;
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

      const lambda =
        params.lambdaMode === "off" ? 0 : params.lambdaMode === "relative" ? params.alpha * Math.max(qMax, 0) : params.lambdaAbs;

      if (warm && lastStatus !== "invalid") {
        if (hAllZero()) zero(Gh, K);
        else applyGram(K, G, h, Gh);
      } else {
        zero(h, K);
        zero(Gh, K);
      }

      temporalMap = null;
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
      let temporal = 0;
      let objective = objectiveOf(normB2, hq, hGh, lambda, sumH);
      if (temporalActive) {
        recomputeZ(h, K);
        temporal = temporalEnergy();
        objective += temporal;
      }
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
        temporal,
      };
    },

    solveSubset(indices: ArrayLike<number>, lambda: number, options?: SubsetSolveOptions): SubsetResult {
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

      temporalMap = temporalActive ? indices : null;
      const maxSweeps = options?.maxSweeps ?? 100;
      const tol = options?.tol ?? 1e-6;
      const ran =
        n === 0
          ? { status: "ok" as SolverStatus, iterations: 0, kkt: 0 }
          : descent(n, Gs, qs, subsetH, Ghs, lambda, maxSweeps, tol, 0, 0, qMax, false);

      const hq = dot(subsetH, qs, n);
      const hGh = dot(subsetH, Ghs, n);
      const sumH = sums(subsetH, n);
      let temporal = 0;
      let objective = objectiveOf(cachedNormB2, hq, hGh, lambda, sumH);
      if (temporalActive) {
        temporalMap = indices;
        recomputeZ(subsetH, n);
        temporal = temporalEnergy();
        objective += temporal;
      }
      temporalMap = null;
      return {
        objective,
        residual2: residualOf(cachedNormB2, hq, hGh),
        iterations: ran.iterations,
        h: subsetH.subarray(0, n),
        status: ran.status,
        temporal,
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
