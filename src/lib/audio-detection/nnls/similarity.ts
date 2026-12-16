import type { CompiledDictionary } from "@/lib/audio-detection/profiles/schema";
import type { GuitarProfile } from "@/lib/audio-detection/shared/types";
import { positionKey } from "@/lib/audio-detection/shared/tuning";
import { duplicatePitchPairs } from "@/lib/audio-detection/calibration/duplicate-pitches";

export type TemplateVariant = "attack" | "sustain";

export type SimilarityRow = {
  a: string;
  b: string;
  cosine: number;
  sameMidi: boolean;
  variantA: TemplateVariant;
  variantB: TemplateVariant;
};

function variantColumns(dictionary: CompiledDictionary, key: string): Array<{ variant: TemplateVariant; values: Float32Array }> {
  const position = dictionary.positionKeys.indexOf(key);
  if (position < 0) return [];
  const out: Array<{ variant: TemplateVariant; values: Float32Array }> = [];
  const variants: TemplateVariant[] = ["attack", "sustain"];
  for (let index = 0; index < variants.length; index++) {
    const column = dictionary.positionColumns[position * 2 + index] ?? -1;
    if (column < 0) continue;
    const start = column * dictionary.F;
    out.push({ variant: variants[index], values: dictionary.columns.subarray(start, start + dictionary.F) });
  }
  return out;
}

function cosine(left: Float32Array, right: Float32Array): number {
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  const n = Math.min(left.length, right.length);
  for (let i = 0; i < n; i++) {
    dot += left[i] * right[i];
    leftNorm += left[i] * left[i];
    rightNorm += right[i] * right[i];
  }
  const denom = Math.sqrt(leftNorm * rightNorm);
  return denom > 0 ? dot / denom : 0;
}

function bestPair(
  left: Array<{ variant: TemplateVariant; values: Float32Array }>,
  right: Array<{ variant: TemplateVariant; values: Float32Array }>,
): Pick<SimilarityRow, "cosine" | "variantA" | "variantB"> | null {
  let best: Pick<SimilarityRow, "cosine" | "variantA" | "variantB"> | null = null;
  for (const a of left) {
    for (const b of right) {
      const value = cosine(a.values, b.values);
      if (!best || value > best.cosine) best = { cosine: value, variantA: a.variant, variantB: b.variant };
    }
  }
  return best;
}

/** Same-MIDI pairs and stored high-similarity pairs. Cosine is the maximum over attack and sustain. */
export function dictionarySimilarity(
  dictionary: CompiledDictionary,
  profile: Pick<GuitarProfile, "strings">,
): SimilarityRow[] {
  const rows = new Map<string, SimilarityRow>();
  const add = (a: string, b: string, sameMidi: boolean) => {
    const pair = bestPair(variantColumns(dictionary, a), variantColumns(dictionary, b));
    if (!pair) return;
    const key = a < b ? `${a}|${b}` : `${b}|${a}`;
    const ordered = a < b;
    const existing = rows.get(key);
    if (existing) {
      existing.sameMidi = existing.sameMidi || sameMidi;
      if (pair.cosine > existing.cosine) {
        existing.cosine = pair.cosine;
        existing.variantA = ordered ? pair.variantA : pair.variantB;
        existing.variantB = ordered ? pair.variantB : pair.variantA;
      }
      return;
    }
    rows.set(key, {
      a: ordered ? a : b,
      b: ordered ? b : a,
      cosine: pair.cosine,
      sameMidi,
      variantA: ordered ? pair.variantA : pair.variantB,
      variantB: ordered ? pair.variantB : pair.variantA,
    });
  };
  for (const [left, right] of duplicatePitchPairs(profile)) {
    add(positionKey(left), positionKey(right), true);
  }
  for (const [leftColumn, rightColumn] of dictionary.correlatedPairs) {
    const left = dictionary.columnMap[leftColumn];
    const right = dictionary.columnMap[rightColumn];
    if (!left || !right) continue;
    add(`${left.string}:${left.fret}`, `${right.string}:${right.fret}`, false);
  }
  return [...rows.values()].sort((left, right) => right.cosine - left.cosine || left.a.localeCompare(right.a));
}
