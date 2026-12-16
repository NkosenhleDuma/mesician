import { DetectionEngine, type EngineSinks } from "@/lib/audio-detection/nnls/engine";
import { createTsSolver } from "@/lib/audio-detection/nnls/solver-ts";
import type { DetectorEvent } from "@/lib/audio-detection/detector/detector";
import {
  DEFAULT_CALIBRATION_CONFIG,
  DEFAULT_FEATURE_CONFIG,
  LEGACY_DETECTOR_CONFIG,
  mergeDetectorConfig,
  stabilisedDetectorConfig,
  type DetectorConfig,
  type FeatureConfig,
} from "@/lib/audio-detection/shared/config";
import type { DetectorNote } from "@/lib/audio-detection/shared/types";
import { defaultProfileStrings, midiAt, STANDARD_OPEN_MIDI } from "@/lib/audio-detection/shared/tuning";
import {
  synthDictionary,
  synthRecording,
  type SynthNoteSpec,
  type SynthTruth,
} from "../../../../scripts/nnls/synth-guitar";
import { falseSwitches, sameStringOverlaps, scoreNotes, type NoteScore } from "./metrics";

const SR = 22050;

const profile = {
  strings: defaultProfileStrings(STANDARD_OPEN_MIDI, 0).map((row) => (row.string === 6 ? { ...row, maxFret: 5 } : row)),
  referenceA4Hz: 440,
};

const sustain: SynthNoteSpec[] = [
  { string: 6, fret: 0, startSec: 0.12, durSec: 0.7, velocity: 0.4 },
  { string: 4, fret: 0, startSec: 0.12, durSec: 0.7, velocity: 0.35 },
];

const unison: SynthNoteSpec[] = [
  { string: 6, fret: 5, startSec: 0.12, durSec: 0.45, velocity: 0.4 },
  { string: 5, fret: 0, startSec: 0.12, durSec: 0.45, velocity: 0.4 },
];

const wrongString: SynthNoteSpec[] = [{ string: 5, fret: 0, startSec: 0.12, durSec: 0.4, velocity: 0.4 }];

const playedOther: SynthNoteSpec[] = [{ string: 6, fret: 5, startSec: 0.12, durSec: 0.4, velocity: 0.4 }];

const reattack: SynthNoteSpec[] = [
  { string: 1, fret: 0, startSec: 0.1, durSec: 0.28, velocity: 0.4 },
  { string: 1, fret: 0, startSec: 0.42, durSec: 0.28, velocity: 0.45 },
];

export type BenchArm = {
  pitchF1: number;
  positionF1: number;
  pitchHits: number;
  detected: number;
  truthCount: number;
  abstentions: number;
  overlaps: number;
  sustainSwitches: number;
  sustainSwitchRate: number;
  wrongVerified: number;
  reattackOns: number;
  clips: Record<string, NoteScore>;
};

export type StabilisationReport = {
  legacy: BenchArm;
  stabilised: BenchArm;
  ablations: Record<string, NoteScore>;
  weighting: { identityWrong: number; weightedWrong: number };
  promoteWeighting: boolean;
  stageMs: { legacyP50: number; stabilisedP50: number };
};

function runtime(base: DetectorConfig, feature: FeatureConfig = DEFAULT_FEATURE_CONFIG): DetectorConfig {
  return mergeDetectorConfig(base, {
    feature,
    solver: { backend: "ts", maxSweeps: 80, timeBudgetMs: 40 },
    tracker: { onsetBackdateMs: 280 },
  });
}

function play(notes: readonly SynthNoteSpec[], seconds: number) {
  return synthRecording(notes, seconds, profile, SR, 7, { noiseDbfs: -50 });
}

function truthOf(recording: { truth: SynthTruth[] }) {
  return recording.truth.map((row) => ({
    midi: row.midi,
    string: row.string,
    fret: row.fret,
    startMs: (row.onsetSample / SR) * 1000,
    endMs: ((row.onsetSample + row.durSec * SR) / SR) * 1000,
  }));
}

function runClip(dictionary: Awaited<ReturnType<typeof synthDictionary>>, config: DetectorConfig, pcm: Float32Array): { events: DetectorEvent[]; stage: number[] } {
  const engine = new DetectionEngine({
    dictionary,
    profile: { id: "bench", strings: profile.strings, referenceA4Hz: profile.referenceA4Hz },
    config,
    featureFingerprint: dictionary.featureFingerprint,
    solver: createTsSolver(dictionary.F, dictionary.K, () => 0),
    sourceRate: SR,
    mode: "offline",
    now: () => 0,
  });
  const events: DetectorEvent[] = [];
  const stage: number[] = [];
  const sinks: EngineSinks = {
    onEvent: (event) => events.push(event),
    onSummary: (summary) => stage.push(summary.timings.featureMs + summary.timings.solverMs + summary.timings.decodeMs),
  };
  const slice = 4096;
  for (let offset = 0; offset < pcm.length; offset += slice) {
    engine.pushChunk(
      { data: pcm.subarray(offset, Math.min(pcm.length, offset + slice)), startSample: offset, ctxFrameAtStart: offset, gap: false },
      sinks,
    );
  }
  engine.flush(sinks);
  engine.finish(sinks);
  return { events, stage };
}

function microScore(rows: NoteScore[]): NoteScore {
  const total = rows.reduce(
    (sum, row) => ({
      pitchHits: sum.pitchHits + row.pitchHits,
      positionHits: sum.positionHits + row.positionHits,
      falseAccepts: sum.falseAccepts + row.falseAccepts,
      abstentions: sum.abstentions + row.abstentions,
      truthCount: sum.truthCount + row.truthCount,
      detected: sum.detected + row.detected,
      verified: sum.verified + row.verified,
    }),
    { pitchHits: 0, positionHits: 0, falseAccepts: 0, abstentions: 0, truthCount: 0, detected: 0, verified: 0 },
  );
  const f1 = (hits: number, predicted: number, truth: number) => {
    if (hits === 0) return predicted === 0 && truth === 0 ? 1 : 0;
    const precision = hits / Math.max(1, predicted);
    const recall = hits / Math.max(1, truth);
    return (2 * precision * recall) / (precision + recall);
  };
  return {
    ...total,
    pitchF1: f1(total.pitchHits, total.detected, total.truthCount),
    positionF1: f1(total.positionHits, total.verified, total.truthCount),
  };
}

function p50(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

function ons(events: DetectorEvent[]): DetectorNote[] {
  return events.flatMap((event) => (event.type === "note_on" ? [event.note] : []));
}

function armFor(
  dictionary: Awaited<ReturnType<typeof synthDictionary>>,
  config: DetectorConfig,
  clips: {
    sustain: ReturnType<typeof play>;
    unison: ReturnType<typeof play>;
    wrong: ReturnType<typeof play>;
    other: ReturnType<typeof play>;
    attack: ReturnType<typeof play>;
    quiet: ReturnType<typeof play>;
  },
): { arm: BenchArm; stage: number[] } {
  const held = runClip(dictionary, config, clips.sustain.pcm);
  const both = runClip(dictionary, config, clips.unison.pcm);
  const wrong = runClip(dictionary, config, clips.wrong.pcm);
  const other = runClip(dictionary, config, clips.other.pcm);
  const again = runClip(dictionary, config, clips.attack.pcm);
  const quiet = runClip(dictionary, config, clips.quiet.pcm);
  const clipscores = {
    sustain: scoreNotes(truthOf(clips.sustain), held.events, 120),
    unison: scoreNotes(truthOf(clips.unison), both.events, 120),
    wrong: scoreNotes(truthOf(clips.wrong), wrong.events, 120),
    other: scoreNotes(truthOf(clips.other), other.events, 120),
    attack: scoreNotes(truthOf(clips.attack), again.events, 120),
    quiet: scoreNotes([], quiet.events, 120),
  };
  const score = microScore(Object.values(clipscores));
  const switches = falseSwitches(held.events, truthOf(clips.sustain));
  const wrongNotes = ons(wrong.events);
  const wrongVerified = wrongNotes.filter(
    (note) => note.positionStatus === "verified" && note.position && !(note.position.string === 5 && note.position.fret === 0),
  ).length;
  return {
    arm: {
      pitchF1: score.pitchF1,
      positionF1: score.positionF1,
      pitchHits: score.pitchHits,
      detected: score.detected,
      truthCount: score.truthCount,
      abstentions: score.abstentions,
      overlaps:
        sameStringOverlaps(held.events) +
        sameStringOverlaps(both.events) +
        sameStringOverlaps(wrong.events) +
        sameStringOverlaps(other.events) +
        sameStringOverlaps(again.events) +
        sameStringOverlaps(quiet.events),
      sustainSwitches: switches.switches,
      sustainSwitchRate: switches.perSecond,
      wrongVerified,
      reattackOns: ons(again.events).length,
      clips: clipscores,
    },
    stage: held.stage,
  };
}

export async function compareDetectorPresets(): Promise<StabilisationReport> {
  const identity = DEFAULT_FEATURE_CONFIG;
  const dictionary = await synthDictionary(profile, identity, DEFAULT_CALIBRATION_CONFIG, 3);
  const weightedFeature: FeatureConfig = { ...identity, weighting: "inverse-magnitude" };
  const weighted = await synthDictionary(profile, weightedFeature, DEFAULT_CALIBRATION_CONFIG, 3);
  const clips = {
    sustain: play(sustain, 1),
    unison: play(unison, 0.8),
    wrong: play(wrongString, 0.7),
    other: play(playedOther, 0.7),
    attack: play(reattack, 0.9),
    quiet: play([], 0.35),
  };
  const legacyConfig = runtime(LEGACY_DETECTOR_CONFIG);
  const stabilisedConfig = runtime(stabilisedDetectorConfig());
  const legacy = armFor(dictionary, legacyConfig, clips);
  const stabilised = armFor(dictionary, stabilisedConfig, clips);
  const ablations: Record<string, NoteScore> = {};
  const sustainTruth = truthOf(clips.sustain);
  for (const [name, config] of [
    ["constraints-off", runtime(mergeDetectorConfig(stabilisedConfig, { decoder: { constrained: false } }))],
    ["tracker-off", runtime(mergeDetectorConfig(stabilisedConfig, { tracker: { perString: false } }))],
    ["temporal-off", runtime(mergeDetectorConfig(stabilisedConfig, { solver: { temporalEnabled: false } }))],
    ["alternatives-off", runtime(mergeDetectorConfig(stabilisedConfig, { decoder: { alternatives: false } }))],
  ] as const) {
    ablations[name] = scoreNotes(sustainTruth, runClip(dictionary, config, clips.sustain.pcm).events, 120);
  }
  const weightedWrong = ons(runClip(weighted, runtime(stabilisedDetectorConfig(), weightedFeature), clips.wrong.pcm).events).filter(
    (note) => note.positionStatus === "verified" && note.position && !(note.position.string === 5 && note.position.fret === 0),
  ).length;
  const promoteWeighting = weightedWrong < stabilised.arm.wrongVerified;
  return {
    legacy: legacy.arm,
    stabilised: stabilised.arm,
    ablations,
    weighting: {
      identityWrong: stabilised.arm.wrongVerified,
      weightedWrong,
    },
    promoteWeighting,
    stageMs: { legacyP50: p50(legacy.stage), stabilisedP50: p50(stabilised.stage) },
  };
}

export function benchProfileMidi(string: 6 | 5, fret: number): number {
  return midiAt(profile, string, fret);
}
