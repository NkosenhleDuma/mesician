import { describe, expect, it } from "vitest";
import type { SolverParams } from "./solver-types";
import { createTsSolver } from "./solver-ts";

const params = (over: Partial<SolverParams> = {}): SolverParams => ({
  lambdaMode: "absolute",
  alpha: 0.02,
  lambdaAbs: 0,
  maxSweeps: 50,
  tol: 1e-10,
  timeBudgetMs: 1e9,
  silenceGateFactor: 3,
  ...over,
});

function residual2(A: Float32Array, F: number, K: number, h: Float64Array, b: Float32Array): number {
  let sum = 0;
  for (let row = 0; row < F; row++) {
    let acc = 0;
    for (let col = 0; col < K; col++) acc += A[col * F + row] * h[col];
    const diff = acc - b[row];
    sum += diff * diff;
  }
  return sum;
}

describe("createTsSolver", () => {
  it("solves a 2x2 identity problem at lambda 0", () => {
    const solver = createTsSolver(2, 2, () => 0);
    const A = solver.dictionary();
    A.set([1, 0, 0, 1]);
    solver.loadDictionary();
    const b = solver.observation();
    b.set([3, 1]);
    const result = solver.solve(params(), false);
    expect(result.status).toBe("ok");
    expect(result.lambda).toBe(0);
    expect(solver.solution()[0]).toBeCloseTo(3, 10);
    expect(solver.solution()[1]).toBeCloseTo(1, 10);
    expect(result.objective).toBeCloseTo(0, 10);
    expect(result.residual2).toBeCloseTo(0, 10);
    expect(result.iterations).toBeGreaterThan(0);
  });

  it("solves a 2x2 identity problem at lambda 0.5", () => {
    const solver = createTsSolver(2, 2, () => 0);
    solver.dictionary().set([1, 0, 0, 1]);
    solver.loadDictionary();
    solver.observation().set([3, 1]);
    const result = solver.solve(params({ lambdaAbs: 0.5 }), false);
    expect(result.status).toBe("ok");
    expect(result.lambda).toBeCloseTo(0.5, 12);
    expect(solver.solution()[0]).toBeCloseTo(2.5, 10);
    expect(solver.solution()[1]).toBeCloseTo(0.5, 10);
    // ½‖b‖² − h·q + ½h·Gh + λ‖h‖₁ = 5 − 8 + 3.25 + 1.5
    expect(result.objective).toBeCloseTo(1.75, 10);
    expect(result.residual2).toBeCloseTo(0.5, 10);
  });

  it("uses alpha * max(q) when lambda is relative", () => {
    const solver = createTsSolver(2, 2, () => 0);
    solver.dictionary().set([1, 0, 0, 1]);
    solver.loadDictionary();
    solver.observation().set([3, 1]);
    const result = solver.solve(params({ lambdaMode: "relative", alpha: 0.02, lambdaAbs: 0 }), false);
    expect(result.lambda).toBeCloseTo(0.06, 12);
    expect(solver.solution()[0]).toBeCloseTo(2.94, 10);
    expect(solver.solution()[1]).toBeCloseTo(0.94, 10);
  });

  it("returns silent and zeroes h below the noise gate", () => {
    const solver = createTsSolver(2, 2, () => 0);
    solver.dictionary().set([1, 0, 0, 1]);
    solver.loadDictionary();
    solver.observation().set([4, 0]);
    solver.solve(params({ lambdaAbs: 0 }), false);
    expect(solver.solution()[0]).toBeGreaterThan(1);

    solver.setNoiseNorm(1);
    solver.observation().set([1, 0]);
    const silent = solver.solve(params({ silenceGateFactor: 3 }), true);
    expect(silent.status).toBe("silent");
    expect(silent.iterations).toBe(0);
    expect(solver.solution()[0]).toBe(0);
    expect(solver.solution()[1]).toBe(0);
    expect(silent.objective).toBeCloseTo(0.5, 12);
    expect(silent.residual2).toBeCloseTo(1, 12);

    solver.observation().set([4, 0]);
    const loud = solver.solve(params({ silenceGateFactor: 3 }), true);
    expect(loud.status).not.toBe("silent");
    expect(solver.solution()[0]).toBeCloseTo(4, 8);
  });

  it("returns invalid and zeroes h when b is non-finite", () => {
    const solver = createTsSolver(2, 2, () => 0);
    solver.dictionary().set([1, 0, 0, 1]);
    solver.loadDictionary();
    solver.observation().set([3, 1]);
    solver.solve(params(), false);
    solver.observation()[0] = Number.NaN;
    const result = solver.solve(params(), true);
    expect(result.status).toBe("invalid");
    expect(solver.solution()[0]).toBe(0);
    expect(solver.solution()[1]).toBe(0);
    expect(result.objective).toBe(0);

    solver.observation().set([3, 1]);
    const again = solver.solve(params(), true);
    expect(again.status).toBe("ok");
    expect(solver.solution()[0]).toBeCloseTo(3, 10);
  });

  it("warm start reduces iterations on a repeated frame", () => {
    const solver = createTsSolver(2, 2, () => 0);
    // Columns with inner product 0.6. A cold start needs several sweeps; a repeat does not.
    solver.dictionary().set([1, 0, 0.6, 0.8]);
    solver.loadDictionary();
    solver.observation().set([1, 0.5]);
    const tight = params({ tol: 1e-12, maxSweeps: 100 });
    const cold = solver.solve(tight, false);
    const warm = solver.solve(tight, true);
    expect(cold.status).toBe("ok");
    expect(warm.status).toBe("ok");
    expect(cold.iterations).toBeGreaterThan(1);
    expect(warm.iterations).toBeLessThan(cold.iterations);
  });

  it("solveSubset on the full support matches solve and leaves h untouched", () => {
    const solver = createTsSolver(2, 2, () => 0);
    solver.dictionary().set([1, 0, 0, 1]);
    solver.loadDictionary();
    solver.observation().set([3, 1]);
    const solved = solver.solve(params({ lambdaAbs: 0.5, tol: 1e-8, maxSweeps: 100 }), false);
    const before = [solver.solution()[0], solver.solution()[1]];
    solver.observation().set([9, 9]);
    const subset = solver.solveSubset([0, 1], solved.lambda);
    expect(solver.solution()[0]).toBe(before[0]);
    expect(solver.solution()[1]).toBe(before[1]);
    expect(subset.h[0]).toBeCloseTo(before[0], 8);
    expect(subset.h[1]).toBeCloseTo(before[1], 8);
    expect(subset.objective).toBeCloseTo(solved.objective, 8);
    expect(subset.residual2).toBeCloseTo(solved.residual2, 8);
  });

  it("residual2 matches a direct ‖Ah−b‖²", () => {
    const solver = createTsSolver(3, 2, () => 0);
    const A = solver.dictionary();
    A.set([0.6, 0.8, 0, 0, 0.8, 0.6]);
    solver.loadDictionary();
    const b = solver.observation();
    b.set([0.4, 0.2, 0.1]);
    const result = solver.solve(params({ lambdaAbs: 0.05 }), false);
    const direct = residual2(A, 3, 2, solver.solution(), b);
    const scale = Math.max(direct, 1e-12);
    expect(Math.abs(result.residual2 - direct) / scale).toBeLessThan(1e-9);
  });

  it("stops with budget when the clock jumps past the time budget", () => {
    let clock = 0;
    const solver = createTsSolver(2, 2, () => {
      clock += 100;
      return clock;
    });
    solver.dictionary().set([1, 0, 0.6, 0.8]);
    solver.loadDictionary();
    solver.observation().set([1, 0.5]);
    const result = solver.solve(params({ timeBudgetMs: 8, tol: 1e-15, maxSweeps: 50 }), false);
    expect(result.status).toBe("budget");
    expect(result.iterations).toBe(1);
  });

  it("matches the unregularised solve when mu is zero", () => {
    const plain = createTsSolver(2, 2, () => 0);
    const timed = createTsSolver(2, 2, () => 0);
    const columns = new Float32Array([1, 0, 0, 1]);
    plain.dictionary().set(columns);
    timed.dictionary().set(columns);
    plain.loadDictionary();
    timed.loadDictionary();
    plain.observation().set([0.4, 0.7]);
    timed.observation().set([0.4, 0.7]);
    timed.setTemporal({ mu: [0, 0], zPrev: [1, 1], columnPosition: [0, 1] });
    const left = plain.solve(params(), false);
    const right = timed.solve(params(), false);
    expect(right.objective).toBeCloseTo(left.objective, 10);
    expect(timed.solution()[0]).toBeCloseTo(plain.solution()[0], 10);
    expect(timed.solution()[1]).toBeCloseTo(plain.solution()[1], 10);
    expect(right.temporal ?? 0).toBe(0);
  });

  it("pulls a one-column solve toward the closed form 1 / (1 + mu)", () => {
    const solver = createTsSolver(1, 1, () => 0);
    solver.dictionary().set([1]);
    solver.loadDictionary();
    solver.observation().set([1]);
    const mu = 2;
    solver.setTemporal({ mu: [mu], zPrev: [0], columnPosition: [0] });
    const result = solver.solve(params({ lambdaAbs: 0, tol: 1e-12 }), false);
    const h = 1 / (1 + mu);
    expect(solver.solution()[0]).toBeCloseTo(h, 8);
    const temporal = 0.5 * mu * h * h;
    const residual = 0.5 * (h - 1) * (h - 1);
    expect(result.temporal ?? 0).toBeCloseTo(temporal, 8);
    expect(result.objective).toBeCloseTo(residual + temporal, 8);
  });

  it("charges a removed position for leaving its previous activation", () => {
    const solver = createTsSolver(1, 2, () => 0);
    solver.dictionary().set([1, 0]);
    solver.loadDictionary();
    solver.observation().set([1]);
    solver.solve(params({ lambdaAbs: 0 }), false);
    const previous = 0.4;
    solver.setTemporal({ mu: [1, 1], zPrev: [previous, 0.2], columnPosition: [0, -1] });
    const subset = solver.solveSubset([], 0);
    expect(subset.temporal ?? 0).toBeCloseTo(0.5 * (previous * previous + 0.2 * 0.2), 10);
    expect(subset.objective).toBeGreaterThan(0.5);
  });
});
