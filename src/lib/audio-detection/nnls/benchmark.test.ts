import { describe, expect, it } from "vitest";
import { DEFAULT_SOLVER_CONFIG } from "@/lib/audio-detection/shared/config";
import { benchmarkFrames, formatBenchMarkdown, percentileOf } from "./benchmark";
import { createTsSolver } from "./solver-ts";

describe("solver benchmark helper", () => {
  it("reports finite timings for a short warm sequence", () => {
    const solver = createTsSolver(16, 4, () => 0);
    const columns = new Float32Array(16 * 4);
    for (let i = 0; i < columns.length; i++) columns[i] = (i % 5) * 0.01;
    solver.dictionary().set(columns);
    solver.loadDictionary();
    const stats = benchmarkFrames(solver, 6, 3, {
      lambdaMode: DEFAULT_SOLVER_CONFIG.lambdaMode,
      alpha: DEFAULT_SOLVER_CONFIG.alpha,
      lambdaAbs: DEFAULT_SOLVER_CONFIG.lambdaAbs,
      maxSweeps: DEFAULT_SOLVER_CONFIG.maxSweeps,
      tol: DEFAULT_SOLVER_CONFIG.tol,
      timeBudgetMs: DEFAULT_SOLVER_CONFIG.timeBudgetMs,
      silenceGateFactor: 0,
    });
    expect(Number.isFinite(stats.p50)).toBe(true);
    expect(stats.p95).toBeGreaterThanOrEqual(stats.p50);
    expect(stats.p99).toBeGreaterThanOrEqual(stats.p95);
    expect(stats.maxIterRate).toBeGreaterThanOrEqual(0);
    expect(stats.budgetRate).toBeGreaterThanOrEqual(0);
    expect(Number.isFinite(stats.meanIterations)).toBe(true);
    const markdown = formatBenchMarkdown([
      { backend: "ts", K: 4, F: 16, frames: 6, ...stats },
    ]);
    expect(markdown).toContain("| ts | 4 | 16 | 6 |");
    expect(percentileOf([4, 1, 3], 3, 1)).toBe(4);
    solver.dispose();
  });
});
