import type { DetectorEvent, FrameSummary } from "@/lib/audio-detection/detector/detector";
import { percentileOf } from "@/lib/audio-detection/nnls/benchmark";
import type { ChordEvaluationSpec, ChordSplit } from "@/lib/audio-detection/profiles/schema";
import { scoreNotes, type TruthNote } from "./metrics";

export type EvaluationSpec = ChordEvaluationSpec;

/** Hop of 512 samples at 22050 Hz. The runtime gate compares p95 frame time with this. */
export const HOP_BUDGET_MS = (512 / 22050) * 1000;

export const EVALUATION_SPEC: EvaluationSpec = {
  version: 1,
  stableDelayMs: 200,
  eventWindowMs: 80,
  weights: { positionF1: 0.55, exactVoicing: 0.25, wrongString: 0.1, stability: 0.1 },
  stabilityPerSecond: 5,
  gates: {
    positionF1Gain: 0.02,
    exactVoicingGain: 0.05,
    nonInferior: 0.01,
    switchTolerance: 0.2,
    p95Ms: HOP_BUDGET_MS,
    acquisitionMs: 300,
  },
};

export type ChordLabel = {
  split: ChordSplit;
  kind: "chord" | "events";
  positions: Array<{ string: number; fret: number; midi: number }>;
  silentStrings: number[];
  onsetSample: number;
  stableStartSample: number;
  stableEndSample: number;
  sampleRate: number;
  hop: number;
  analysisRate: number;
  /** String 6 → 1. */
  openMidi: number[];
  events?: TruthNote[];
};

export type ChordClipScore = {
  frames: number;
  stableFrames: number;
  tp: number;
  fp: number;
  fn: number;
  positionF1: number;
  precision: number;
  recall: number;
  exactVoicing: number;
  consolidated: string[];
  consolidatedExact: boolean;
  wrongString: number;
  expectedOpportunities: number;
  switches: number;
  stableSeconds: number;
  switchesPerSec: number;
  coverage: number;
  multiFretFrames: number;
  acquired: boolean;
  acquisitionMs: number | null;
  pitchF1: number;
  pitchRecall: number;
  eventPitchF1: number;
  eventPositionF1: number;
  eventRecall: number;
  p95Ms: number;
  invalid: boolean;
};

export type SplitScore = {
  clips: number;
  positionF1: number;
  exactVoicing: number;
  consolidatedRate: number;
  precision: number;
  recall: number;
  coverage: number;
  wrongStringRate: number;
  wrongString: number;
  expectedOpportunities: number;
  switches: number;
  switchesPerSec: number;
  pitchF1: number;
  eventPitchF1: number;
  eventPositionF1: number;
  eventRecall: number;
  acquisitionMs: number | null;
  acquiredClips: number;
  missedClips: number;
  multiFretFrames: number;
  p95Ms: number;
  invalid: boolean;
};

export function emptySplitScore(): SplitScore {
  return {
    clips: 0,
    positionF1: 0,
    exactVoicing: 0,
    consolidatedRate: 0,
    precision: 0,
    recall: 0,
    coverage: 0,
    wrongStringRate: 0,
    wrongString: 0,
    expectedOpportunities: 0,
    switches: 0,
    switchesPerSec: 0,
    pitchF1: 0,
    eventPitchF1: 0,
    eventPositionF1: 0,
    eventRecall: 0,
    acquisitionMs: null,
    acquiredClips: 0,
    missedClips: 0,
    multiFretFrames: 0,
    p95Ms: 0,
    invalid: false,
  };
}

function ratio(numerator: number, denominator: number, empty: number): number {
  if (denominator === 0) return empty;
  return numerator / denominator;
}

function f1Of(tp: number, fp: number, fn: number): number {
  if (tp === 0 && fp === 0 && fn === 0) return 1;
  const precision = tp / Math.max(1, tp + fp);
  const recall = tp / Math.max(1, tp + fn);
  if (precision + recall === 0) return 0;
  return (2 * precision * recall) / (precision + recall);
}

function midiOf(openMidi: number[], string: number, fret: number): number {
  const open = openMidi[6 - string];
  if (open == null || !Number.isFinite(open) || !Number.isFinite(fret)) return Number.NaN;
  return open + fret;
}

function positionKey(string: number, fret: number): string {
  return `${string}:${fret}`;
}

function sortKeys(keys: string[]): string[] {
  return [...keys].sort((left, right) => {
    const [leftString, leftFret] = left.split(":").map(Number);
    const [rightString, rightFret] = right.split(":").map(Number);
    return rightString - leftString || leftFret - rightFret;
  });
}

function verifiedRows(summary: FrameSummary): Array<{ string: number; fret: number }> {
  const rows: Array<{ string: number; fret: number }> = [];
  for (const row of summary.tracked ?? []) {
    if (row.fret == null || row.provisional) continue;
    if (row.phase !== "active" && row.phase !== "releasing") continue;
    rows.push({ string: row.string, fret: row.fret });
  }
  return rows;
}

function multiFret(rows: Array<{ string: number; fret: number }>): boolean {
  const frets = new Map<number, Set<number>>();
  for (const row of rows) {
    const set = frets.get(row.string) ?? new Set<number>();
    set.add(row.fret);
    frets.set(row.string, set);
    if (set.size > 1) return true;
  }
  return false;
}

function finiteSummary(summary: FrameSummary): boolean {
  if (summary.solverStatus === "invalid") return false;
  if (!Number.isFinite(summary.timeMs) || !Number.isFinite(summary.objective) || !Number.isFinite(summary.kkt)) return false;
  return Number.isFinite(summary.timings.featureMs) && Number.isFinite(summary.timings.solverMs) && Number.isFinite(summary.timings.decodeMs);
}

export function scoreChordClip(
  summaries: readonly FrameSummary[],
  events: readonly DetectorEvent[],
  label: ChordLabel,
  spec: EvaluationSpec = EVALUATION_SPEC,
): ChordClipScore {
  const invalidInput = !(label.sampleRate > 0) || label.openMidi.length !== 6;
  const startMs = (label.stableStartSample / label.sampleRate) * 1000;
  const endMs = (label.stableEndSample / label.sampleRate) * 1000;
  const onsetMs = (label.onsetSample / label.sampleRate) * 1000;
  const stable = summaries.filter((summary) => summary.timeMs >= startMs - 1e-6 && summary.timeMs <= endMs + 1e-6);
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let exactFrames = 0;
  let wrongString = 0;
  let opportunities = 0;
  let coverageSum = 0;
  let multiFretFrames = 0;
  let invalid = invalidInput;
  const lastFret = new Map<number, number>();
  let switches = 0;
  const setCounts = new Map<string, { n: number; keys: string[] }>();
  const expectedKeys = sortKeys(label.positions.map((position) => positionKey(position.string, position.fret)));
  const expectedId = expectedKeys.join("|");

  for (const summary of summaries) {
    if (!finiteSummary(summary)) invalid = true;
    const rows = verifiedRows(summary);
    if (multiFret(rows)) multiFretFrames += 1;
  }

  for (const summary of stable) {
    const rows = verifiedRows(summary);
    const detectedKeys = sortKeys([...new Set(rows.map((row) => positionKey(row.string, row.fret)))]);
    const detectedSet = new Set(detectedKeys);
    const expectedSet = new Set(expectedKeys);
    let frameTp = 0;
    const unmatchedExpected = [];
    for (const position of label.positions) {
      const key = positionKey(position.string, position.fret);
      if (detectedSet.has(key)) frameTp += 1;
      else unmatchedExpected.push(position);
    }
    const unmatchedDetected = [];
    for (const key of detectedKeys) {
      if (expectedSet.has(key)) continue;
      const [string, fret] = key.split(":").map(Number);
      unmatchedDetected.push({ string, fret, midi: midiOf(label.openMidi, string, fret) });
    }
    const used = new Set<number>();
    let frameWrong = 0;
    for (const detected of unmatchedDetected) {
      if (!Number.isFinite(detected.midi)) invalid = true;
      const index = unmatchedExpected.findIndex((position, positionIndex) => {
        return !used.has(positionIndex) && position.midi === detected.midi && positionKey(position.string, position.fret) !== positionKey(detected.string, detected.fret);
      });
      if (index < 0) continue;
      used.add(index);
      frameWrong += 1;
    }
    frameWrong = Math.min(frameWrong, label.positions.length);
    const frameFp = unmatchedDetected.length;
    const frameFn = unmatchedExpected.length;
    tp += frameTp;
    fp += frameFp;
    fn += frameFn;
    wrongString += frameWrong;
    opportunities += label.positions.length;
    if (frameFp === 0 && frameFn === 0) exactFrames += 1;
    const covered = label.positions.length === 0 ? (detectedKeys.length === 0 ? 1 : 0) : frameTp / label.positions.length;
    coverageSum += covered;
    const seen = new Set<number>();
    for (const row of rows) {
      if (seen.has(row.string)) continue;
      seen.add(row.string);
      const previous = lastFret.get(row.string);
      if (previous != null && previous !== row.fret) switches += 1;
      lastFret.set(row.string, row.fret);
    }
    const id = detectedKeys.join("|");
    const bucket = setCounts.get(id) ?? { n: 0, keys: detectedKeys };
    bucket.n += 1;
    setCounts.set(id, bucket);
  }

  let consolidated: string[] = [];
  let bestCount = -1;
  for (const summary of stable) {
    const keys = sortKeys([...new Set(verifiedRows(summary).map((row) => positionKey(row.string, row.fret)))]);
    const count = setCounts.get(keys.join("|"))?.n ?? 0;
    if (count > bestCount) {
      bestCount = count;
      consolidated = keys;
    }
  }

  let acquired = false;
  let acquisitionMs: number | null = null;
  for (const summary of summaries) {
    if (summary.timeMs + 1e-6 < onsetMs) continue;
    const keys = sortKeys([...new Set(verifiedRows(summary).map((row) => positionKey(row.string, row.fret)))]);
    if (keys.join("|") !== expectedId) continue;
    acquired = true;
    acquisitionMs = summary.timeMs - onsetMs;
    break;
  }

  const timings = stable.map((summary) => summary.timings.featureMs + summary.timings.solverMs + summary.timings.decodeMs);
  const p95Ms = timings.length > 0 ? percentileOf(timings, timings.length, 0.95) : 0;
  const stableSeconds = Math.max(0, (label.stableEndSample - label.stableStartSample) / label.sampleRate);
  const truth: TruthNote[] =
    label.events ??
    label.positions.map((position) => ({
      midi: position.midi,
      string: position.string,
      fret: position.fret,
      startMs: onsetMs,
      endMs: endMs,
    }));
  const notes = scoreNotes(truth, events, spec.eventWindowMs);
  const eventRecall = notes.truthCount === 0 ? (notes.detected === 0 ? 1 : 0) : notes.pitchHits / notes.truthCount;
  const stableFrames = stable.length;
  return {
    frames: summaries.length,
    stableFrames,
    tp,
    fp,
    fn,
    positionF1: f1Of(tp, fp, fn),
    precision: ratio(tp, tp + fp, 1),
    recall: ratio(tp, tp + fn, 1),
    exactVoicing: stableFrames > 0 ? exactFrames / stableFrames : 0,
    consolidated,
    consolidatedExact: consolidated.join("|") === expectedId && stableFrames > 0,
    wrongString,
    expectedOpportunities: opportunities,
    switches,
    stableSeconds,
    switchesPerSec: stableSeconds > 0 ? switches / stableSeconds : 0,
    coverage: stableFrames > 0 ? coverageSum / stableFrames : 0,
    multiFretFrames,
    acquired,
    acquisitionMs,
    pitchF1: notes.pitchF1,
    pitchRecall: eventRecall,
    eventPitchF1: notes.pitchF1,
    eventPositionF1: notes.positionF1,
    eventRecall,
    p95Ms,
    invalid,
  };
}

function mean(values: number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

export function aggregateChordScores(clips: readonly ChordClipScore[]): SplitScore {
  if (clips.length === 0) return emptySplitScore();
  const opportunities = clips.reduce((sum, clip) => sum + clip.expectedOpportunities, 0);
  const wrongString = clips.reduce((sum, clip) => sum + clip.wrongString, 0);
  const switches = clips.reduce((sum, clip) => sum + clip.switches, 0);
  const seconds = clips.reduce((sum, clip) => sum + clip.stableSeconds, 0);
  const acquired = clips.filter((clip) => clip.acquired && clip.acquisitionMs != null);
  const missed = clips.length - acquired.length;
  return {
    clips: clips.length,
    positionF1: mean(clips.map((clip) => clip.positionF1)),
    exactVoicing: mean(clips.map((clip) => clip.exactVoicing)),
    consolidatedRate: mean(clips.map((clip) => (clip.consolidatedExact ? 1 : 0))),
    precision: mean(clips.map((clip) => clip.precision)),
    recall: mean(clips.map((clip) => clip.recall)),
    coverage: mean(clips.map((clip) => clip.coverage)),
    wrongStringRate: opportunities > 0 ? wrongString / opportunities : 0,
    wrongString,
    expectedOpportunities: opportunities,
    switches,
    switchesPerSec: seconds > 0 ? switches / seconds : 0,
    pitchF1: mean(clips.map((clip) => clip.pitchF1)),
    eventPitchF1: mean(clips.map((clip) => clip.eventPitchF1)),
    eventPositionF1: mean(clips.map((clip) => clip.eventPositionF1)),
    eventRecall: mean(clips.map((clip) => clip.eventRecall)),
    acquisitionMs: missed === 0 ? mean(acquired.map((clip) => clip.acquisitionMs ?? 0)) : null,
    acquiredClips: acquired.length,
    missedClips: missed,
    multiFretFrames: clips.reduce((sum, clip) => sum + clip.multiFretFrames, 0),
    p95Ms: Math.max(...clips.map((clip) => clip.p95Ms)),
    invalid: clips.some((clip) => clip.invalid),
  };
}

export function chordObjective(score: SplitScore, spec: EvaluationSpec = EVALUATION_SPEC): number {
  const stability = 1 - Math.min(1, score.switchesPerSec / spec.stabilityPerSecond);
  const wrong = 1 - Math.min(1, Math.max(0, score.wrongStringRate));
  return (
    spec.weights.positionF1 * score.positionF1 +
    spec.weights.exactVoicing * score.exactVoicing +
    spec.weights.wrongString * wrong +
    spec.weights.stability * stability
  );
}
