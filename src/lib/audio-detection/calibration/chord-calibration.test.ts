import { describe, expect, it } from "vitest";
import { catalogueFor, chartWindow, displayFrets, optimisationShapeCount } from "@/lib/audio-detection/calibration/chord-catalogue";
import { replayLabelledClips } from "@/lib/audio-detection/calibration/chord-replay";
import { gateReport, profileSavePolicy } from "@/lib/audio-detection/calibration/chord-gates";
import { optimiseChordRun, runDevelopmentSearch } from "@/lib/audio-detection/calibration/chord-optimise";
import {
  assertDependencies,
  assertLocked,
  assertSearchAccess,
  freezeFinalist,
  generateCandidates,
  searchKey,
} from "@/lib/audio-detection/calibration/chord-search";
import {
  assessTake,
  canEnterPhase,
  dropExerciseScores,
  labelForTake,
  phaseComplete,
  resolveQuality,
  samePcmAsOtherPass,
  takeSplit,
} from "@/lib/audio-detection/calibration/chord-session";
import { aggregateChordScores, chordObjective, EVALUATION_SPEC, scoreChordClip, type SplitScore } from "@/lib/audio-detection/debug/chord-metrics";
import type { DetectorEvent, FrameSummary } from "@/lib/audio-detection/detector/detector";
import type { ChordExercise, ChordRuntimeSample, ChordTakeRecord } from "@/lib/audio-detection/profiles/schema";
import { LEGACY_DETECTOR_CONFIG, mergeDetectorConfig } from "@/lib/audio-detection/shared/config";
import { defaultProfileStrings, midiAt, STANDARD_OPEN_MIDI } from "@/lib/audio-detection/shared/tuning";
import type { StringNumber } from "@/lib/audio-detection/shared/types";

const OPEN = [40, 45, 50, 55, 59, 64];

function strings(maxFret: number, shift = 0) {
  return defaultProfileStrings(STANDARD_OPEN_MIDI.map((midi) => midi + shift), maxFret);
}

function frame(timeMs: number, tracked: Array<{ string: number; fret: number; provisional?: boolean }>, objective = 1): FrameSummary {
  return {
    frameIndex: Math.round(timeMs),
    timeMs,
    gapBefore: false,
    rms: 0.1,
    solverStatus: "ok",
    iterations: 1,
    converged: true,
    kkt: 0.0001,
    objective,
    relativeResidual: 0.1,
    gated: false,
    positions: [],
    pitches: [],
    timings: { featureMs: 1, solverMs: 1, decodeMs: 1 },
    tracked: tracked.map((row) => ({
      string: row.string,
      fret: row.fret,
      phase: "active" as const,
      provisional: row.provisional ?? false,
    })),
  };
}

function label(positions: Array<{ string: number; fret: number; midi: number }>, extra?: Partial<Parameters<typeof scoreChordClip>[2]>) {
  return {
    split: "development" as const,
    kind: "chord" as const,
    positions,
    silentStrings: [],
    onsetSample: 0,
    stableStartSample: 0,
    stableEndSample: 1000,
    sampleRate: 1000,
    hop: 512,
    analysisRate: 22050,
    openMidi: OPEN,
    ...extra,
  };
}

function note(id: string, midi: number, string: number, fret: number, startMs: number): DetectorEvent {
  return {
    type: "note_on",
    note: {
      id,
      pitchMidi: midi,
      startMs,
      source: "nnls",
      positionStatus: "verified",
      position: { string: string as StringNumber, fret, pitchMidi: midi },
      emittedAtMs: 0,
    },
  };
}

function split(overrides: Partial<SplitScore> = {}): SplitScore {
  return {
    clips: 4,
    positionF1: 0.8,
    exactVoicing: 0.5,
    consolidatedRate: 0.5,
    precision: 0.8,
    recall: 0.8,
    coverage: 0.8,
    wrongStringRate: 0.02,
    wrongString: 1,
    expectedOpportunities: 40,
    switches: 1,
    switchesPerSec: 0.2,
    pitchF1: 0.9,
    eventPitchF1: 0.9,
    eventPositionF1: 0.9,
    eventRecall: 0.9,
    acquisitionMs: 180,
    acquiredClips: 4,
    missedClips: 0,
    multiFretFrames: 0,
    p95Ms: 8,
    invalid: false,
    ...overrides,
  };
}

const runtime: ChordRuntimeSample[] = [
  { label: "desktop", userAgent: "desk", p95Ms: 8, acquisitionMs: 180, at: "t" },
  { label: "low-power", userAgent: "phone", p95Ms: 12, acquisitionMs: 220, at: "t" },
];

function pair(baseline: Partial<SplitScore> = {}, candidate: Partial<SplitScore> = {}) {
  return { baseline: split(baseline), candidate: split({ positionF1: 0.83, ...candidate }) };
}

describe("chord catalogue", () => {
  it("keeps the twelve optimisation shapes and drops frets the guitar cannot play", () => {
    expect(optimisationShapeCount()).toBe(12);
    for (const frets of [21, 22, 24]) {
      const built = catalogueFor(strings(frets));
      expect(built.omitted).toEqual([]);
      expect(built.exercises.filter((exercise) => exercise.role === "optimisation")).toHaveLength(12);
    }
    const short = catalogueFor(strings(12));
    expect(short.omitted.map((shape) => shape.id).sort()).toEqual(["am-triad", "e5-unison-upper", "upper-triad"]);
    const replaced = catalogueFor(strings(12), ["am-triad"]);
    const clamped = replaced.exercises.find((exercise) => exercise.id === "am-triad-clamped");
    expect(clamped).toBeDefined();
    expect(Math.max(...(clamped?.positions.map((position) => position.fret) ?? []))).toBeLessThanOrEqual(12);
    expect(replaced.omitted.some((shape) => shape.id === "am-triad")).toBe(false);
  });

  it("treats open strings as sounding notes and keeps unisons on two strings", () => {
    const built = catalogueFor(strings(22));
    const profile = { strings: strings(22) };
    expect(built.exercises.every((exercise) => exercise.positions.length + exercise.silentStrings.length === 6)).toBe(true);
    expect(built.exercises.every((exercise) => exercise.positions.length <= 6)).toBe(true);
    const major = built.exercises.find((exercise) => exercise.id === "e-major");
    expect(major?.silentStrings).toEqual([]);
    expect(major?.positions.some((position) => position.fret === 0)).toBe(true);
    expect(displayFrets(major!)).toEqual([0, 2, 2, 1, 0, 0]);
    expect(chartWindow(displayFrets(major!))).toEqual({ firstFret: 1, span: 4, showNut: true });
    const fMajor = built.exercises.find((exercise) => exercise.id === "f-major");
    expect(chartWindow(displayFrets(fMajor!))).toEqual({ firstFret: 1, span: 4, showNut: true });
    const barre = built.exercises.find((exercise) => exercise.id === "c-barre");
    expect(chartWindow(displayFrets(barre!))).toEqual({ firstFret: 8, span: 4, showNut: false });
    expect(chartWindow([0, "x", "x", "x", "x", "x"])).toEqual({ firstFret: 1, span: 4, showNut: true });
    expect(chartWindow(["x", "x", "x", "x", 17, 12])).toEqual({ firstFret: 12, span: 6, showNut: false });
    const power = built.exercises.find((exercise) => exercise.id === "e5");
    expect(power?.silentStrings).toEqual([3, 2, 1]);
    const unison = built.exercises.find((exercise) => exercise.id === "e4-unison");
    expect(chartWindow(displayFrets(unison!))).toEqual({ firstFret: 1, span: 5, showNut: true });
    const midis = unison?.positions.map((position) => midiAt(profile, position.string, position.fret)) ?? [];
    expect(unison?.positions).toHaveLength(2);
    expect(new Set(midis).size).toBe(1);
    expect(() => catalogueFor(strings(22).slice(0, 5))).toThrow(/six strings/);
  });

  it("follows the guitar tuning when it labels a shape", () => {
    const tuned = strings(22, 2);
    const exercise = catalogueFor(tuned).exercises.find((item) => item.id === "e-major");
    const take = fakeTake(exercise!, 1, "h");
    const labelled = labelForTake(take, tuned, { hop: 512, analysisRate: 22050 });
    expect(labelled.positions.find((position) => position.string === 6 && position.fret === 0)?.midi).toBe(42);
  });
});

describe("chord session", () => {
  const exercises = catalogueFor(strings(22)).exercises;

  it("requires a finished pass before the next one and keeps retakes local", () => {
    const pass1 = exercises.filter((exercise) => exercise.role === "optimisation").map((exercise) => fakeTake(exercise, 1, exercise.id));
    expect(phaseComplete("pass1", exercises, pass1.slice(0, -1))).toBe(false);
    expect(canEnterPhase("pass2", exercises, pass1.slice(0, -1))).toBe(false);
    expect(phaseComplete("pass1", exercises, pass1)).toBe(true);
    expect(canEnterPhase("pass2", exercises, pass1)).toBe(true);
    expect(canEnterPhase("heldout", exercises, pass1)).toBe(false);
    expect(takeSplit("optimisation", 1)).toBe("development");
    expect(takeSplit("optimisation", 2)).toBe("repeat_validation");
    expect(takeSplit("unseen", null)).toBe("unseen_validation");
    expect(takeSplit("regression", null)).toBe("regression");
    expect(samePcmAsOtherPass([...pass1, fakeTake(exercises[0]!, 2, exercises[0]!.id)], exercises[0]!.id, exercises[0]!.id, 1)).toBe(true);
    expect(resolveQuality("rejected", "accept")).toBe("rejected");
    expect(resolveQuality("confirmed", "suspect")).toBe("suspect");
    expect(resolveQuality("confirmed", "accept")).toBe("confirmed");
    expect(dropExerciseScores({ e1: 1, "e1:pass": 2, e2: 3 }, "e1")).toEqual({ e2: 3 });
  });

  it("rejects clipped or short audio and keeps a held note", () => {
    const rate = 22050;
    const held = new Int16Array(rate * 2);
    for (let index = 8000; index < 30000; index++) held[index] = 6000;
    const ok = assessTake(held, rate, 1);
    expect(ok.quality).toBe("confirmed");
    expect(ok.stableStartSample - ok.onsetSample).toBe(Math.round(0.2 * rate));
    const clipped = held.slice();
    clipped[9000] = 32767;
    expect(assessTake(clipped, rate, 1).flags).toContain("clipped");
    expect(assessTake(new Int16Array(10), rate, 1).quality).toBe("rejected");
    const twice = new Int16Array(rate * 2);
    for (let index = 4000; index < 8000; index++) twice[index] = 6000;
    for (let index = 14000; index < 20000; index++) twice[index] = 6000;
    expect(assessTake(twice, rate, 1).flags).toContain("multiple-attacks");
    expect(assessTake(twice, rate, 2).quality).toBe("confirmed");
    const strum = new Int16Array(rate * 2);
    const spike = Math.round(rate * 0.02);
    for (let hit = 0; hit < 6; hit++) {
      const start = 4000 + hit * spike;
      for (let index = start; index < start + 80; index++) strum[index] = 6000;
    }
    const strummed = assessTake(strum, rate, 1);
    expect(strummed.flags).not.toContain("multiple-attacks");
    expect(strummed.quality).toBe("confirmed");
  });
});

describe("chord metrics", () => {
  const both = [
    { string: 6, fret: 0, midi: 40 },
    { string: 4, fret: 0, midi: 50 },
  ];
  const rows = [
    { string: 6, fret: 0 },
    { string: 4, fret: 0 },
  ];

  it("scores exact, missing, wrong-fret, wrong-string, unison, silence, ambiguity, flicker and gaps", () => {
    const exact = scoreChordClip([frame(100, rows), frame(400, rows)], [], label(both));
    expect(exact.positionF1).toBe(1);
    expect(exact.exactVoicing).toBe(1);
    expect(exact.consolidatedExact).toBe(true);
    expect(exact.wrongString).toBe(0);

    const missing = scoreChordClip([frame(100, [rows[0]!])], [], label(both));
    expect(missing.precision).toBe(1);
    expect(missing.recall).toBe(0.5);
    expect(missing.exactVoicing).toBe(0);

    const wrongFret = scoreChordClip([frame(100, [{ string: 6, fret: 3 }])], [], label([{ string: 6, fret: 0, midi: 40 }]));
    expect(wrongFret.tp).toBe(0);
    expect(wrongFret.wrongString).toBe(0);

    const wrongString = scoreChordClip(
      [frame(100, [{ string: 5, fret: 0 }])],
      [],
      label([{ string: 6, fret: 5, midi: 45 }]),
    );
    expect(wrongString.wrongString).toBe(1);
    expect(wrongString.exactVoicing).toBe(0);

    const unison = scoreChordClip(
      [frame(100, [{ string: 6, fret: 5 }, { string: 5, fret: 0 }])],
      [],
      label([
        { string: 6, fret: 5, midi: 45 },
        { string: 5, fret: 0, midi: 45 },
      ]),
    );
    expect(unison.exactVoicing).toBe(1);
    expect(unison.wrongString).toBe(0);
    const halfUnison = scoreChordClip(
      [frame(100, [{ string: 6, fret: 5 }])],
      [],
      label([
        { string: 6, fret: 5, midi: 45 },
        { string: 5, fret: 0, midi: 45 },
      ]),
    );
    expect(halfUnison.recall).toBe(0.5);
    expect(halfUnison.wrongString).toBe(0);

    const silence = scoreChordClip([frame(100, [])], [], label([]));
    expect(silence.positionF1).toBe(1);
    expect(silence.exactVoicing).toBe(1);
    const missedChord = scoreChordClip([frame(100, [])], [], label(both));
    expect(missedChord.positionF1).toBe(0);
    expect(chordObjective(aggregateChordScores([missedChord]))).toBeLessThan(chordObjective(aggregateChordScores([exact])));

    const ambiguous = scoreChordClip([frame(100, [{ string: 6, fret: 0, provisional: true }])], [], label([{ string: 6, fret: 0, midi: 40 }]));
    expect(ambiguous.recall).toBe(0);
    expect(ambiguous.exactVoicing).toBe(0);

    const flicker = scoreChordClip(
      [frame(0, [{ string: 6, fret: 0 }]), frame(10, [{ string: 6, fret: 1 }]), frame(20, [{ string: 6, fret: 0 }]), frame(30, [{ string: 6, fret: 1 }])],
      [],
      label([{ string: 6, fret: 0, midi: 40 }]),
    );
    expect(flicker.switches).toBe(3);
    expect(flicker.exactVoicing).toBe(0.5);

    const gap = scoreChordClip(
      [frame(0, [{ string: 6, fret: 0 }]), frame(10, []), frame(20, [{ string: 6, fret: 0 }])],
      [],
      label([{ string: 6, fret: 0, midi: 40 }]),
    );
    expect(gap.switches).toBe(0);
    expect(gap.recall).toBeCloseTo(2 / 3);

    const delayed = scoreChordClip(
      [frame(-500, [{ string: 6, fret: 3 }]), frame(100, rows)],
      [],
      label(both, { stableStartSample: 0, stableEndSample: 1000 }),
    );
    expect(delayed.positionF1).toBe(1);

    const acquired = scoreChordClip([frame(100, rows), frame(250, rows)], [], label(both, { stableStartSample: 200 }));
    expect(acquired.acquisitionMs).toBe(100);
    expect(acquired.stableFrames).toBe(1);

    const doubled = scoreChordClip(
      [frame(100, [{ string: 6, fret: 0 }, { string: 6, fret: 3 }])],
      [],
      label([{ string: 6, fret: 0, midi: 40 }]),
    );
    expect(doubled.multiFretFrames).toBe(1);

    const broken = scoreChordClip([frame(100, rows, Number.NaN)], [], label(both));
    expect(broken.invalid).toBe(true);
  });

  it("matches repeated notes inside the fixed event window", () => {
    const scored = scoreChordClip(
      [frame(100, [{ string: 1, fret: 0 }])],
      [note("a", 64, 1, 0, 0), note("b", 64, 1, 0, 500)],
      label([{ string: 1, fret: 0, midi: 64 }], {
        kind: "events",
        events: [
          { midi: 64, string: 1, fret: 0, startMs: 0, endMs: 350 },
          { midi: 64, string: 1, fret: 0, startMs: 500, endMs: 850 },
        ],
      }),
    );
    expect(scored.eventPositionF1).toBe(1);
    expect(scored.eventRecall).toBe(1);
    const late = scoreChordClip(
      [],
      [note("a", 64, 1, 0, 200)],
      label([{ string: 1, fret: 0, midi: 64 }], {
        kind: "events",
        events: [{ midi: 64, string: 1, fret: 0, startMs: 0, endMs: 400 }],
      }),
      { ...EVALUATION_SPEC, eventWindowMs: 80 },
    );
    expect(late.eventRecall).toBe(0);
    const wide = scoreChordClip(
      [],
      [note("a", 64, 1, 0, 100)],
      label([{ string: 1, fret: 0, midi: 64 }], {
        kind: "events",
        events: [{ midi: 64, string: 1, fret: 0, startMs: 0, endMs: 400 }],
      }),
      { ...EVALUATION_SPEC, eventWindowMs: 120 },
    );
    expect(wide.eventRecall).toBe(1);
  });
});

describe("chord search", () => {
  it("is deterministic, locked, and refuses validation audio", () => {
    const baseline = LEGACY_DETECTOR_CONFIG;
    const first = generateCandidates({ baseline, parents: [baseline], count: 23, seed: 4, adjacentOnly: false });
    const second = generateCandidates({ baseline, parents: [baseline], count: 23, seed: 4, adjacentOnly: false });
    const third = generateCandidates({ baseline, parents: [baseline], count: 23, seed: 9, adjacentOnly: false });
    expect(first.map(searchKey)).toEqual(second.map(searchKey));
    expect(third.map(searchKey)).not.toEqual(first.map(searchKey));
    for (const candidate of first) {
      assertLocked(baseline, candidate);
      assertDependencies(candidate);
      expect(candidate.feature.hop).toBe(baseline.feature.hop);
      expect(candidate.feature.weighting).toBe(baseline.feature.weighting);
      expect(candidate.solver.backend).toBe(baseline.solver.backend);
    }
    expect(() => assertLocked(baseline, mergeDetectorConfig(baseline, { feature: { hop: 256 } }))).toThrow(/hop is locked/);
    expect(() => assertSearchAccess("development", false, [{ split: "repeat_validation" }])).toThrow(/validation audio/);
    expect(() => assertSearchAccess("validation", false, [{ split: "repeat_validation" }])).toThrow(/frozen/);
  });

  it("pauses without opening holdout audio and resumes from completed trials", async () => {
    let holdoutLoads = 0;
    const paused = await optimiseChordRun({
      runId: "run",
      baseline: LEGACY_DETECTOR_CONFIG,
      budget: 24,
      seed: 3,
      spec: EVALUATION_SPEC,
      evidence: "real",
      settingsCompatible: true,
      runtimeSamples: runtime,
      loadDevelopment: async () => [{ split: "development" }],
      loadHoldout: async () => {
        holdoutLoads += 1;
        return { pass2: [], unseen: [], regression: [] };
      },
      scoreDevelopment: async () => split(),
      scoreHoldout: async () => split(),
      shouldPause: () => true,
    });
    expect(paused.paused).toBe(true);
    expect(paused.report).toBeNull();
    expect(holdoutLoads).toBe(0);

    let calls = 0;
    const partial = await runDevelopmentSearch({
      runId: "run",
      baseline: LEGACY_DETECTOR_CONFIG,
      budget: 24,
      seed: 3,
      spec: EVALUATION_SPEC,
      clips: [{ split: "development" }],
      score: async () => {
        calls += 1;
        return split();
      },
      shouldPause: () => calls >= 2,
    });
    expect(partial.trials).toHaveLength(2);
    expect("evaluation" in partial.trials[0]!).toBe(false);
    const seen = new Set<string>();
    const resumed = await runDevelopmentSearch({
      runId: "run",
      baseline: LEGACY_DETECTOR_CONFIG,
      budget: 24,
      seed: 3,
      spec: EVALUATION_SPEC,
      clips: [{ split: "development" }],
      prior: partial.trials,
      score: async (settings) => {
        seen.add(searchKey(settings));
        return split({ positionF1: settings.solver.alpha });
      },
    });
    expect(resumed.trials.length).toBe(24);
    for (const trial of partial.trials) expect(seen.has(trial.settingsFingerprint)).toBe(false);
    const ranked = await runDevelopmentSearch({
      runId: "rank",
      baseline: LEGACY_DETECTOR_CONFIG,
      budget: 72,
      seed: 3,
      spec: EVALUATION_SPEC,
      clips: [{ split: "development" }],
      score: async (settings) => split({ positionF1: settings.solver.alpha }),
    });
    expect(ranked.finalist?.settings.solver.alpha).toBe(0.04);
  });

  it("resets the engine for every clip and stops before the next one", () => {
    let resets = 0;
    let pushes = 0;
    const clips = [0, 1].map((id) => ({
      id: String(id),
      pcm: new Float32Array([0]),
      sampleRate: 22050,
      label: label([{ string: 6, fret: 0, midi: 40 }]),
    }));
    replayLabelledClips(clips, {
      reset() {
        resets += 1;
      },
      push() {
        pushes += 1;
        return { summaries: [frame(100, [{ string: 6, fret: 0 }])], events: [] };
      },
    });
    expect(resets).toBe(2);
    expect(pushes).toBe(2);
    expect(() =>
      replayLabelledClips(clips, {
        reset() {
          resets += 1;
        },
        push() {
          pushes += 1;
          return { summaries: [], events: [] };
        },
      }, undefined, () => true),
    ).toThrow(/cancelled/);
    expect(pushes).toBe(2);
  });

  it("keeps the incumbent when the development score ties", () => {
    const baseline = LEGACY_DETECTOR_CONFIG;
    const changed = mergeDetectorConfig(baseline, { solver: { alpha: 0 } });
    const winner = freezeFinalist(baseline, [
      { id: "changed", index: 1, settings: changed, developmentScore: 0.5, feasible: true },
      { id: "base", index: 0, settings: baseline, developmentScore: 0.5, feasible: true },
    ]);
    expect(winner?.id).toBe("base");
  });
});

describe("chord gates", () => {
  it("passes only when every held-out gate and both browsers clear", () => {
    const passed = gateReport({
      spec: EVALUATION_SPEC,
      evidence: "real",
      settingsCompatible: true,
      pass2: pair(),
      unseen: pair(),
      regression: pair(),
      runtimeSamples: runtime,
    });
    expect(passed.status).toBe("passed");
    expect(profileSavePolicy(passed).activate).toBe(true);

    const exact = gateReport({
      spec: EVALUATION_SPEC,
      evidence: "real",
      settingsCompatible: true,
      pass2: pair({}, { positionF1: 0.8, exactVoicing: 0.56 }),
      unseen: pair({}, { positionF1: 0.8, exactVoicing: 0.56 }),
      regression: pair(),
      runtimeSamples: runtime,
    });
    expect(exact.status).toBe("passed");

    const flat = gateReport({
      spec: EVALUATION_SPEC,
      evidence: "real",
      settingsCompatible: true,
      pass2: pair({}, { positionF1: 0.81 }),
      unseen: pair({}, { positionF1: 0.81 }),
      regression: pair(),
      runtimeSamples: runtime,
    });
    expect(flat.status).toBe("failed");

    const subset = gateReport({
      spec: EVALUATION_SPEC,
      evidence: "real",
      settingsCompatible: true,
      pass2: pair({}, { positionF1: 0.78 }),
      unseen: pair({}, { positionF1: 0.86 }),
      regression: pair(),
      runtimeSamples: runtime,
    });
    expect(subset.status).toBe("failed");
    expect(subset.reasons.some((reason) => reason.includes("pass 2 position F1"))).toBe(true);

    const missing = gateReport({
      spec: EVALUATION_SPEC,
      evidence: "real",
      settingsCompatible: true,
      pass2: pair(),
      unseen: pair(),
      regression: null,
      runtimeSamples: runtime,
    });
    expect(missing.status).toBe("insufficient");
    expect(profileSavePolicy(missing).save).toBe(false);

    const multi = gateReport({
      spec: EVALUATION_SPEC,
      evidence: "real",
      settingsCompatible: true,
      pass2: pair({}, { multiFretFrames: 1 }),
      unseen: pair(),
      regression: pair(),
      runtimeSamples: runtime,
    });
    expect(multi.status).toBe("failed");
    expect(profileSavePolicy(multi).experimental).toBe(true);
    expect(profileSavePolicy(multi).activate).toBe(false);

    const slow = gateReport({
      spec: EVALUATION_SPEC,
      evidence: "real",
      settingsCompatible: true,
      pass2: pair({}, { p95Ms: 40 }),
      unseen: pair(),
      regression: pair(),
      runtimeSamples: runtime,
    });
    expect(slow.status).toBe("failed");

    const late = gateReport({
      spec: EVALUATION_SPEC,
      evidence: "real",
      settingsCompatible: true,
      pass2: pair({}, { acquisitionMs: 400 }),
      unseen: pair(),
      regression: pair(),
      runtimeSamples: runtime,
    });
    expect(late.status).toBe("failed");

    const synthetic = gateReport({
      spec: EVALUATION_SPEC,
      evidence: "unverified",
      settingsCompatible: true,
      pass2: pair(),
      unseen: pair(),
      regression: pair(),
      runtimeSamples: runtime,
    });
    expect(synthetic.status).toBe("insufficient");

    const oneBrowser = gateReport({
      spec: EVALUATION_SPEC,
      evidence: "real",
      settingsCompatible: true,
      pass2: pair(),
      unseen: pair(),
      regression: pair(),
      runtimeSamples: [runtime[0]!],
    });
    expect(oneBrowser.status).toBe("insufficient");
    const sameBrowser = gateReport({
      spec: EVALUATION_SPEC,
      evidence: "real",
      settingsCompatible: true,
      pass2: pair(),
      unseen: pair(),
      regression: pair(),
      runtimeSamples: [runtime[0]!, { ...runtime[1]!, userAgent: "desk" }],
    });
    expect(sameBrowser.status).toBe("insufficient");
  });
});

function fakeTake(exercise: ChordExercise, pass: 1 | 2 | null, hash: string): ChordTakeRecord {
  return {
    id: `${exercise.id}:${pass ?? "h"}:${hash}`,
    datasetId: "d",
    exerciseId: exercise.id,
    role: exercise.role,
    pass,
    split: takeSplit(exercise.role, pass),
    pcmId: "pcm",
    pcmHash: hash,
    sampleRate: 22050,
    expectedPositions: exercise.positions,
    expectedSilentStrings: exercise.silentStrings,
    kind: exercise.kind,
    attacksExpected: exercise.attacksExpected,
    relativeEvents: exercise.relativeEvents,
    onsetSample: 1000,
    stableStartSample: 5410,
    stableEndSample: 20000,
    quality: "confirmed",
    qualityFlags: [],
    capture: "microphone",
    createdAt: "t",
  };
}
