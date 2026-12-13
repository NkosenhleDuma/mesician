import { describe, expect, it } from "vitest";
import type { FrameSummary } from "@/lib/audio-detection/detector/detector";
import { hannPeriodic, Fft } from "@/lib/audio-detection/dsp/fft";
import { FeatureExtractor } from "@/lib/audio-detection/dsp/features";
import { DetectionEngine } from "@/lib/audio-detection/nnls/engine";
import { createTsSolver } from "@/lib/audio-detection/nnls/solver-ts";
import type { CompiledDictionary } from "@/lib/audio-detection/profiles/schema";
import { DEFAULT_DETECTOR_CONFIG } from "@/lib/audio-detection/shared/config";
import { featureBinRange } from "@/lib/audio-detection/shared/fingerprint";
import { defaultProfileStrings, STANDARD_OPEN_MIDI } from "@/lib/audio-detection/shared/tuning";
import { TraceStore } from "./trace-store";

const feature = DEFAULT_DETECTOR_CONFIG.feature;
const { F } = featureBinRange(feature);

function summary(frameIndex: number): FrameSummary {
  return {
    frameIndex,
    timeMs: frameIndex,
    gapBefore: false,
    rms: 0,
    solverStatus: "ok",
    iterations: 1,
    converged: true,
    kkt: 0,
    objective: 1.25,
    relativeResidual: 0,
    gated: false,
    positions: [],
    pitches: [],
    timings: { featureMs: 0, solverMs: 0, decodeMs: 0 },
  };
}

function dictionary(fingerprint: string): CompiledDictionary {
  const K = 2;
  const columns = new Float32Array(F * K);
  columns[0] = 1;
  columns[F] = 1;
  return {
    id: "trace",
    profileId: "trace",
    featureFingerprint: fingerprint,
    builderVersion: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
    F,
    K,
    binLo: featureBinRange(feature).binLo,
    binHi: featureBinRange(feature).binHi,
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

describe("TraceStore", () => {
  it("evicts frames from the live ring", () => {
    const store = new TraceStore({ K: 1, P: 1, capacityFrames: 2, fftSize: 8, hop: 4, ring: true });
    for (let frame = 0; frame < 3; frame++) {
      store.appendFrame(summary(frame), new Float64Array([frame]), new Float32Array([frame]), {
        startSample: frame * 4,
        endSample: frame * 4 + 8,
      });
    }
    expect(store.has(0)).toBe(false);
    expect(store.has(1)).toBe(true);
    expect(store.has(2)).toBe(true);
    const range = store.range(1, 3);
    expect(range.summaries.map((item) => item.frameIndex)).toEqual([1, 2]);
    expect(Array.from(range.activations)).toEqual([1, 2]);
  });

  it("reconstructs A·h within 1e-6", () => {
    const K = 2;
    const columns = new Float32Array(F * K);
    columns[0] = 1;
    columns[F + 3] = 0.5;
    const store = new TraceStore({
      K,
      P: 1,
      capacityFrames: 2,
      fftSize: feature.fftSize,
      hop: feature.hop,
    });
    store.setColumnMap([
      { string: 6, fret: 0, variant: "attack" },
      { string: 6, fret: 3, variant: "sustain" },
    ]);
    store.pushSamples(new Float32Array(feature.fftSize), feature.fftSize, 0);
    const h = new Float64Array([0.25, 0.5]);
    store.appendFrame(summary(0), h, new Float32Array([0.75]), { startSample: 0, endSample: feature.fftSize });
    const detail = store.frameDetail(0, new FeatureExtractor(feature), new Fft(feature.fftSize), hannPeriodic(feature.fftSize), columns, F, 2);
    let max = 0;
    for (let bin = 0; bin < F; bin++) {
      let acc = 0;
      for (let col = 0; col < K; col++) acc += h[col] * columns[col * F + bin];
      max = Math.max(max, Math.abs(acc - detail.reconstructed[bin]));
    }
    expect(max).toBeLessThan(1e-6);
    expect(detail.weightedObjective).toBe(1.25);
    expect(detail.contributions[0]?.variant).toBe("sustain");
    expect(detail.h[0]).toBeCloseTo(0.25, 6);
  });

  it("recomputes observed features bitwise from stored analysis samples", () => {
    const fingerprint = "trace-fp";
    const dict = dictionary(fingerprint);
    const store = new TraceStore({
      K: dict.K,
      P: 1,
      capacityFrames: 32,
      fftSize: feature.fftSize,
      hop: feature.hop,
    });
    store.setColumnMap(dict.columnMap);
    const pcm = new Float32Array(feature.fftSize + feature.hop * 2);
    for (let i = 0; i < pcm.length; i++) pcm[i] = Math.sin(i * 0.01) * 0.2;
    const engine = new DetectionEngine({
      dictionary: dict,
      profile: { id: "trace", strings: defaultProfileStrings(STANDARD_OPEN_MIDI, 0), referenceA4Hz: 440 },
      config: DEFAULT_DETECTOR_CONFIG,
      featureFingerprint: fingerprint,
      solver: createTsSolver(dict.F, dict.K, () => 0),
      sourceRate: feature.analysisRate,
      mode: "offline",
      now: () => 0,
    });
    const captured: Float32Array[] = [];
    let pending: FrameSummary | null = null;
    engine.setSampleTap((samples, count, first) => store.pushSamples(samples, count, first));
    engine.pushChunk(
      { data: pcm, startSample: 0, ctxFrameAtStart: 0, gap: false },
      {
        onSummary(frame) {
          pending = frame;
        },
        onFrameData(_index, h, b, activations, span) {
          captured.push(b.slice());
          if (!pending) throw new Error("summary missing");
          store.appendFrame(pending, h, activations, span);
          pending = null;
        },
      },
    );
    expect(captured.length).toBeGreaterThan(0);
    const extractor = new FeatureExtractor(feature);
    const fft = new Fft(feature.fftSize);
    const window = hannPeriodic(feature.fftSize);
    for (let frame = 0; frame < captured.length; frame++) {
      const detail = store.frameDetail(frame, extractor, fft, window, dict.columns, F, 6);
      expect(Array.from(detail.observed)).toEqual(Array.from(captured[frame]));
    }
  });
});
