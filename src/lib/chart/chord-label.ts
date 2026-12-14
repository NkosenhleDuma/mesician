import { Chord, Midi } from "tonal";

/**
 * Chord symbols from MIDI pitches.
 * When `capoFret` is set, subtracts it so the label matches the fingered shape.
 * One pitch is not a chord. `Chord.detect` may return several readings; the first is the highway label.
 */
export function possibleChordsFromMidis(midis: number[], capoFret?: number | null): string[] {
  if (midis.length < 2) return [];
  const cap = capoFret != null && capoFret > 0 ? capoFret : 0;
  const adjusted = cap > 0 ? midis.map((m) => m - cap) : midis;
  const names = [...new Set(adjusted.map((m) => Midi.midiToNoteName(m)))];
  return Chord.detect(names);
}

export function chordLabelFromMidis(midis: number[], capoFret?: number | null): string | null {
  return possibleChordsFromMidis(midis, capoFret)[0] ?? null;
}
