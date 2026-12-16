import { describe, expect, it } from "vitest";
import type { CompiledDictionary } from "@/lib/audio-detection/profiles/schema";
import type { StringNumber } from "@/lib/audio-detection/shared/types";
import { defaultProfileStrings, STANDARD_OPEN_MIDI } from "@/lib/audio-detection/shared/tuning";
import { dictionarySimilarity } from "./similarity";

function dictionary(): CompiledDictionary {
  const F = 2;
  const columns = Float32Array.from([1, 0, 0, 1, 0.6, 0.8, 0, 1]);
  return {
    id: "sim",
    profileId: "sim",
    featureFingerprint: "sim",
    builderVersion: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
    F,
    K: 4,
    binLo: 0,
    binHi: 1,
    columns,
    columnNorms: new Float32Array([1, 1, 1, 1]),
    columnMap: [
      { string: 6 as StringNumber, fret: 5, variant: "attack" },
      { string: 6 as StringNumber, fret: 5, variant: "sustain" },
      { string: 5 as StringNumber, fret: 0, variant: "attack" },
      { string: 5 as StringNumber, fret: 0, variant: "sustain" },
    ],
    positionKeys: ["6:5", "5:0"],
    positionColumns: Int32Array.from([0, 1, 2, 3]),
    weights: null,
    noiseFloor: null,
    noiseRms: 0,
    noiseNorm: 0,
    leakageThresholds: new Float32Array(2),
    correlatedPairs: [],
    missingPositions: [],
    flaggedPositions: [],
    sourcePluckIds: [],
  };
}

describe("dictionary similarity", () => {
  it("keeps the variant pair with the highest cosine", () => {
    const rows = dictionarySimilarity(dictionary(), {
      strings: defaultProfileStrings(STANDARD_OPEN_MIDI, 12),
    });
    const pair = rows.find((row) => row.a === "5:0" && row.b === "6:5");
    expect(pair?.sameMidi).toBe(true);
    expect(pair?.cosine).toBeCloseTo(1);
    expect(pair?.variantA).toBe("sustain");
    expect(pair?.variantB).toBe("sustain");
  });
});
