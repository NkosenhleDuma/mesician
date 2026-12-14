import { describe, expect, it } from "vitest";
import { cosineTail, displayedMatchScore, medianEnvelopesByPosition, sustainDisplayFactor } from "./sustain-display";

describe("sustain display score", () => {
  it("leaves the factor at 1 before the note has been ringing", () => {
    expect(
      sustainDisplayFactor({ ageMs: 100, sustainShare: 0, envelopeSimilarity: 0 }),
    ).toBe(1);
  });

  it("leaves the factor at 1 when the envelope is missing", () => {
    expect(
      sustainDisplayFactor({ ageMs: 400, sustainShare: 0, envelopeSimilarity: null }),
    ).toBe(1);
  });

  it("dims a ringing note into [0.9, 1] and never outside it", () => {
    const poor = sustainDisplayFactor({ ageMs: 400, sustainShare: 0, envelopeSimilarity: 0 });
    const good = sustainDisplayFactor({ ageMs: 400, sustainShare: 1, envelopeSimilarity: 1 });
    expect(poor).toBeCloseTo(0.9, 5);
    expect(good).toBeCloseTo(1, 5);
    expect(displayedMatchScore(0.8, poor)).toBeCloseTo(0.72, 5);
  });

  it("compares the tails of two envelopes and ignores a shared gain", () => {
    const stored = Float32Array.from([0.1, 0.4, 0.2]);
    const live = Float32Array.from([0.2, 0.8, 0.4]);
    expect(cosineTail(live, stored)).toBeCloseTo(1, 5);
    expect(cosineTail([], stored)).toBeNull();
  });

  it("takes the median envelope of accepted plucks at a fret", () => {
    const map = medianEnvelopesByPosition([
      { string: 6, fret: 0, accepted: true, sustainEnvelope: Float32Array.from([1, 3]) },
      { string: 6, fret: 0, accepted: true, sustainEnvelope: Float32Array.from([1, 5]) },
      { string: 6, fret: 0, accepted: false, sustainEnvelope: Float32Array.from([9, 9]) },
      { string: 5, fret: 1, accepted: true },
    ]);
    expect(Array.from(map.get("6:0") ?? [])).toEqual([1, 5]);
    expect(map.has("5:1")).toBe(false);
  });
});
