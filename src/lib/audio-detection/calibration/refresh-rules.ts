import { medianOf } from "@/lib/audio-detection/calibration/noise";
import type { FeatureConfig } from "@/lib/audio-detection/shared/config";
import type { CompiledDictionary } from "@/lib/audio-detection/profiles/schema";
import type { CellKey } from "@/lib/audio-detection/profiles/schema";

export const REFRESH_SUGGESTIONS = ["Use another profile", "Recapture flagged cells", "Recalibrate"] as const;

export function refreshWarnings(input: {
  /** String 6 → 1. Null when that string was not measured. */
  cents: Array<number | null>;
  similarity: Array<number | null>;
  gainRatio: number | null;
}): string[] {
  const warnings: string[] = [];
  input.cents.forEach((cents, index) => {
    if (cents === null || !Number.isFinite(cents) || Math.abs(cents) <= 20) return;
    warnings.push(`String ${6 - index} is ${Math.round(cents)} cents off`);
  });
  input.similarity.forEach((similarity, index) => {
    if (similarity === null || !Number.isFinite(similarity) || similarity >= 0.9) return;
    warnings.push(`String ${6 - index} similarity ${similarity.toFixed(2)} is below 0.9`);
  });
  if (input.gainRatio !== null && Number.isFinite(input.gainRatio) && (input.gainRatio < 0.5 || input.gainRatio > 2)) {
    warnings.push(`Gain ratio ${input.gainRatio.toFixed(2)} is outside 0.5–2`);
  }
  return warnings;
}

export function medianGainRatio(ratios: Array<number | null>): number | null {
  const values = ratios.filter((value): value is number => value !== null && Number.isFinite(value) && value > 0);
  if (values.length === 0) return null;
  return medianOf(values);
}

/** This pluck's sustain RMS divided by the median of stored open-string plucks. */
export function stringGainRatio(sustainRms: number, history: number[]): number | null {
  if (!(sustainRms > 0) || history.length === 0) return null;
  const base = medianOf(history);
  if (!(base > 0)) return null;
  return sustainRms / base;
}

/** Sustain column for a position, or null when that variant was not built. */
export function dictionarySustainColumn(dictionary: CompiledDictionary, key: CellKey): Float32Array | null {
  const index = dictionary.positionKeys.indexOf(key);
  if (index < 0) return null;
  const column = dictionary.positionColumns[index * 2 + 1];
  if (column === undefined || column < 0) return null;
  const start = column * dictionary.F;
  return dictionary.columns.subarray(start, start + dictionary.F);
}

/**
 * Cosine between the mean raw sustain frame and a unit dictionary column.
 * Noise subtraction and weights match the template builder.
 */
export function sustainSimilarity(
  sustain: Float32Array,
  sustainCount: number,
  F: number,
  column: ArrayLike<number>,
  feature: FeatureConfig,
  floor: Float32Array | null,
  weights: Float32Array | null,
): number {
  if (sustainCount <= 0 || column.length < F) return 0;
  let dot = 0;
  let norm = 0;
  for (let bin = 0; bin < F; bin++) {
    let value = 0;
    for (let frame = 0; frame < sustainCount; frame++) value += sustain[frame * F + bin] ?? 0;
    value /= sustainCount;
    if (feature.noiseSubtract && floor) value = Math.max(0, value - feature.noiseSubtractFactor * (floor[bin] ?? 0));
    if (weights) value *= weights[bin] ?? 1;
    dot += value * (column[bin] ?? 0);
    norm += value * value;
  }
  const magnitude = Math.sqrt(norm);
  if (!(magnitude > 0)) return 0;
  return dot / magnitude;
}
