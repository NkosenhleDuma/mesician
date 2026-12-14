import { isNoteEvent, type DetectorEvent } from "@/lib/audio-detection/detector/detector";
import { cosineTail, displayedMatchScore, sustainDisplayFactor } from "@/lib/audio-detection/nnls/sustain-display";
import { noteName } from "@/lib/audio-detection/shared/tuning";
import type { ChordEvent, DetectorNote } from "@/lib/audio-detection/shared/types";
import { possibleChordsFromMidis } from "@/lib/chart/chord-label";

export type SoundingNote = {
  id: string;
  pitchMidi: number;
  score: number;
  position?: { string: number; fret: number };
};

export type PossibleChordReading = {
  primary: string | null;
  others: string[];
};

/** Notes with `note_on` and no later `note_off`. Unverified notes stay, without a fret. */
export function openDetectorNotes(events: readonly DetectorEvent[]): DetectorNote[] {
  const open = new Map<string, DetectorNote>();
  for (const event of events) {
    if (!isNoteEvent(event)) continue;
    if (event.type === "note_off") {
      open.delete(event.note.id);
      continue;
    }
    open.set(event.note.id, event.note);
  }
  return [...open.values()];
}

export function noteNamesById(events: readonly DetectorEvent[]): Map<string, DetectorNote> {
  const notes = new Map<string, DetectorNote>();
  for (const event of events) {
    if (!isNoteEvent(event)) continue;
    if (event.type === "note_off") continue;
    notes.set(event.note.id, event.note);
  }
  return notes;
}

export function possibleChordFromMidis(midis: number[]): PossibleChordReading {
  const detected = possibleChordsFromMidis(midis);
  return { primary: detected[0] ?? null, others: detected.slice(1) };
}

export function formatSoundingNote(note: SoundingNote): string {
  const name = noteName(Math.round(note.pitchMidi));
  if (!note.position) return name;
  return `${name} ${note.position.string}:${note.position.fret}`;
}

/** `chord Em · E2 G3 B3` — the first detected symbol, then the note names. */
export function formatChordEvent(chord: ChordEvent, notes: ReadonlyMap<string, Pick<DetectorNote, "pitchMidi">>): string {
  const midis: number[] = [];
  const names: string[] = [];
  for (const id of chord.noteIds) {
    const note = notes.get(id);
    if (!note) continue;
    midis.push(note.pitchMidi);
    names.push(noteName(Math.round(note.pitchMidi)));
  }
  const symbol = possibleChordsFromMidis(midis)[0];
  const label = symbol ? `chord ${symbol}` : "chord";
  if (names.length === 0) return `${label} · ${chord.noteIds.length} notes`;
  return `${label} · ${names.join(" ")}`;
}

/**
 * Spectral score, nudged only when the note has been ringing and an envelope exists.
 * The tracker never reads this value.
 */
export function displayScoreForNote(
  note: Pick<DetectorNote, "matchScore" | "startMs" | "sustainShare" | "position">,
  nowMs: number,
  recentRms: ArrayLike<number>,
  envelopes: ReadonlyMap<string, Float32Array>,
): number {
  const spectral = note.matchScore ?? 0;
  const key = note.position ? `${note.position.string}:${note.position.fret}` : null;
  const envelope = key ? envelopes.get(key) : undefined;
  const similarity = envelope && envelope.length > 0 ? cosineTail(recentRms, envelope) : null;
  const factor = sustainDisplayFactor({
    ageMs: nowMs - note.startMs,
    sustainShare: note.sustainShare ?? null,
    envelopeSimilarity: similarity,
  });
  return displayedMatchScore(spectral, factor);
}

export function toSoundingNote(
  note: Pick<DetectorNote, "id" | "pitchMidi" | "matchScore" | "position"> & { score?: number },
): SoundingNote {
  const sounding: SoundingNote = {
    id: note.id,
    pitchMidi: note.pitchMidi,
    score: note.score ?? note.matchScore ?? 0,
  };
  if (note.position) sounding.position = { string: note.position.string, fret: note.position.fret };
  return sounding;
}
