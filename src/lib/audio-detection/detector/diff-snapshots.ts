import type { DetectorEvent } from "@/lib/audio-detection/detector/detector";
import type { DetectorNote } from "@/lib/audio-detection/shared/types";

export type PitchSnapshot = {
  pitchMidi: number;
  mergedStartMs: number;
  mergedEndMs: number;
  maxAmplitude: number;
  confidenceEma: number;
};

export type TrackedPitch = {
  id: string;
  pitchMidi: number;
  startMs: number;
  endMs: number;
  amplitude: number;
  matchScore: number;
};

function toNote(tracked: TrackedPitch, now: number, endReason?: DetectorNote["endReason"]): DetectorNote {
  const note: DetectorNote = {
    id: tracked.id,
    pitchMidi: tracked.pitchMidi,
    startMs: tracked.startMs,
    source: "basicpitch",
    positionStatus: "unsupported",
    amplitude: tracked.amplitude,
    matchScore: tracked.matchScore,
    scoreKind: "heuristic",
    emittedAtMs: now,
  };
  if (endReason) {
    note.endMs = tracked.endMs;
    note.endReason = endReason;
  }
  return note;
}

/** Diff two Basic Pitch snapshots into note_on and note_off events. Ids stay with the MIDI. */
export function diffSnapshots(
  prev: ReadonlyMap<number, TrackedPitch>,
  next: readonly PitchSnapshot[],
  allocateId: () => string,
  now: number,
): { events: DetectorEvent[]; active: Map<number, TrackedPitch> } {
  const active = new Map<number, TrackedPitch>();
  const events: DetectorEvent[] = [];
  const seen = new Set<number>();
  for (const note of next) {
    seen.add(note.pitchMidi);
    const existing = prev.get(note.pitchMidi);
    if (!existing) {
      const created: TrackedPitch = {
        id: allocateId(),
        pitchMidi: note.pitchMidi,
        startMs: note.mergedStartMs,
        endMs: note.mergedEndMs,
        amplitude: note.maxAmplitude,
        matchScore: note.confidenceEma,
      };
      active.set(note.pitchMidi, created);
      events.push({ type: "note_on", note: toNote(created, now) });
    } else {
      const updated: TrackedPitch = {
        ...existing,
        endMs: note.mergedEndMs,
        amplitude: note.maxAmplitude,
        matchScore: note.confidenceEma,
      };
      active.set(note.pitchMidi, updated);
    }
  }
  for (const [midi, tracked] of prev) {
    if (seen.has(midi)) continue;
    events.push({ type: "note_off", note: toNote(tracked, now, "release") });
  }
  return { events, active };
}
