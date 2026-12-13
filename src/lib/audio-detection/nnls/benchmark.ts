import type { SolverBackendName } from "@/lib/audio-detection/shared/types";
import type { NnlsSolver, SolverParams } from "./solver-types";

/** One backend's timing on a warm sequence of synthetic mixtures. */
export type BenchResult = {
  backend: SolverBackendName;
  K: number;
  F: number;
  frames: number;
  p50: number;
  p95: number;
  p99: number;
  maxIterRate: number;
  budgetRate: number;
  meanIterations: number;
};

/**
 * Nearest-rank percentile of the first `count` entries.
 * `values` may be a ring; order does not matter.
 */
export function percentileOf(values: ArrayLike<number>, count: number, p: number): number {
  if (count <= 0) return 0;
  const copy = new Array<number>(count);
  for (let i = 0; i < count; i++) copy[i] = values[i] ?? 0;
  copy.sort((a, b) => a - b);
  const index = Math.min(count - 1, Math.max(0, Math.ceil(p * count) - 1));
  return copy[index] ?? 0;
}

/**
 * Solve `frames` warm-started mixtures of 1–6 dictionary columns plus noise.
 * The dictionary must already be loaded. `seed` changes the observations only.
 * Timings are the solver's own `solveMs`.
 */
export function benchmarkFrames(solver: NnlsSolver, frames: number, seed: number, params: SolverParams): Omit<
  BenchResult,
  "backend" | "K" | "F" | "frames"
> {
  const F = solver.F;
  const K = solver.K;
  const mix = new Float64Array(K);
  const times = new Float64Array(frames);
  const rng = mulberry32(seed);
  let maxIter = 0;
  let budget = 0;
  let iterSum = 0;
  for (let frame = 0; frame < frames; frame++) {
    evolveMix(mix, K, rng, frame === 0 || rng() < 0.15);
    const columns = solver.dictionary();
    const observation = solver.observation();
    for (let row = 0; row < F; row++) {
      let acc = 0;
      for (let col = 0; col < K; col++) {
        const weight = mix[col] ?? 0;
        if (weight !== 0) acc += (columns[col * F + row] ?? 0) * weight;
      }
      observation[row] = acc + (rng() - 0.5) * 1e-3;
    }
    const result = solver.solve(params, frame > 0);
    times[frame] = result.solveMs;
    iterSum += result.iterations;
    if (result.status === "maxIter") maxIter += 1;
    else if (result.status === "budget") budget += 1;
  }
  return {
    p50: percentileOf(times, frames, 0.5),
    p95: percentileOf(times, frames, 0.95),
    p99: percentileOf(times, frames, 0.99),
    maxIterRate: frames === 0 ? 0 : maxIter / frames,
    budgetRate: frames === 0 ? 0 : budget / frames,
    meanIterations: frames === 0 ? 0 : iterSum / frames,
  };
}

/** Markdown table of benchmark rows, in the order given. */
export function formatBenchMarkdown(results: BenchResult[]): string {
  const header = "| backend | K | F | frames | p50 ms | p95 ms | p99 ms | maxIter % | budget % | mean iterations |";
  const rule = "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |";
  const rows = results.map(
    (row) =>
      `| ${row.backend} | ${row.K} | ${row.F} | ${row.frames} | ${row.p50.toFixed(3)} | ${row.p95.toFixed(3)} | ${row.p99.toFixed(3)} | ${(row.maxIterRate * 100).toFixed(1)} | ${(row.budgetRate * 100).toFixed(1)} | ${row.meanIterations.toFixed(2)} |`,
  );
  return [header, rule, ...rows].join("\n");
}

function evolveMix(mix: Float64Array, K: number, rng: () => number, resample: boolean): void {
  if (K === 0) return;
  if (resample) {
    mix.fill(0);
    const active = 1 + Math.floor(rng() * 6);
    for (let n = 0; n < active; n++) {
      const col = Math.floor(rng() * K);
      mix[col] = 0.2 + rng();
    }
    return;
  }
  for (let col = 0; col < K; col++) {
    const weight = mix[col] ?? 0;
    if (weight !== 0) mix[col] = Math.max(0, weight * (0.92 + 0.16 * rng()));
  }
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
