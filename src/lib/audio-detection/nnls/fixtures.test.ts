import { describe, expect, it } from "vitest";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { nnlsLawsonHanson } from "./solver-reference-lh";
import { createTsSolver } from "./solver-ts";
import type { SolverParams } from "./solver-types";
import { fixtureDir, loadFixtures, objectiveGap, reconstructionGap, type LoadedFixture } from "./__fixtures__/load";

const TIGHT: SolverParams = {
  lambdaMode: "absolute",
  alpha: 0,
  lambdaAbs: 0,
  maxSweeps: 8000,
  tol: 1e-7,
  timeBudgetMs: 1e9,
  silenceGateFactor: 0,
};

function promote(values: Float32Array): Float64Array {
  const out = new Float64Array(values.length);
  for (let i = 0; i < values.length; i++) out[i] = values[i];
  return out;
}

function expectMatch(fx: LoadedFixture, h: ArrayLike<number>, objective: number): void {
  expect(objectiveGap(objective, fx.objectiveRef)).toBeLessThan(1e-4);
  expect(reconstructionGap(fx.A, fx.F, fx.K, h, fx.hRef)).toBeLessThan(1e-4);
}

describe("nnls fixtures", () => {
  const fixtures = loadFixtures();

  it("stays under 8 MB", () => {
    const dir = fixtureDir();
    let bytes = 0;
    for (const name of readdirSync(dir)) {
      if (name.endsWith(".json")) bytes += statSync(join(dir, name)).size;
    }
    expect(bytes).toBeLessThan(8 * 1024 * 1024);
    expect(fixtures.length).toBe(14);
  });

  for (const fx of fixtures) {
    it(`${fx.name} matches the TypeScript solver and Lawson-Hanson`, () => {
      const solver = createTsSolver(fx.F, fx.K, () => 0);
      solver.dictionary().set(fx.A);
      solver.loadDictionary();
      solver.observation().set(fx.b);
      const solved = solver.solve({ ...TIGHT, lambdaAbs: fx.lambda }, false);
      expect(solved.status === "ok" || solved.status === "maxIter").toBe(true);
      expectMatch(fx, solver.solution(), solved.objective);

      const reference = nnlsLawsonHanson(promote(fx.A), fx.F, fx.K, promote(fx.b), fx.lambda);
      let residual = 0;
      let sumH = 0;
      for (let row = 0; row < fx.F; row++) {
        let acc = 0;
        for (let col = 0; col < fx.K; col++) acc += fx.A[col * fx.F + row] * reference[col];
        const diff = acc - fx.b[row];
        residual += diff * diff;
      }
      for (let col = 0; col < fx.K; col++) sumH += reference[col];
      expectMatch(fx, reference, 0.5 * residual + fx.lambda * sumH);
    });
  }
});
