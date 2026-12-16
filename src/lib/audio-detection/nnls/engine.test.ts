import { describe, expect, it } from "vitest";
import type { DetectorEvent } from "@/lib/audio-detection/detector/detector";
import { FeatureFrontend } from "@/lib/audio-detection/dsp/frontend";
import type { CompiledDictionary } from "@/lib/audio-detection/profiles/schema";
import { DEFAULT_DETECTOR_CONFIG } from "@/lib/audio-detection/shared/config";
import { featureBinRange } from "@/lib/audio-detection/shared/fingerprint";
import { defaultProfileStrings, STANDARD_OPEN_MIDI } from "@/lib/audio-detection/shared/tuning";
import { applyOnsetMu, DetectionEngine, EngineConfigError } from "./engine";
import { createTsSolver } from "./solver-ts";

const F = featureBinRange(DEFAULT_DETECTOR_CONFIG.feature).F;

function dictionary(fingerprint: string): CompiledDictionary {
  const K = 2;
  const columns = new Float32Array(F * K);
  columns[0] = 1;
  columns[F] = 1;
  return {
    id: "engine",
    profileId: "engine",
    featureFingerprint: fingerprint,
    builderVersion: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
    F,
    K,
    binLo: 0,
    binHi: F - 1,
    columns,
    columnNorms: new Float32Array([1, 1]),
    columnMap: [
      { string: 6, fret: 0, variant: "attack" },
      { string: 6, fret: 0, variant: "sustain" },
    ],
    positionKeys: ["6:0"],
    positionColumns: new Int32Array([0, 1]),
    weights: null,
    noiseFloor: null,
    noiseRms: 0,
    noiseNorm: 0,
    leakageThresholds: new Float32Array([0]),
    correlatedPairs: [],
    missingPositions: [],
    flaggedPositions: [],
    sourcePluckIds: [],
  };
}

describe("onset continuity", () => {
  it("scales only positions whose activation rose, and falls back when none did", () => {
    const out = new Float64Array(3);
    expect(applyOnsetMu({ baseMu: 0.05, onsetScale: 0.25, onset: false, activation: [1, 0, 0], zPrev: [0, 0, 0], out })).toBe("none");
    expect(out[0]).toBeCloseTo(0.05);
    expect(
      applyOnsetMu({ baseMu: 0.05, onsetScale: 0.25, onset: true, activation: [1, 0.01, 0], zPrev: [0, 0.01, 0], out }),
    ).toBe("position");
    expect(out[0]).toBeCloseTo(0.0125);
    expect(out[1]).toBeCloseTo(0.05);
    expect(out[2]).toBeCloseTo(0.05);
    expect(
      applyOnsetMu({ baseMu: 0.05, onsetScale: 0.25, onset: true, activation: [0.1, 0.1], zPrev: [0.1, 0.1], out: new Float64Array(2) }),
    ).toBe("global");
  });
});

describe("DetectionEngine", () => {
  it("counts frames, reports timings, and finishes with no open notes on silence", () => {
    const fingerprint = "engine-fp";
    const dict = dictionary(fingerprint);
    const pcm = new Float32Array(12000);
    const engine = new DetectionEngine({
      dictionary: dict,
      profile: { id: "engine", strings: defaultProfileStrings(STANDARD_OPEN_MIDI, 0), referenceA4Hz: 440 },
      config: DEFAULT_DETECTOR_CONFIG,
      featureFingerprint: fingerprint,
      solver: createTsSolver(dict.F, dict.K, () => 0),
      sourceRate: 22050,
      mode: "offline",
      now: () => 0,
    });
    const events: DetectorEvent[] = [];
    let frames = 0;
    let sawData = false;
    engine.pushChunk(
      { data: pcm, startSample: 0, ctxFrameAtStart: 0, gap: false },
      {
        onSummary: (summary) => {
          frames += 1;
          expect(Number.isFinite(summary.timings.featureMs)).toBe(true);
          expect(summary.timings.featureMs).toBeGreaterThanOrEqual(0);
          expect(Number.isFinite(summary.timings.solverMs)).toBe(true);
          expect(Number.isFinite(summary.timings.decodeMs)).toBe(true);
          expect(summary.timeMs).toBeGreaterThan(0);
        },
        onEvent: (event) => events.push(event),
        onFrameData: (_index, h, b, activations) => {
          sawData = true;
          expect(h.length).toBe(dict.K);
          expect(b.length).toBe(dict.F);
          expect(activations.length).toBe(1);
        },
      },
    );
    const frontend = new FeatureFrontend({
      feature: DEFAULT_DETECTOR_CONFIG.feature,
      sourceRate: 22050,
      maxLagHops: Infinity,
    });
    let expected = 0;
    frontend.pushChunk({ data: pcm, startSample: 0, ctxFrameAtStart: 0, gap: false }, () => {
      expected += 1;
    });
    expect(frames).toBe(expected);
    expect(frames).toBeGreaterThan(0);
    expect(sawData).toBe(true);
    engine.finish({ onEvent: (event) => events.push(event) });
    expect(events).toHaveLength(0);
    expect(engine.P).toBe(1);
    expect(engine.K).toBe(2);
  });

  it("throws EngineConfigError when the feature fingerprint does not match", () => {
    const dict = dictionary("expected");
    expect(
      () =>
        new DetectionEngine({
          dictionary: dict,
          profile: { id: "engine", strings: defaultProfileStrings(STANDARD_OPEN_MIDI, 0), referenceA4Hz: 440 },
          config: DEFAULT_DETECTOR_CONFIG,
          featureFingerprint: "other",
          solver: createTsSolver(dict.F, dict.K, () => 0),
          sourceRate: 22050,
          mode: "offline",
        }),
    ).toThrow(EngineConfigError);
  });

  it("emits a discontinuity without a note-off when tracking policy changes", () => {
    const fingerprint = "engine-fp";
    const dict = dictionary(fingerprint);
    const engine = new DetectionEngine({
      dictionary: dict,
      profile: { id: "engine", strings: defaultProfileStrings(STANDARD_OPEN_MIDI, 0), referenceA4Hz: 440 },
      config: DEFAULT_DETECTOR_CONFIG,
      featureFingerprint: fingerprint,
      solver: createTsSolver(dict.F, dict.K, () => 0),
      sourceRate: 22050,
      mode: "offline",
      now: () => 0,
    });
    const events: DetectorEvent[] = [];
    engine.pushChunk(
      { data: new Float32Array(256), startSample: 0, ctxFrameAtStart: 0, gap: false },
      { onEvent: (event) => events.push(event) },
    );
    events.length = 0;
    engine.resetTracking("profile");
    expect(events.map((event) => event.type)).toEqual(["detector_discontinuity"]);
    expect(events.some((event) => event.type === "note_off")).toBe(false);
  });
});
