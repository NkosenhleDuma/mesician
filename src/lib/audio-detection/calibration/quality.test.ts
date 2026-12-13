import { describe, expect, it } from "vitest";
import { FeatureExtractor } from "@/lib/audio-detection/dsp/features";
import { DEFAULT_CALIBRATION_CONFIG, DEFAULT_FEATURE_CONFIG, type CalibrationConfig } from "@/lib/audio-detection/shared/config";
import { defaultProfileStrings } from "@/lib/audio-detection/shared/tuning";
import { assessPluck, expectedPluckHz } from "./quality";
import { extractPluckFrames } from "./frames";
import type { CapturedPluck } from "./segmenter";

const SR = DEFAULT_FEATURE_CONFIG.analysisRate;

function tone(hz: number, seconds: number, amplitude: number): Float32Array {
  const n = Math.round(seconds * SR);
  const pcm = new Float32Array(n);
  for (let i = 0; i < n; i++) pcm[i] = amplitude * Math.sin((2 * Math.PI * hz * i) / SR);
  return pcm;
}

function captured(pcm: Float32Array, extras: Partial<CapturedPluck> = {}): CapturedPluck {
  return {
    pcm,
    onsetIndex: Math.round(0.2 * SR),
    endReason: "post-window",
    firstFlux: 1,
    secondOnset: false,
    clippedSource: false,
    ...extras,
  };
}

function judge(
  pcm: Float32Array,
  extras: Partial<CapturedPluck> = {},
  cfg: CalibrationConfig = DEFAULT_CALIBRATION_CONFIG,
  noiseRms = 1e-5,
  expectedHz = 110,
) {
  const row = captured(pcm, extras);
  const frames = extractPluckFrames(
    pcm,
    row.onsetIndex,
    pcm.length,
    DEFAULT_FEATURE_CONFIG,
    cfg,
    new FeatureExtractor(DEFAULT_FEATURE_CONFIG),
  );
  return assessPluck(row, {
    expectedHz,
    noiseRms,
    noiseFloor: null,
    cfg,
    feature: DEFAULT_FEATURE_CONFIG,
    sustainSpectrum: frames.sustainMean,
  });
}

describe("expectedPluckHz", () => {
  it("applies open-string cents ordered string 6 → 1", () => {
    const profile = {
      strings: defaultProfileStrings(),
      referenceA4Hz: 440,
      openStringCents: [0, 100, 0, 0, 0, 0],
    };
    expect(expectedPluckHz(profile, 5, 0)).toBeCloseTo(110 * 2 ** (100 / 1200), 6);
    expect(expectedPluckHz({ ...profile, openStringCents: undefined }, 6, 0)).toBeCloseTo(82.40688922821748, 4);
  });
});

describe("assessPluck", () => {
  it("accepts a clean A2", () => {
    const result = judge(tone(110, 1.5, 0.4));
    expect(result.verdict).toBe("accept");
    expect(result.reasons).toEqual([]);
    expect(result.quality.yinHz).toBeGreaterThan(100);
  });

  it("rejects a clipped capture", () => {
    const result = judge(tone(110, 1.5, 0.4), { clippedSource: true });
    expect(result.reasons).toContain("clipped");
    expect(result.verdict).toBe("reject");
  });

  it("rejects a double pluck", () => {
    const result = judge(tone(110, 1.5, 0.4), { secondOnset: true });
    expect(result.reasons).toContain("double-pluck");
    expect(result.verdict).toBe("reject");
  });

  it("rejects low SNR while the sustain still clears the gate", () => {
    const result = judge(tone(110, 1.5, 0.07), {}, DEFAULT_CALIBRATION_CONFIG, 0.01);
    expect(result.reasons).toContain("low-snr");
    expect(result.reasons).not.toContain("short-sustain");
    expect(result.verdict).toBe("reject");
  });

  it("rejects a short sustain", () => {
    const pcm = tone(110, 1.2, 0.4);
    const onset = Math.round(0.2 * SR);
    for (let i = onset + Math.round(0.18 * SR); i < pcm.length; i++) pcm[i] = 0;
    const cfg = { ...DEFAULT_CALIBRATION_CONFIG, sustainStartMs: 0, sustainEndMs: 120 };
    const result = judge(pcm, { onsetIndex: onset }, cfg);
    expect(result.reasons).toContain("short-sustain");
    expect(result.reasons).not.toContain("low-snr");
    expect(result.verdict).toBe("reject");
  });

  it("rejects the wrong pitch", () => {
    const result = judge(tone(146.83, 1.5, 0.4));
    expect(result.reasons).toContain("wrong-pitch");
    expect(result.reasons).not.toContain("octave-error");
    expect(result.verdict).toBe("reject");
  });

  it("flags an octave error", () => {
    const result = judge(tone(220, 1.5, 0.4));
    expect(result.reasons).toContain("octave-error");
    expect(result.reasons).not.toContain("wrong-pitch");
    expect(result.verdict).toBe("flag");
  });

  it("flags a tone too quiet for a pitch estimate", () => {
    const result = judge(tone(110, 1.5, 0.008));
    expect(result.reasons).toEqual(["low-pitch-confidence"]);
    expect(result.verdict).toBe("flag");
  });

  it("flags an impure sustain spectrum", () => {
    const pcm = tone(110, 1.5, 0.4);
    const row = captured(pcm);
    const extractor = new FeatureExtractor(DEFAULT_FEATURE_CONFIG);
    const flat = new Float32Array(extractor.F);
    flat.fill(1);
    const result = assessPluck(row, {
      expectedHz: 110,
      noiseRms: 1e-5,
      noiseFloor: null,
      cfg: DEFAULT_CALIBRATION_CONFIG,
      feature: DEFAULT_FEATURE_CONFIG,
      sustainSpectrum: flat,
    });
    expect(result.reasons).toContain("impure");
    expect(result.verdict).toBe("flag");
  });
});
