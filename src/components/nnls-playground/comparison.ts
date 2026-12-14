import { isNoteEvent, type DetectorEvent, type FrameSummary } from "@/lib/audio-detection/detector/detector";
import { percentileOf } from "@/lib/audio-detection/nnls/benchmark";
import type { DetectorNote } from "@/lib/audio-detection/shared/types";

export type ActivationDiff = {
  perFrame: Float32Array;
  max: number;
  p99: number;
  frames: number;
};

/** Per-frame max |hA − hB| over K, plus the overall max and the 99th percentile. */
export function diffActivations(a: ArrayLike<number>, b: ArrayLike<number>, frames: number, K: number): ActivationDiff {
  const limit = Math.max(0, Math.min(frames, K > 0 ? Math.floor(a.length / K) : 0, K > 0 ? Math.floor(b.length / K) : 0));
  const perFrame = new Float32Array(limit);
  let max = 0;
  for (let frame = 0; frame < limit; frame++) {
    let frameMax = 0;
    const offset = frame * K;
    for (let col = 0; col < K; col++) {
      const delta = Math.abs(a[offset + col] - b[offset + col]);
      if (delta > frameMax) frameMax = delta;
    }
    perFrame[frame] = frameMax;
    if (frameMax > max) max = frameMax;
  }
  return { perFrame, max, p99: percentileOf(perFrame, limit, 0.99), frames: limit };
}

export type EventDiff = {
  onlyA: DetectorEvent[];
  onlyB: DetectorEvent[];
  deltasMs: number[];
  deltaP50: number;
  deltaP95: number;
};

function noteOf(event: DetectorEvent): DetectorNote | null {
  return isNoteEvent(event) ? event.note : null;
}

function startOf(event: DetectorEvent): number {
  if (event.type === "chord") return event.chord.startMs;
  if (event.type === "detector_discontinuity") return event.timeMs;
  return event.note.startMs;
}

function samePosition(a: DetectorNote, b: DetectorNote): boolean {
  const aVerified = a.positionStatus === "verified" && a.position;
  const bVerified = b.positionStatus === "verified" && b.position;
  if (!aVerified && !bVerified) return true;
  if (!aVerified || !bVerified || !a.position || !b.position) return false;
  return a.position.string === b.position.string && a.position.fret === b.position.fret;
}

function compatible(a: DetectorEvent, b: DetectorEvent): boolean {
  if (a.type !== b.type) return false;
  if (a.type === "chord" || b.type === "chord") return a.type === "chord" && b.type === "chord";
  const noteA = noteOf(a);
  const noteB = noteOf(b);
  if (!noteA || !noteB) return false;
  return noteA.pitchMidi === noteB.pitchMidi && samePosition(noteA, noteB);
}

/**
 * Match events by type, pitch, position (or both unverified), and |startMs| ≤ `windowMs`.
 * Greedy: each B event is claimed by the closest remaining A event.
 */
export function diffEvents(eventsA: readonly DetectorEvent[], eventsB: readonly DetectorEvent[], windowMs = 50): EventDiff {
  const used = new Set<number>();
  const onlyA: DetectorEvent[] = [];
  const deltasMs: number[] = [];
  for (const eventA of eventsA) {
    let best = -1;
    let bestDelta = windowMs + 1;
    for (let index = 0; index < eventsB.length; index++) {
      if (used.has(index)) continue;
      const eventB = eventsB[index];
      if (!compatible(eventA, eventB)) continue;
      const delta = Math.abs(startOf(eventA) - startOf(eventB));
      if (delta <= windowMs && delta < bestDelta) {
        best = index;
        bestDelta = delta;
      }
    }
    if (best < 0) onlyA.push(eventA);
    else {
      used.add(best);
      deltasMs.push(startOf(eventsB[best]) - startOf(eventA));
    }
  }
  const onlyB = eventsB.filter((_, index) => !used.has(index));
  const abs = Float64Array.from(deltasMs, (value) => Math.abs(value));
  return {
    onlyA,
    onlyB,
    deltasMs,
    deltaP50: percentileOf(abs, abs.length, 0.5),
    deltaP95: percentileOf(abs, abs.length, 0.95),
  };
}

export type TimingStats = {
  featureP50: number;
  featureP95: number;
  solverP50: number;
  solverP95: number;
  decodeP50: number;
  decodeP95: number;
};

export function timingStats(summaries: readonly FrameSummary[]): TimingStats {
  const n = summaries.length;
  const feature = new Float64Array(n);
  const solver = new Float64Array(n);
  const decode = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    feature[i] = summaries[i].timings.featureMs;
    solver[i] = summaries[i].timings.solverMs;
    decode[i] = summaries[i].timings.decodeMs;
  }
  return {
    featureP50: percentileOf(feature, n, 0.5),
    featureP95: percentileOf(feature, n, 0.95),
    solverP50: percentileOf(solver, n, 0.5),
    solverP95: percentileOf(solver, n, 0.95),
    decodeP50: percentileOf(decode, n, 0.5),
    decodeP95: percentileOf(decode, n, 0.95),
  };
}
