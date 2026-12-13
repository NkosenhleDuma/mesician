import { describe, expect, it } from "vitest";
import {
  STANDARD_OPEN_MIDI,
  defaultProfileStrings,
  midiAt,
  midiToHz,
  noteName,
  parsePositionKey,
  positionKey,
  positionsForProfile,
  presetToOpenMidi,
  stringIndexLowToHigh,
} from "./tuning";
import type { ProfileString, StringNumber } from "./types";

function profile(maxFret: number, strings: ProfileString[] = defaultProfileStrings(STANDARD_OPEN_MIDI, maxFret)) {
  return { strings };
}

describe("tuning helpers", () => {
  const standard = profile(21);

  it("maps standard frets to MIDI", () => {
    expect(midiAt(standard, 6, 0)).toBe(40);
    expect(midiAt(standard, 1, 0)).toBe(64);
    expect(midiAt(standard, 5, 5)).toBe(50);
  });

  it("counts positions for 21, 22, and 24 frets", () => {
    expect(positionsForProfile(profile(21))).toHaveLength(132);
    expect(positionsForProfile(profile(22))).toHaveLength(138);
    expect(positionsForProfile(profile(24))).toHaveLength(150);
  });

  it("respects a per-string maxFret", () => {
    const strings = defaultProfileStrings().map((row) =>
      row.string === 1 ? { ...row, maxFret: 24 } : row,
    );
    const positions = positionsForProfile({ strings });
    expect(positions.filter((p) => p.string === 1).map((p) => p.fret)).toContain(24);
    expect(positions.filter((p) => p.string !== 1).every((p) => p.fret <= 21)).toBe(true);
    expect(positions.some((p) => p.fret > (p.string === 1 ? 24 : 21))).toBe(false);
  });

  it("round-trips position keys", () => {
    expect(positionKey({ string: 6, fret: 3 })).toBe("6:3");
    expect(parsePositionKey("6:3")).toEqual({ string: 6, fret: 3 });
    expect(parsePositionKey(positionKey({ string: 1, fret: 0 }))).toEqual({ string: 1, fret: 0 });
    expect(() => parsePositionKey("7:0")).toThrow();
  });

  it("reads drop D from the tuning presets", () => {
    expect(presetToOpenMidi("drop-d")[0]).toBe(38);
  });

  it("names MIDI 40 as E2", () => {
    expect(noteName(40)).toBe("E2");
    expect(noteName(56)).toBe("G#3");
  });

  it("indexes strings low to high and builds default profile strings", () => {
    expect(stringIndexLowToHigh(6)).toBe(0);
    expect(stringIndexLowToHigh(1)).toBe(5);
    const strings = defaultProfileStrings();
    expect(strings.map((row) => row.string)).toEqual([6, 5, 4, 3, 2, 1] satisfies StringNumber[]);
    expect(strings.every((row) => row.maxFret === 21)).toBe(true);
    expect(midiToHz(69)).toBe(440);
    expect(midiToHz(69, 442)).toBe(442);
  });
});
