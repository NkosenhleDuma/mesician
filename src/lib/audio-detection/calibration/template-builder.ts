import type { CalibrationConfig, FeatureConfig } from "@/lib/audio-detection/shared/config";
import { DEFAULT_SOLVER_CONFIG } from "@/lib/audio-detection/shared/config";
import { featureBinRange, featureFingerprint } from "@/lib/audio-detection/shared/fingerprint";
import { positionKey } from "@/lib/audio-detection/shared/tuning";
import type { ColumnInfo, StringNumber, TemplateVariant } from "@/lib/audio-detection/shared/types";
import type { NnlsSolver } from "@/lib/audio-detection/nnls/solver-types";
import type { CellKey, CompiledDictionary, PluckRecord, ProfileRecord } from "@/lib/audio-detection/profiles/schema";
import { medianOf } from "./noise";

export const BUILDER_VERSION = 1;

export type TemplateBuildInput = {
  profile: Pick<ProfileRecord, "id" | "strings" | "skippedCells">;
  plucks: Array<
    Pick<
      PluckRecord,
      | "id"
      | "string"
      | "fret"
      | "accepted"
      | "flagged"
      | "attackFrames"
      | "attackCount"
      | "sustainFrames"
      | "sustainCount"
      | "featureFingerprint"
    >
  >;
  feature: FeatureConfig;
  calibration: CalibrationConfig;
  noise: { floor: Float32Array | null; rms: number; frames: Float32Array | null; n: number };
  /** Injected so two runs can be bitwise identical. */
  id?: string;
  createdAt?: string;
};

export type BuildReport = {
  K: number;
  P: number;
  missing: CellKey[];
  flagged: CellKey[];
  rejectedColumns: CellKey[];
  correlatedPairs: number;
  leakageSource: "noise-frames" | "none";
  durationMs: number;
  warnings: string[];
};

const LOW_TO_HIGH: readonly StringNumber[] = [6, 5, 4, 3, 2, 1];

function l2(values: ArrayLike<number>, length = values.length): number {
  let sum = 0;
  for (let i = 0; i < length; i++) sum += values[i] * values[i];
  return Math.sqrt(sum);
}

function percentile99(values: number[]): number {
  const sorted = values.slice().sort((a, b) => a - b);
  const n = sorted.length;
  const index = Math.min(n - 1, Math.ceil(0.99 * n) - 1);
  return Math.max(1e-9, sorted[index] ?? 0);
}

function inverseMagnitudeWeights(columns: Float32Array[], gamma: number, maxRelative: number): Float32Array {
  const F = columns[0]?.length ?? 0;
  const mean = new Float64Array(F);
  for (const column of columns) {
    for (let bin = 0; bin < F; bin++) mean[bin] += Math.abs(column[bin] ?? 0);
  }
  if (columns.length > 0) {
    for (let bin = 0; bin < F; bin++) mean[bin] /= columns.length;
  }
  const epsilon = 1e-3 * medianOf(Float32Array.from(mean)) || 1e-8;
  const weights = new Float32Array(F);
  for (let bin = 0; bin < F; bin++) weights[bin] = (mean[bin] + epsilon) ** -Math.max(0, gamma);
  let min = Infinity;
  let max = 0;
  for (let bin = 0; bin < F; bin++) {
    if (weights[bin] < min) min = weights[bin];
    if (weights[bin] > max) max = weights[bin];
  }
  const cap = Math.max(min, 1e-12) * Math.max(1, maxRelative);
  if (max > cap) {
    for (let bin = 0; bin < F; bin++) weights[bin] = Math.min(weights[bin], cap);
  }
  const scale = medianOf(weights);
  if (scale > 0) {
    for (let bin = 0; bin < F; bin++) weights[bin] /= scale;
  }
  return weights;
}

function inverseNoiseWeights(floor: Float32Array): Float32Array {
  const epsilon = 1e-3 * medianOf(floor);
  const weights = new Float32Array(floor.length);
  for (let i = 0; i < floor.length; i++) weights[i] = 1 / Math.sqrt(floor[i] + epsilon);
  const scale = medianOf(weights);
  if (scale > 0) {
    for (let i = 0; i < weights.length; i++) weights[i] /= scale;
  }
  return weights;
}

function prepareFrame(
  frame: ArrayLike<number>,
  offset: number,
  F: number,
  feature: FeatureConfig,
  floor: Float32Array | null,
  weights: Float32Array | null,
): Float32Array {
  const out = new Float32Array(F);
  for (let i = 0; i < F; i++) {
    let value = frame[offset + i] ?? 0;
    if (feature.noiseSubtract && floor) value = Math.max(0, value - feature.noiseSubtractFactor * floor[i]);
    if (weights) value *= weights[i];
    out[i] = value;
  }
  return out;
}

function aggregate(frames: Float32Array[], mode: CalibrationConfig["aggregate"]): Float32Array {
  const F = frames[0]?.length ?? 0;
  const n = frames.length;
  const out = new Float32Array(F);
  const column = new Float64Array(n);
  const trim = Math.floor(0.2 * n);
  const useMedian = mode === "median" || 2 * trim >= n;
  for (let bin = 0; bin < F; bin++) {
    for (let i = 0; i < n; i++) column[i] = frames[i][bin];
    column.sort();
    if (useMedian || n === 0) {
      out[bin] = medianOf(column);
      continue;
    }
    let sum = 0;
    const kept = n - 2 * trim;
    for (let i = trim; i < n - trim; i++) sum += column[i];
    out[bin] = sum / kept;
  }
  return out;
}

function variantFrames(
  pluck: TemplateBuildInput["plucks"][number],
  variant: TemplateVariant,
  F: number,
): Float32Array[] {
  const count = variant === "attack" ? pluck.attackCount : pluck.sustainCount;
  const data = variant === "attack" ? pluck.attackFrames : pluck.sustainFrames;
  const frames: Float32Array[] = [];
  for (let i = 0; i < count; i++) {
    const frame = new Float32Array(F);
    frame.set(data.subarray(i * F, i * F + F));
    frames.push(frame);
  }
  return frames;
}

/**
 * Builds a compiled dictionary. `featureFingerprint` is async, so this is async.
 * Pass `id` and `createdAt` when the bytes must not depend on the clock.
 */
export async function buildDictionary(
  input: TemplateBuildInput,
  solverFactory: (F: number, K: number) => NnlsSolver,
  onProgress?: (done: number, total: number) => void,
): Promise<{ dictionary: CompiledDictionary; report: BuildReport }> {
  const started = performance.now();
  const { feature, calibration } = input;
  const { binLo, binHi, F } = featureBinRange(feature);
  const fingerprint = await featureFingerprint(feature);
  const identityFingerprint =
    feature.weighting === "inverse-magnitude"
      ? await featureFingerprint({ ...feature, weighting: "identity" })
      : fingerprint;
  const warnings: string[] = [];
  const floor = input.noise.floor && input.noise.floor.length === F ? input.noise.floor : null;
  if (input.noise.floor && !floor) warnings.push("noise-floor-length");

  let weights: Float32Array | null = null;
  if (feature.weighting === "inverse-noise") {
    if (floor) weights = inverseNoiseWeights(floor);
    else warnings.push("inverse-noise-without-floor");
  }

  const accepted = input.plucks
    .filter(
      (pluck) =>
        pluck.accepted &&
        (pluck.featureFingerprint === fingerprint ||
          (feature.weighting === "inverse-magnitude" && pluck.featureFingerprint === identityFingerprint)),
    )
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const byPosition = new Map<string, typeof accepted>();
  for (const pluck of accepted) {
    const key = positionKey(pluck);
    const list = byPosition.get(key);
    if (list) list.push(pluck);
    else byPosition.set(key, [pluck]);
  }

  const skipped = new Set(input.profile.skippedCells);
  const missing: CellKey[] = [];
  const flagged: CellKey[] = [];
  const rejectedColumns: CellKey[] = [];
  const columns: Float32Array[] = [];
  const norms: number[] = [];
  const columnMap: ColumnInfo[] = [];
  const positionKeys: CellKey[] = [];
  const positionSlots: Array<[number, number]> = [];
  const usedPluckIds = new Set<string>();

  for (const string of LOW_TO_HIGH) {
    const row = input.profile.strings.find((entry) => entry.string === string);
    if (!row) continue;
    for (let fret = 0; fret <= row.maxFret; fret++) {
      const key = positionKey({ string, fret });
      if (skipped.has(key)) continue;
      const plucks = byPosition.get(key) ?? [];
      if (plucks.some((pluck) => pluck.flagged)) flagged.push(key);
      const slots: [number, number] = [-1, -1];
      let kept = false;
      for (const variant of ["attack", "sustain"] as const) {
        const raw: Float32Array[] = [];
        for (const pluck of plucks) raw.push(...variantFrames(pluck, variant, F));
        const normalised: Float32Array[] = [];
        for (const frame of raw) {
          const prepared = prepareFrame(frame, 0, F, feature, floor, null);
          const norm = l2(prepared);
          if (norm < 1e-9) continue;
          for (let i = 0; i < F; i++) prepared[i] /= norm;
          normalised.push(prepared);
        }
        if (normalised.length === 0) {
          if (raw.length > 0) rejectedColumns.push(key);
          continue;
        }
        const combined = aggregate(normalised, calibration.aggregate);
        if (weights) {
          for (let i = 0; i < F; i++) combined[i] *= weights[i];
        }
        const norm = l2(combined);
        if (norm < 1e-6) {
          rejectedColumns.push(key);
          continue;
        }
        for (let i = 0; i < F; i++) combined[i] /= norm;
        const index = columns.length;
        columns.push(combined);
        norms.push(norm);
        columnMap.push({ string, fret, variant });
        slots[variant === "attack" ? 0 : 1] = index;
        kept = true;
      }
      if (!kept) {
        missing.push(key);
        continue;
      }
      for (const pluck of plucks) usedPluckIds.add(pluck.id);
      positionKeys.push(key);
      positionSlots.push(slots);
    }
  }

  if (feature.weighting === "inverse-magnitude" && columns.length > 0) {
    weights = inverseMagnitudeWeights(columns, feature.whiteningGamma, feature.maxRelativeWeight);
    for (let index = 0; index < columns.length; index++) {
      const column = columns[index];
      for (let bin = 0; bin < F; bin++) column[bin] *= weights[bin];
      const norm = l2(column);
      norms[index] = norm;
      if (norm > 1e-12) {
        for (let bin = 0; bin < F; bin++) column[bin] /= norm;
      }
    }
  }

  const K = columns.length;
  const P = positionKeys.length;
  const packed = new Float32Array(F * K);
  columns.forEach((column, index) => packed.set(column, index * F));
  const positionColumns = new Int32Array(2 * P);
  positionSlots.forEach(([attack, sustain], index) => {
    positionColumns[index * 2] = attack;
    positionColumns[index * 2 + 1] = sustain;
  });

  const correlatedPairs: Array<[number, number, number]> = [];
  for (let colA = 0; colA < K; colA++) {
    for (let colB = colA + 1; colB < K; colB++) {
      const left = columnMap[colA];
      const right = columnMap[colB];
      if (left.string === right.string && left.fret === right.fret) continue;
      let dot = 0;
      const a0 = colA * F;
      const b0 = colB * F;
      for (let i = 0; i < F; i++) dot += packed[a0 + i] * packed[b0 + i];
      if (dot > 0.98) correlatedPairs.push([colA, colB, dot]);
    }
  }

  const noiseFrames = input.noise.frames;
  const noiseCount = noiseFrames && noiseFrames.length >= F ? Math.min(input.noise.n, Math.floor(noiseFrames.length / F)) : 0;
  const leakageThresholds = new Float32Array(P);
  if (noiseCount === 0) {
    warnings.push("no-noise-frames");
    onProgress?.(1, 1);
  } else {
    const solver = solverFactory(F, K);
    solver.dictionary().set(packed);
    solver.loadDictionary();
    const params = { ...DEFAULT_SOLVER_CONFIG, silenceGateFactor: 0 };
    const samples = Array.from({ length: P }, () => new Float64Array(noiseCount));
    for (let frame = 0; frame < noiseCount; frame++) {
      const prepared = prepareFrame(noiseFrames!, frame * F, F, feature, floor, weights);
      solver.observation().set(prepared);
      solver.solve(params, false);
      const solution = solver.solution();
      for (let position = 0; position < P; position++) {
        let activation = 0;
        const attack = positionColumns[position * 2];
        const sustain = positionColumns[position * 2 + 1];
        if (attack >= 0) activation += solution[attack];
        if (sustain >= 0) activation += solution[sustain];
        samples[position][frame] = activation;
      }
      onProgress?.(frame + 1, noiseCount);
    }
    for (let position = 0; position < P; position++) {
      leakageThresholds[position] = percentile99(Array.from(samples[position]));
    }
  }

  const noiseVector = new Float32Array(F);
  if (floor) {
    for (let i = 0; i < F; i++) {
      let value = floor[i];
      if (feature.noiseSubtract) value = Math.max(0, value - feature.noiseSubtractFactor * floor[i]);
      if (weights) value *= weights[i];
      noiseVector[i] = value;
    }
  }

  const dictionary: CompiledDictionary = {
    id: input.id ?? crypto.randomUUID(),
    profileId: input.profile.id,
    featureFingerprint: fingerprint,
    builderVersion: BUILDER_VERSION,
    createdAt: input.createdAt ?? new Date().toISOString(),
    F,
    K,
    binLo,
    binHi,
    columns: packed,
    columnNorms: Float32Array.from(norms),
    columnMap,
    positionKeys,
    positionColumns,
    weights: weights ? Float32Array.from(weights) : null,
    noiseFloor: floor ? Float32Array.from(floor) : null,
    noiseRms: input.noise.rms,
    noiseNorm: l2(noiseVector),
    leakageThresholds,
    correlatedPairs,
    missingPositions: missing,
    flaggedPositions: flagged,
    sourcePluckIds: [...usedPluckIds].sort(),
  };

  return {
    dictionary,
    report: {
      K,
      P,
      missing,
      flagged,
      rejectedColumns,
      correlatedPairs: correlatedPairs.length,
      leakageSource: noiseCount === 0 ? "none" : "noise-frames",
      durationMs: performance.now() - started,
      warnings,
    },
  };
}
