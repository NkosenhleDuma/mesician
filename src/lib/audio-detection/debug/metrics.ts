import type { DetectorEvent, FrameSummary } from "@/lib/audio-detection/detector/detector";
import type { DetectorNote } from "@/lib/audio-detection/shared/types";

export type TruthNote = {
  midi: number;
  string: number;
  fret: number;
  startMs: number;
  endMs: number;
};

export type NoteScore = {
  pitchF1: number;
  positionF1: number;
  pitchHits: number;
  positionHits: number;
  falseAccepts: number;
  abstentions: number;
  truthCount: number;
  detected: number;
  verified: number;
};

export type FrameDiagnostics = {
  conflictsBefore: number;
  conflictsAfter: number;
  activePositions: number;
  verifiedPositions: number;
  coverage: number;
  switches: number;
  budgetHits: number;
  frames: number;
};

type ScoredNote = {
  midi: number;
  startMs: number;
  endMs?: number;
  string?: number;
  fret?: number;
  verified: boolean;
};

function settled(events: readonly DetectorEvent[]): ScoredNote[] {
  const byId = new Map<string, DetectorNote>();
  const order: string[] = [];
  for (const event of events) {
    if (event.type === "chord" || event.type === "detector_discontinuity") continue;
    if (event.type === "note_on") {
      order.push(event.note.id);
      byId.set(event.note.id, event.note);
      continue;
    }
    const prev = byId.get(event.note.id);
    byId.set(event.note.id, { ...(prev ?? event.note), ...event.note, startMs: prev?.startMs ?? event.note.startMs });
  }
  return order.map((id) => {
    const note = byId.get(id);
    if (!note) return { midi: 0, startMs: 0, verified: false };
    return {
      midi: note.pitchMidi,
      startMs: note.startMs,
      endMs: note.endMs,
      string: note.position?.string,
      fret: note.position?.fret,
      verified: note.positionStatus === "verified",
    };
  });
}

function f1(hits: number, predicted: number, truth: number): number {
  if (hits === 0) return predicted === 0 && truth === 0 ? 1 : 0;
  const precision = hits / Math.max(1, predicted);
  const recall = hits / Math.max(1, truth);
  return (2 * precision * recall) / Math.max(1e-12, precision + recall);
}

/** Greedy match on MIDI and onset. Position hits require a verified string and fret. */
export function scoreNotes(truth: readonly TruthNote[], events: readonly DetectorEvent[], windowMs = 80): NoteScore {
  const notes = settled(events);
  const used = new Set<number>();
  let pitchHits = 0;
  let positionHits = 0;
  let falseAccepts = 0;
  let abstentions = 0;
  for (const row of truth) {
    let found = -1;
    let best = windowMs + 1;
    for (let index = 0; index < notes.length; index++) {
      if (used.has(index)) continue;
      const note = notes[index];
      if (note.midi !== row.midi) continue;
      const delta = Math.abs(note.startMs - row.startMs);
      if (delta > windowMs || delta >= best) continue;
      best = delta;
      found = index;
    }
    if (found < 0) continue;
    used.add(found);
    pitchHits += 1;
    const note = notes[found];
    if (!note.verified || note.string == null || note.fret == null) {
      abstentions += 1;
      continue;
    }
    if (note.string === row.string && note.fret === row.fret) positionHits += 1;
    else falseAccepts += 1;
  }
  const detected = notes.length;
  const verified = notes.filter((note) => note.verified).length;
  return {
    pitchF1: f1(pitchHits, detected, truth.length),
    positionF1: f1(positionHits, verified, truth.length),
    pitchHits,
    positionHits,
    falseAccepts,
    abstentions,
    truthCount: truth.length,
    detected,
    verified,
  };
}

/** Verified notes on one string whose times overlap. */
export function sameStringOverlaps(events: readonly DetectorEvent[]): number {
  const notes = settled(events).filter((note) => note.verified && note.string != null);
  let violations = 0;
  for (let left = 0; left < notes.length; left++) {
    for (let right = left + 1; right < notes.length; right++) {
      const a = notes[left];
      const b = notes[right];
      if (a.string !== b.string) continue;
      const aEnd = a.endMs ?? a.startMs + 1;
      const bEnd = b.endMs ?? b.startMs + 1;
      if (a.startMs < bEnd && b.startMs < aEnd) violations += 1;
    }
  }
  return violations;
}

/** Fret changes during a labelled sustain, per active-string-second. */
export function falseSwitches(events: readonly DetectorEvent[], sustains: readonly TruthNote[]): { switches: number; activeStringSeconds: number; perSecond: number } {
  const notes = settled(events);
  let switches = 0;
  let activeMs = 0;
  for (const row of sustains) {
    activeMs += Math.max(0, row.endMs - row.startMs);
    const onString = notes
      .filter((note) => note.string === row.string && note.startMs >= row.startMs - 40 && note.startMs <= row.endMs + 40)
      .sort((a, b) => a.startMs - b.startMs);
    for (let index = 1; index < onString.length; index++) {
      if (onString[index].fret !== onString[index - 1].fret) switches += 1;
    }
  }
  const activeStringSeconds = activeMs / 1000;
  return { switches, activeStringSeconds, perSecond: activeStringSeconds > 0 ? switches / activeStringSeconds : 0 };
}

export function frameDiagnostics(summaries: readonly FrameSummary[]): FrameDiagnostics {
  let conflictsBefore = 0;
  let conflictsAfter = 0;
  let activePositions = 0;
  let verifiedPositions = 0;
  let switches = 0;
  let budgetHits = 0;
  const lastFret = new Map<number, number | null>();
  for (const summary of summaries) {
    if (summary.searchIncomplete) budgetHits += 1;
    const raw = new Map<number, number>();
    for (const position of summary.positions) {
      if (position.state === "rejected") continue;
      const string = Number(position.key.split(":")[0]);
      if (!Number.isFinite(string)) continue;
      raw.set(string, (raw.get(string) ?? 0) + 1);
    }
    for (const count of raw.values()) {
      if (count > 1) conflictsBefore += 1;
    }
    const tracked = new Map<number, number>();
    for (const row of summary.tracked ?? []) {
      if (row.fret == null || row.phase === "idle") continue;
      tracked.set(row.string, (tracked.get(row.string) ?? 0) + 1);
      activePositions += 1;
      if (!row.provisional && row.phase === "active") verifiedPositions += 1;
      const previous = lastFret.get(row.string);
      if (previous != null && previous !== row.fret) switches += 1;
      lastFret.set(row.string, row.fret);
    }
    for (const count of tracked.values()) {
      if (count > 1) conflictsAfter += 1;
    }
  }
  return {
    conflictsBefore,
    conflictsAfter,
    activePositions,
    verifiedPositions,
    coverage: activePositions > 0 ? verifiedPositions / activePositions : 0,
    switches,
    budgetHits,
    frames: summaries.length,
  };
}

export {
  aggregateChordScores,
  chordObjective,
  emptySplitScore,
  EVALUATION_SPEC,
  HOP_BUDGET_MS,
  scoreChordClip,
} from "./chord-metrics";
