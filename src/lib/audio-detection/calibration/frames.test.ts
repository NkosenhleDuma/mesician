import { describe, expect, it } from "vitest";
import { FeatureExtractor } from "@/lib/audio-detection/dsp/features";
import { FeatureFrontend } from "@/lib/audio-detection/dsp/frontend";
import { DEFAULT_CALIBRATION_CONFIG, DEFAULT_FEATURE_CONFIG, type CalibrationConfig } from "@/lib/audio-detection/shared/config";
import { extractPluckFrames, rmsEnvelope } from "./frames";

const SR = DEFAULT_FEATURE_CONFIG.analysisRate;

describe("extractPluckFrames", () => {
  it("matches feature-front-end frames after a second of silence", () => {
    const feature = DEFAULT_FEATURE_CONFIG;
    const onsetIndex = 44 * feature.hop;
    const sustainStartSamples = 10 * feature.hop;
    const cfg: CalibrationConfig = {
      ...DEFAULT_CALIBRATION_CONFIG,
      attackFrames: 3,
      sustainStartMs: (sustainStartSamples * 1000) / SR,
      sustainEndMs: ((sustainStartSamples + 4 * feature.hop) * 1000) / SR,
      maxSustainFrames: 8,
    };
    const pcm = new Float32Array(onsetIndex + feature.fftSize + sustainStartSamples + 8 * feature.hop);
    for (let i = onsetIndex; i < pcm.length; i++) {
      pcm[i] = 0.2 * Math.sin((2 * Math.PI * 110 * (i - onsetIndex)) / SR);
    }
    const frontend = new FeatureFrontend({ feature, sourceRate: SR, maxLagHops: Infinity });
    const tapped: number[] = [];
    frontend.setSampleTap((samples, count) => {
      for (let i = 0; i < count; i++) tapped.push(samples[i]);
    });
    const byEnd = new Map<number, Float32Array>();
    const chunk = 4096;
    for (let offset = 0; offset < pcm.length; offset += chunk) {
      const data = pcm.subarray(offset, Math.min(pcm.length, offset + chunk));
      frontend.pushChunk({ data, startSample: offset, ctxFrameAtStart: offset, gap: false }, (frame) => {
        byEnd.set(frame.endSample, Float32Array.from(frame.features));
      });
    }
    const analysis = Float32Array.from(tapped);
    const extracted = extractPluckFrames(
      analysis,
      onsetIndex,
      analysis.length,
      feature,
      cfg,
      new FeatureExtractor({ ...feature, noiseSubtract: false }),
    );
    expect(extracted.attackCount).toBe(3);
    expect(extracted.sustainCount).toBeGreaterThan(0);
    const compare = (end: number, got: Float32Array, offset: number) => {
      const expected = byEnd.get(end);
      expect(expected, `frame ending at ${end}`).toBeDefined();
      let maxAbs = 0;
      let maxDiff = 0;
      for (let i = 0; i < expected!.length; i++) {
        const diff = Math.abs(expected![i] - got[offset + i]);
        maxDiff = Math.max(maxDiff, diff);
        maxAbs = Math.max(maxAbs, Math.abs(expected![i]));
      }
      expect(maxDiff / Math.max(maxAbs, 1e-6)).toBeLessThan(1e-6);
    };
    for (let k = 1; k <= cfg.attackFrames; k++) {
      compare(onsetIndex + feature.hop * k, extracted.attack, (k - 1) * frontend.F);
    }
    const sustainStart = onsetIndex + sustainStartSamples;
    for (let index = 0; index < extracted.sustainCount; index++) {
      compare(sustainStart + feature.hop * index, extracted.sustain, index * frontend.F);
    }
  });
});

describe("rmsEnvelope", () => {
  it("records one RMS value per hop and stops at the sustain end", () => {
    const hop = 4;
    const pcm = new Float32Array(12);
    pcm.fill(0.5);
    const envelope = rmsEnvelope(pcm, 0, 8, hop);
    expect(envelope.length).toBe(2);
    expect(envelope[0]).toBeCloseTo(0.5, 5);
    expect(rmsEnvelope(pcm, 4, 4, hop).length).toBe(0);
  });
});
