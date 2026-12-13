import { describe, expect, it } from "vitest";
import type { PluckRecord } from "@/lib/audio-detection/profiles/schema";
import { presetToOpenMidi } from "@/lib/audio-detection/shared/tuning";
import { emptyProfileForm, formToProfileInput, plucksNeedingRecapture } from "./profile-form";

describe("formToProfileInput", () => {
  it("maps Drop D so string 6 is MIDI 38", () => {
    const values = emptyProfileForm("drop-d");
    values.name = "Lap steel night";
    values.openMidi = presetToOpenMidi("drop-d");
    const input = formToProfileInput(values);
    expect(input.strings[0]).toEqual({ string: 6, openMidi: 38, maxFret: 21 });
    expect(input.strings.map((row) => row.string)).toEqual([6, 5, 4, 3, 2, 1]);
    expect(input.schemaVersion).toBe(1);
    expect(input.referenceA4Hz).toBe(440);
  });

  it("uses a per-string fret override", () => {
    const values = emptyProfileForm();
    values.name = "Short neck";
    values.perStringMaxFret = [19, null, null, null, null, null];
    const input = formToProfileInput(values);
    expect(input.strings[0]?.maxFret).toBe(19);
    expect(input.strings[1]?.maxFret).toBe(21);
  });
});

describe("plucksNeedingRecapture", () => {
  it("marks a string whose open MIDI changed and frets past the new max", () => {
    const previous = formToProfileInput({ ...emptyProfileForm(), name: "a" }).strings;
    const next = previous.map((row) =>
      row.string === 6 ? { ...row, openMidi: 38, maxFret: 12 } : row,
    );
    const plucks = [
      { id: "open", string: 6, fret: 0 },
      { id: "high", string: 6, fret: 15 },
      { id: "other", string: 5, fret: 3 },
    ] as PluckRecord[];
    expect(plucksNeedingRecapture(previous, next, plucks).map((pluck) => pluck.id)).toEqual(["open", "high"]);
  });
});
