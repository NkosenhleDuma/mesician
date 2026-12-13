import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { createTsSolver } from "./solver-ts";
import { createWasmSolver } from "./solver-wasm";
import type { NnlsSolver, SolverParams } from "./solver-types";
import { loadFixtures, objectiveGap, reconstructionGap, type LoadedFixture } from "./__fixtures__/load";

const TIGHT: SolverParams = {
  lambdaMode: "absolute",
  alpha: 0,
  lambdaAbs: 0,
  maxSweeps: 8000,
  tol: 1e-7,
  timeBudgetMs: 1e9,
  silenceGateFactor: 0,
};

const WARM: SolverParams = {
  lambdaMode: "relative",
  alpha: 0.02,
  lambdaAbs: 0,
  maxSweeps: 30,
  tol: 1e-3,
  timeBudgetMs: 1e9,
  silenceGateFactor: 0,
};

const wasmDir = join(dirname(fileURLToPath(import.meta.url)), "../../../../public/wasm");

let scalarModule: WebAssembly.Module;
let simdModule: WebAssembly.Module;

function wasmBytes(name: string): ArrayBuffer {
  const file = readFileSync(join(wasmDir, name));
  const copy = new ArrayBuffer(file.byteLength);
  new Uint8Array(copy).set(file);
  return copy;
}

beforeAll(async () => {
  scalarModule = await WebAssembly.compile(wasmBytes("nnls-scalar.wasm"));
  simdModule = await WebAssembly.compile(wasmBytes("nnls-simd.wasm"));
});

async function openAll(F: number, K: number): Promise<NnlsSolver[]> {
  return [
    createTsSolver(F, K, () => 0),
    await createWasmSolver(scalarModule, "wasm-scalar", F, K),
    await createWasmSolver(simdModule, "wasm-simd", F, K),
  ];
}

function solveFixture(solver: NnlsSolver, fx: LoadedFixture) {
  solver.dictionary().set(fx.A);
  solver.loadDictionary();
  solver.observation().set(fx.b);
  return solver.solve({ ...TIGHT, lambdaAbs: fx.lambda }, false);
}

function logBorderline(label: string, got: ArrayLike<number>, ref: ArrayLike<number>): void {
  const n = Math.min(got.length, ref.length);
  let max = 0;
  for (let i = 0; i < n; i++) max = Math.max(max, Math.abs(got[i] ?? 0), Math.abs(ref[i] ?? 0));
  const cut = 1e-3 * max;
  const notes: string[] = [];
  for (let i = 0; i < n; i++) {
    const a = got[i] ?? 0;
    const b = ref[i] ?? 0;
    if ((Math.abs(a) < cut || Math.abs(b) < cut) && Math.abs(a - b) > cut) notes.push(String(i));
  }
  if (notes.length > 0) console.info(`${label} borderline coefficients: ${notes.join(",")}`);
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

describe("nnls backend parity", () => {
  const fixtures = loadFixtures();

  for (const fx of fixtures) {
    it(`${fx.name} agrees across ts, wasm-scalar, and wasm-simd`, async () => {
      const solvers = await openAll(fx.F, fx.K);
      try {
        const solved = solvers.map((solver) => solveFixture(solver, fx));
        for (let i = 0; i < solvers.length; i++) {
          const h = solvers[i].solution();
          expect(objectiveGap(solved[i].objective, fx.objectiveRef)).toBeLessThan(1e-4);
          expect(reconstructionGap(fx.A, fx.F, fx.K, h, fx.hRef)).toBeLessThan(1e-4);
          logBorderline(`${fx.name} ${solvers[i].backend}`, h, fx.hRef);
        }
        for (let i = 1; i < solvers.length; i++) {
          expect(objectiveGap(solved[i].objective, solved[0].objective)).toBeLessThan(1e-4);
          expect(
            reconstructionGap(fx.A, fx.F, fx.K, solvers[i].solution(), solvers[0].solution()),
          ).toBeLessThan(1e-4);
        }
      } finally {
        for (const solver of solvers) solver.dispose();
      }
    });
  }

  it("keeps the same status on at least 99% of a 500-frame warm sequence", async () => {
    const F = 48;
    const K = 12;
    const frames = 500;
    const rng = mulberry32(11);
    const columns = new Float32Array(F * K);
    for (let col = 0; col < K; col++) {
      let norm = 0;
      for (let row = 0; row < F; row++) {
        const value = rng() * 2 - 1;
        columns[col * F + row] = value;
        norm += value * value;
      }
      norm = Math.sqrt(norm);
      for (let row = 0; row < F; row++) columns[col * F + row] /= norm;
    }
    const mix = new Float64Array(K);
    const observations: Float32Array[] = [];
    for (let frame = 0; frame < frames; frame++) {
      if (frame === 0 || rng() < 0.12) {
        mix.fill(0);
        const active = 1 + Math.floor(rng() * 6);
        for (let n = 0; n < active; n++) mix[Math.floor(rng() * K)] = 0.3 + rng();
      } else {
        for (let col = 0; col < K; col++) {
          if (mix[col] !== 0) mix[col] *= 0.9 + 0.15 * rng();
        }
      }
      const observation = new Float32Array(F);
      for (let row = 0; row < F; row++) {
        let acc = 0;
        for (let col = 0; col < K; col++) {
          if (mix[col] !== 0) acc += columns[col * F + row] * mix[col];
        }
        observation[row] = acc + (rng() - 0.5) * 0.01;
      }
      observations.push(observation);
    }

    const solvers = await openAll(F, K);
    try {
      for (const solver of solvers) {
        solver.dictionary().set(columns);
        solver.loadDictionary();
      }
      const statuses = solvers.map(() => new Array<string>(frames));
      for (let frame = 0; frame < frames; frame++) {
        for (let s = 0; s < solvers.length; s++) {
          solvers[s].observation().set(observations[frame]);
          statuses[s][frame] = solvers[s].solve(WARM, frame > 0).status;
        }
      }
      let agree = 0;
      for (let frame = 0; frame < frames; frame++) {
        if (statuses[0][frame] === statuses[1][frame] && statuses[1][frame] === statuses[2][frame]) agree += 1;
      }
      if (agree !== frames) console.info(`warm-sequence status agreement ${agree}/${frames}`);
      expect(agree / frames).toBeGreaterThanOrEqual(0.99);
    } finally {
      for (const solver of solvers) solver.dispose();
    }
  });
});
