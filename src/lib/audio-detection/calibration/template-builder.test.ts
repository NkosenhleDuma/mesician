import { describe, expect, it } from "vitest";
import { createTsSolver } from "@/lib/audio-detection/nnls/solver-ts";
import { DEFAULT_CALIBRATION_CONFIG, DEFAULT_FEATURE_CONFIG, DEFAULT_SOLVER_CONFIG, type FeatureConfig } from "@/lib/audio-detection/shared/config";
import { featureBinRange, featureFingerprint } from "@/lib/audio-detection/shared/fingerprint";
import { defaultProfileStrings, positionKey } from "@/lib/audio-detection/shared/tuning";
import type { Intensity, StringNumber } from "@/lib/audio-detection/shared/types";
import type { CompiledDictionary } from "@/lib/audio-detection/profiles/schema";
import { buildDictionary, type TemplateBuildInput } from "./template-builder";

const feature: FeatureConfig = { ...DEFAULT_FEATURE_CONFIG, fftSize: 2048, fMaxHz: 1000 };
const { F } = featureBinRange(feature);
const solverFactory = (bins: number, columns: number) => createTsSolver(bins, columns, () => 0);

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function spectrum(bin: number, mix: number): Float32Array {
  const frame = new Float32Array(F);
  frame[bin] = 1 - mix;
  frame[bin + 1] = mix;
  return frame;
}

function noiseFrames(seed: number, n: number): Float32Array {
  const rng = mulberry32(seed);
  const frames = new Float32Array(n * F);
  for (let i = 0; i < frames.length; i++) frames[i] = rng();
  return frames;
}

async function toyInput(aggregate: "median" | "trimmed-mean", withNoise: boolean): Promise<TemplateBuildInput> {
  const fingerprint = await featureFingerprint(feature);
  const strings = defaultProfileStrings([40, 40, 50, 55, 59, 64], 2);
  const plucks: TemplateBuildInput["plucks"] = [];
  const mixes: Record<Intensity, number> = { soft: 0, normal: 0.25, hard: 0.7 };
  for (const row of strings) {
    for (let fret = 0; fret <= row.maxFret; fret++) {
      const midi = row.openMidi + fret;
      const bin = (midi - 40) * 3;
      for (const intensity of ["soft", "normal", "hard"] as const) {
        const frame = spectrum(bin, mixes[intensity]);
        const accepted = !(row.string === 5 && fret === 2);
        plucks.push({
          id: `p-${row.string}-${fret}-${intensity}`,
          string: row.string,
          fret,
          accepted,
          flagged: row.string === 4 && fret === 0 && intensity === "normal",
          attackFrames: frame,
          attackCount: 1,
          sustainFrames: Float32Array.from(frame),
          sustainCount: 1,
          featureFingerprint: fingerprint,
        });
      }
    }
  }
  plucks.push({
    id: "p-stale",
    string: 1,
    fret: 0,
    accepted: true,
    flagged: false,
    attackFrames: spectrum(0, 0),
    attackCount: 1,
    sustainFrames: spectrum(0, 0),
    sustainCount: 1,
    featureFingerprint: "f1-stale",
  });
  return {
    profile: { id: "profile-1", strings, skippedCells: ["6:2"] },
    plucks,
    feature,
    calibration: { ...DEFAULT_CALIBRATION_CONFIG, aggregate },
    noise: withNoise
      ? { floor: null, rms: 0.01, frames: noiseFrames(1, 48), n: 48 }
      : { floor: null, rms: 0, frames: null, n: 0 },
    id: "dict-fixed",
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

function columnNorm(columns: Float32Array, index: number): number {
  let sum = 0;
  for (let i = 0; i < F; i++) {
    const value = columns[index * F + i];
    sum += value * value;
  }
  return Math.sqrt(sum);
}

function bytes(view: ArrayBufferView): number[] {
  return Array.from(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
}

function positionOf(dictionary: CompiledDictionary, string: StringNumber, fret: number): number {
  return dictionary.positionKeys.indexOf(positionKey({ string, fret }));
}

describe("buildDictionary", () => {
  it("builds a 16-cell toy profile with unit columns", async () => {
    const { dictionary, report } = await buildDictionary(await toyInput("median", false), solverFactory);
    expect(report.K).toBe(32);
    expect(dictionary.K).toBe(32);
    expect(dictionary.positionKeys).toHaveLength(16);
    expect(dictionary.positionKeys).not.toContain("6:2");
    expect(dictionary.missingPositions).toContain("5:2");
    expect(dictionary.missingPositions).not.toContain("6:2");
    expect(dictionary.flaggedPositions).toEqual(["4:0"]);
    expect(dictionary.sourcePluckIds).not.toContain("p-5-2-soft");
    expect(dictionary.sourcePluckIds).not.toContain("p-stale");
    expect(dictionary.sourcePluckIds).toContain("p-6-0-normal");
    for (let column = 0; column < dictionary.K; column++) {
      expect(columnNorm(dictionary.columns, column)).toBeCloseTo(1, 5);
    }
    const open = positionOf(dictionary, 6, 0);
    expect(dictionary.positionColumns[open * 2]).toBeGreaterThanOrEqual(0);
    expect(dictionary.positionColumns[open * 2 + 1]).toBe(dictionary.positionColumns[open * 2] + 1);
    expect(dictionary.columnMap[0]).toEqual({ string: 6, fret: 0, variant: "attack" });
    const pair = dictionary.correlatedPairs.find(([colA, colB]) => {
      const left = dictionary.columnMap[colA];
      const right = dictionary.columnMap[colB];
      return left.string === 6 && left.fret === 0 && right.string === 5 && right.fret === 0;
    });
    expect(pair).toBeDefined();
    for (const [colA, colB] of dictionary.correlatedPairs) {
      const left = dictionary.columnMap[colA];
      const right = dictionary.columnMap[colB];
      expect(left.string === right.string && left.fret === right.fret).toBe(false);
      expect(colA).toBeLessThan(colB);
    }
    expect(dictionary.leakageThresholds.every((value) => value === 0)).toBe(true);
    expect(report.warnings).toContain("no-noise-frames");
    expect(report.leakageSource).toBe("none");
  });

  it("is bitwise identical across two runs and changes with the aggregate", async () => {
    const medianA = await buildDictionary(await toyInput("median", true), solverFactory);
    const medianB = await buildDictionary(await toyInput("median", true), solverFactory);
    expect(bytes(medianA.dictionary.columns)).toEqual(bytes(medianB.dictionary.columns));
    expect(bytes(medianA.dictionary.columnNorms)).toEqual(bytes(medianB.dictionary.columnNorms));
    expect(bytes(medianA.dictionary.leakageThresholds)).toEqual(bytes(medianB.dictionary.leakageThresholds));
    expect(medianA.dictionary.correlatedPairs).toEqual(medianB.dictionary.correlatedPairs);
    expect(medianA.dictionary.id).toBe("dict-fixed");
    const trimmed = await buildDictionary(await toyInput("trimmed-mean", true), solverFactory);
    expect(bytes(trimmed.dictionary.columns)).not.toEqual(bytes(medianA.dictionary.columns));
    for (let column = 0; column < trimmed.dictionary.K; column++) {
      expect(columnNorm(trimmed.dictionary.columns, column)).toBeCloseTo(1, 5);
    }
    expect(medianA.dictionary.leakageThresholds.every((value) => Number.isFinite(value) && value > 0)).toBe(true);
    expect(medianA.report.leakageSource).toBe("noise-frames");
    expect(medianA.report.warnings).not.toContain("no-noise-frames");
  });

  it("keeps fresh noise under twice the leakage threshold", async () => {
    const built = await buildDictionary(await toyInput("median", true), solverFactory, (done, total) => {
      expect(done).toBeGreaterThan(0);
      expect(total).toBe(48);
    });
    const fresh = noiseFrames(2, 48);
    const solver = solverFactory(built.dictionary.F, built.dictionary.K);
    solver.dictionary().set(built.dictionary.columns);
    solver.loadDictionary();
    let over = 0;
    let total = 0;
    for (let frame = 0; frame < 48; frame++) {
      solver.observation().set(fresh.subarray(frame * F, (frame + 1) * F));
      solver.solve({ ...DEFAULT_SOLVER_CONFIG, silenceGateFactor: 0 }, false);
      const solution = solver.solution();
      for (let position = 0; position < built.dictionary.positionKeys.length; position++) {
        let activation = 0;
        const attack = built.dictionary.positionColumns[position * 2];
        const sustain = built.dictionary.positionColumns[position * 2 + 1];
        if (attack >= 0) activation += solution[attack];
        if (sustain >= 0) activation += solution[sustain];
        total += 1;
        if (activation > built.dictionary.leakageThresholds[position] * 2) over += 1;
      }
    }
    expect(over / total).toBeLessThan(0.01);
  });

  it("falls back to identity weights when the noise floor is missing", async () => {
    const input = await toyInput("median", false);
    input.feature = { ...feature, weighting: "inverse-noise" };
    const { dictionary, report } = await buildDictionary(input, solverFactory);
    expect(dictionary.weights).toBeNull();
    expect(report.warnings).toContain("inverse-noise-without-floor");
  });
});
