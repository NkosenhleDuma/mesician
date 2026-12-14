import type { CompiledDictionary } from "@/lib/audio-detection/profiles/schema";
import type { GuitarProfile } from "@/lib/audio-detection/shared/types";
import { positionKey } from "@/lib/audio-detection/shared/tuning";
import { duplicatePitchPairs } from "@/lib/audio-detection/calibration/duplicate-pitches";

export type SimilarityRow = {
  a: string;
  b: string;
  cosine: number;
  sameMidi: boolean;
};

function attackColumn(dictionary: CompiledDictionary, key: string): Float32Array | null {
  const position = dictionary.positionKeys.indexOf(key);
  if (position < 0) return null;
  const column = dictionary.positionColumns[position * 2] ?? -1;
  if (column < 0) return null;
  const start = column * dictionary.F;
  return dictionary.columns.subarray(start, start + dictionary.F);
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

/** Same-MIDI pairs and stored high-similarity pairs, with the current column cosine. */
export function dictionarySimilarity(
  dictionary: CompiledDictionary,
  profile: Pick<GuitarProfile, "strings">,
): SimilarityRow[] {
  const rows = new Map<string, SimilarityRow>();
  const add = (a: string, b: string, sameMidi: boolean) => {
    const left = attackColumn(dictionary, a);
    const right = attackColumn(dictionary, b);
    if (!left || !right) return;
    const key = a < b ? `${a}|${b}` : `${b}|${a}`;
    const existing = rows.get(key);
    const cosineValue = cosine(left, right);
    if (existing) {
      existing.sameMidi = existing.sameMidi || sameMidi;
      existing.cosine = cosineValue;
      return;
    }
    rows.set(key, { a, b, cosine: cosineValue, sameMidi });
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
