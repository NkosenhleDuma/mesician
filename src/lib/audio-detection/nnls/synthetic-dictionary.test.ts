import { describe, expect, it } from "vitest";
import { DEFAULT_HARMONIC_GRID, harmonicPositions, synthHarmonicDictionary } from "./synthetic-dictionary";

describe("synthHarmonicDictionary", () => {
  it("lays out 6 strings by frets 0..21 for 132 positions", () => {
    const positions = harmonicPositions(132);
    expect(positions).toHaveLength(132);
    expect(positions[0]).toEqual({ string: 6, fret: 0, midi: 40 });
    expect(positions[21]).toEqual({ string: 6, fret: 21, midi: 61 });
    expect(positions[22]).toEqual({ string: 5, fret: 0, midi: 45 });
    expect(positions[131]).toEqual({ string: 1, fret: 21, midi: 85 });
  });

  it("gives every string the same fret count past the 22-fret board", () => {
    const positions = harmonicPositions(150);
    expect(positions).toHaveLength(150);
    expect(positions[0]).toEqual({ string: 6, fret: 0, midi: 40 });
    expect(positions[24]).toEqual({ string: 6, fret: 24, midi: 64 });
    expect(positions[25]).toEqual({ string: 5, fret: 0, midi: 45 });
    expect(positions[149]).toEqual({ string: 1, fret: 24, midi: 88 });
  });

  it("builds unit-norm attack and sustain columns", () => {
    const K = 4;
    const A = synthHarmonicDictionary(K);
    expect(A.length).toBe(DEFAULT_HARMONIC_GRID.F * K);
    for (let col = 0; col < K; col++) {
      let norm = 0;
      const base = col * DEFAULT_HARMONIC_GRID.F;
      for (let i = 0; i < DEFAULT_HARMONIC_GRID.F; i++) norm += A[base + i] * A[base + i];
      expect(Math.sqrt(norm)).toBeCloseTo(1, 5);
    }
    const f0 = 440 * 2 ** ((40 - 69) / 12);
    const bin = (f0 * 4096) / 22050 - 8;
    let attackAt = 0;
    let attackPeak = -1;
    let sustainCentroid = 0;
    let attackCentroid = 0;
    let sustainMass = 0;
    let attackMass = 0;
    for (let i = 0; i < DEFAULT_HARMONIC_GRID.F; i++) {
      const attack = A[i];
      const sustain = A[DEFAULT_HARMONIC_GRID.F + i];
      if (attack > attackPeak) {
        attackPeak = attack;
        attackAt = i;
      }
      attackCentroid += i * attack;
      sustainCentroid += i * sustain;
      attackMass += attack;
      sustainMass += sustain;
    }
    expect(Math.abs(attackAt - bin)).toBeLessThan(1.5);
    expect(sustainCentroid / sustainMass).toBeLessThan(attackCentroid / attackMass);
  });
});
