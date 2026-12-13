import { describe, expect, it } from "vitest";
import { DEFAULT_FEATURE_CONFIG } from "@/lib/audio-detection/shared/config";
import { refreshWarnings, sustainSimilarity } from "./refresh-rules";

const six = (value: number | null): Array<number | null> => Array.from({ length: 6 }, () => value);

describe("refreshWarnings", () => {
  const quiet = { cents: six(0), similarity: six(0.95), gainRatio: 1 };

  it("is empty when every string is close, similar, and the gain is in range", () => {
    expect(refreshWarnings(quiet)).toEqual([]);
    expect(refreshWarnings({ ...quiet, gainRatio: 0.5 })).toEqual([]);
    expect(refreshWarnings({ ...quiet, gainRatio: 2 })).toEqual([]);
    expect(refreshWarnings({ ...quiet, similarity: six(0.9) })).toEqual([]);
  });

  it("warns when a string is more than 20 cents off", () => {
    const cents = six(0);
    cents[1] = 30;
    cents[2] = -25;
    expect(refreshWarnings({ ...quiet, cents })).toEqual([
      "String 5 is 30 cents off",
      "String 4 is -25 cents off",
    ]);
  });

  it("warns when similarity drops below 0.9", () => {
    const similarity = six(0.95);
    similarity[0] = 0.89;
    expect(refreshWarnings({ ...quiet, similarity })).toEqual(["String 6 similarity 0.89 is below 0.9"]);
  });

  it("warns when the gain ratio is outside 0.5–2", () => {
    expect(refreshWarnings({ ...quiet, gainRatio: 0.49 })).toEqual(["Gain ratio 0.49 is outside 0.5–2"]);
    expect(refreshWarnings({ ...quiet, gainRatio: 2.01 })).toEqual(["Gain ratio 2.01 is outside 0.5–2"]);
  });

  it("ignores unmeasured strings", () => {
    expect(refreshWarnings({ cents: six(null), similarity: six(null), gainRatio: null })).toEqual([]);
  });
});

describe("sustainSimilarity", () => {
  it("is 1 when the mean frame matches a unit column and weighting is off", () => {
    const F = 4;
    const column = new Float32Array([0, 1, 0, 0]);
    const sustain = new Float32Array([0, 2, 0, 0, 0, 4, 0, 0]);
    const score = sustainSimilarity(sustain, 2, F, column, DEFAULT_FEATURE_CONFIG, null, null);
    expect(score).toBeCloseTo(1, 6);
  });
});
