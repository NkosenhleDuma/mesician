import { describe, expect, it } from "vitest";
import { defaultProfileStrings, presetToOpenMidi } from "@/lib/audio-detection/shared/tuning";
import { alternativesFor, duplicatePitchGroups } from "./duplicate-pitches";

describe("duplicate pitches", () => {
  it("groups E4 on a 21-fret guitar and leaves E2 alone", () => {
    const profile = { strings: defaultProfileStrings(undefined, 21) };
    const groups = duplicatePitchGroups(profile);
    const e4 = groups.find((group) => group.midi === 64);
    expect(e4?.positions.map((position) => `${position.string}:${position.fret}`)).toEqual([
      "5:19",
      "4:14",
      "3:9",
      "2:5",
      "1:0",
    ]);
    expect(groups.some((group) => group.positions.some((position) => position.fret === 24))).toBe(false);
    expect(groups.some((group) => group.midi === 40)).toBe(false);
    expect(alternativesFor(profile, { string: 1, fret: 0, pitchMidi: 64 }).map((position) => position.string)).toEqual([
      5, 4, 3, 2,
    ]);
  });

  it("moves the string-6 groups when the guitar is drop D", () => {
    const profile = { strings: defaultProfileStrings(presetToOpenMidi("drop-d"), 21) };
    const a2 = duplicatePitchGroups(profile).find((group) => group.midi === 45);
    const keys = a2?.positions.map((position) => `${position.string}:${position.fret}`);
    expect(keys).toContain("6:7");
    expect(keys).toContain("5:0");
    expect(keys).not.toContain("6:5");
  });
});
