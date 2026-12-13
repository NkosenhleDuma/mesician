import { Note } from "tonal";
import { getTuningPreset } from "@/lib/tuner/tuning-presets";
import type { GuitarProfile, Position, ProfileString, StringNumber } from "./types";

/** Open MIDI for standard tuning, ordered string 6 → 1 (E2 A2 D3 G3 B3 E4). */
export const STANDARD_OPEN_MIDI = [40, 45, 50, 55, 59, 64] as const;

const LOW_TO_HIGH: readonly StringNumber[] = [6, 5, 4, 3, 2, 1];

/** Index into a low→high array: string 6 → 0, string 1 → 5. */
export function stringIndexLowToHigh(string: StringNumber): number {
  return 6 - string;
}

export function openMidi(profile: Pick<GuitarProfile, "strings">, string: StringNumber): number {
  const row = profile.strings.find((entry) => entry.string === string);
  if (!row) throw new Error(`Profile is missing string ${string}`);
  return row.openMidi;
}

export function midiAt(
  profile: Pick<GuitarProfile, "strings">,
  string: StringNumber,
  fret: number,
): number {
  return openMidi(profile, string) + fret;
}

/** String 6 → 1, and on each string fret 0 through that string's `maxFret`. */
export function positionsForProfile(profile: Pick<GuitarProfile, "strings">): Position[] {
  const positions: Position[] = [];
  for (const string of LOW_TO_HIGH) {
    const row = profile.strings.find((entry) => entry.string === string);
    if (!row) throw new Error(`Profile is missing string ${string}`);
    for (let fret = 0; fret <= row.maxFret; fret++) {
      positions.push({ string, fret, pitchMidi: row.openMidi + fret });
    }
  }
  return positions;
}

/** `"<string>:<fret>"`, for example `"6:3"`. */
export function positionKey(p: { string: number; fret: number }): string {
  return `${p.string}:${p.fret}`;
}

export function parsePositionKey(key: string): { string: StringNumber; fret: number } {
  const match = /^([1-6]):(\d+)$/.exec(key);
  if (!match) throw new Error(`Invalid position key: ${key}`);
  return { string: Number(match[1]) as StringNumber, fret: Number(match[2]) };
}

/** Scientific pitch name with sharps, for example `"E2"` or `"G#3"`. */
export function noteName(midi: number): string {
  return Note.fromMidiSharps(midi);
}

export function midiToHz(midi: number, a4Hz = 440): number {
  return a4Hz * 2 ** ((midi - 69) / 12);
}

/** Open MIDI from `TUNING_PRESETS`, ordered string 6 → 1. */
export function presetToOpenMidi(presetId: string): number[] {
  const preset = getTuningPreset(presetId);
  if (!preset) throw new Error(`Unknown tuning preset: ${presetId}`);
  return preset.strings.map((note) => {
    const midi = Note.midi(note);
    if (typeof midi !== "number") throw new Error(`Could not parse ${note} in preset ${presetId}`);
    return midi;
  });
}

/** Six profile strings, ordered string 6 → 1. Default open MIDI is standard; default `maxFret` is 21. */
export function defaultProfileStrings(
  openMidi: readonly number[] = STANDARD_OPEN_MIDI,
  maxFret = 21,
): ProfileString[] {
  if (openMidi.length !== 6) throw new Error("Expected 6 open MIDI notes, string 6 → 1");
  return openMidi.map((midi, index) => ({
    string: (6 - index) as StringNumber,
    openMidi: midi,
    maxFret,
  }));
}
