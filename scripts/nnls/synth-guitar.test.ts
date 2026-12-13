import { describe, expect, it } from "vitest";
import { defaultProfileStrings, STANDARD_OPEN_MIDI } from "@/lib/audio-detection/shared/tuning";
import { mulberry32, synthNote, synthRecording, type SynthNoteSpec } from "./synth-guitar";

const profile = {
  strings: defaultProfileStrings(STANDARD_OPEN_MIDI, 12),
  referenceA4Hz: 440,
};

const spec: SynthNoteSpec = { string: 1, fret: 0, startSec: 0, durSec: 0.05, velocity: 0.35 };

describe("synth guitar", () => {
  it("repeats a note and a recording for the same seed", () => {
    const first = synthNote(spec, profile, 22050, mulberry32(5));
    const second = synthNote(spec, profile, 22050, mulberry32(5));
    expect(Array.from(first)).toEqual(Array.from(second));
    expect(first.some((sample) => sample !== 0)).toBe(true);

    const notes = [spec, { ...spec, string: 6 as const, fret: 3, startSec: 0.08 }];
    const left = synthRecording(notes, 0.2, profile, 22050, 9);
    const right = synthRecording(notes, 0.2, profile, 22050, 9);
    expect(Array.from(left.pcm)).toEqual(Array.from(right.pcm));
    expect(left.truth.map((row) => row.midi)).toEqual([64, 43]);
    expect(left.sampleRate).toBe(22050);
  });

  it("changes the waveform when the seed changes", () => {
    const first = synthNote(spec, profile, 22050, mulberry32(5));
    const second = synthNote(spec, profile, 22050, mulberry32(6));
    expect(Array.from(first)).not.toEqual(Array.from(second));
  });
});
