import { describe, expect, it } from "vitest";
import { FeatureFrontend } from "@/lib/audio-detection/dsp/frontend";
import { synthPluck } from "@/lib/audio-detection/dsp/__test-utils__/synth";
import { DEFAULT_CALIBRATION_CONFIG, DEFAULT_FEATURE_CONFIG } from "@/lib/audio-detection/shared/config";
import { PluckSegmenter, type CapturedPluck } from "./segmenter";

const SR = DEFAULT_FEATURE_CONFIG.analysisRate;

function mix(parts: Float32Array[]): Float32Array {
  const length = Math.max(...parts.map((part) => part.length));
  const out = new Float32Array(length);
  for (const part of parts) {
    for (let i = 0; i < part.length; i++) out[i] += part[i];
  }
  return out;
}

function drive(
  pcm: Float32Array,
  segmenter: PluckSegmenter,
  arm: { at: number; delayMs: number },
): { captures: CapturedPluck[]; capturedAt: number[] } {
  const frontend = new FeatureFrontend({ feature: DEFAULT_FEATURE_CONFIG, sourceRate: SR, maxLagHops: Infinity });
  const captures: CapturedPluck[] = [];
  const capturedAt: number[] = [];
  let armed = false;
  frontend.setSampleTap((samples, count, first) => {
    segmenter.pushSamples(samples, count, first);
    if (!armed && first >= arm.at) {
      segmenter.arm(first, arm.delayMs);
      armed = true;
    }
  });
  const chunk = 2048;
  for (let offset = 0; offset < pcm.length; offset += chunk) {
    const data = pcm.subarray(offset, Math.min(pcm.length, offset + chunk));
    frontend.pushChunk(
      { data, startSample: offset, ctxFrameAtStart: offset, gap: false },
      () => undefined,
      (onset) => segmenter.pushOnset(onset),
    );
    const captured = segmenter.poll();
    if (captured) {
      captures.push(captured);
      capturedAt.push(offset + data.length);
    }
  }
  return { captures, capturedAt };
}

describe("PluckSegmenter", () => {
  it("uses a 5199-sample pre-roll at the defaults", () => {
    const segmenter = new PluckSegmenter(DEFAULT_CALIBRATION_CONFIG, DEFAULT_FEATURE_CONFIG);
    expect(segmenter.preRoll).toBe(5199);
  });

  it("captures one pluck through the feature front end", () => {
    const segmenter = new PluckSegmenter(DEFAULT_CALIBRATION_CONFIG, DEFAULT_FEATURE_CONFIG);
    const pcm = synthPluck(45, Math.round(0.4 * SR), 1.6, SR);
    const { captures } = drive(pcm, segmenter, { at: 0, delayMs: 0 });
    expect(captures).toHaveLength(1);
    const captured = captures[0];
    expect(captured.onsetIndex).toBe(segmenter.preRoll);
    expect(captured.endReason).toBe("post-window");
    expect(captured.pcm.length).toBe(segmenter.preRoll + Math.round(1.2 * SR));
    expect(captured.secondOnset).toBe(false);
  });

  it("ignores an onset inside the arm delay", () => {
    const segmenter = new PluckSegmenter(DEFAULT_CALIBRATION_CONFIG, DEFAULT_FEATURE_CONFIG);
    const early = synthPluck(45, Math.round(0.2 * SR), 0.4, SR);
    const late = synthPluck(52, Math.round(1.0 * SR), 1.6, SR);
    const { captures, capturedAt } = drive(mix([early, late]), segmenter, { at: 0, delayMs: 600 });
    expect(captures).toHaveLength(1);
    expect(capturedAt[0]).toBeGreaterThan(Math.round(1.5 * SR));
  });

  it("marks a strong onset inside the window without cutting", () => {
    const segmenter = new PluckSegmenter(DEFAULT_CALIBRATION_CONFIG, DEFAULT_FEATURE_CONFIG);
    const first = synthPluck(45, Math.round(0.4 * SR), 1.6, SR);
    const second = synthPluck(52, Math.round(0.7 * SR), 1.3, SR);
    const { captures } = drive(mix([first, second]), segmenter, { at: 0, delayMs: 0 });
    expect(captures[0]?.secondOnset).toBe(true);
    expect(captures[0]?.endReason).toBe("post-window");
    expect(captures[0]?.pcm.length).toBe(segmenter.preRoll + Math.round(1.2 * SR));
  });

  it("ends a capture 20 ms before a later strong onset", () => {
    const segmenter = new PluckSegmenter(DEFAULT_CALIBRATION_CONFIG, DEFAULT_FEATURE_CONFIG);
    const first = synthPluck(45, Math.round(0.3 * SR), 1.2, SR);
    const second = synthPluck(57, Math.round(1.1 * SR), 0.8, SR);
    const { captures } = drive(mix([first, second]), segmenter, { at: 0, delayMs: 0 });
    expect(captures[0]?.endReason).toBe("next-onset");
    expect(captures[0]?.secondOnset).toBe(false);
    const post = (captures[0]?.pcm.length ?? 0) - segmenter.preRoll;
    const expected = Math.round(0.8 * SR) - Math.round(0.02 * SR);
    expect(Math.abs(post - expected)).toBeLessThan(Math.round(0.05 * SR));
  });

  it("ignores a weaker onset and a source clip outside the capture", () => {
    const cfg = { ...DEFAULT_CALIBRATION_CONFIG, secondOnsetFluxRatio: 0.5 };
    const segmenter = new PluckSegmenter(cfg, DEFAULT_FEATURE_CONFIG);
    const sr = SR;
    const samples = new Float32Array(sr * 2);
    samples.fill(0.01);
    segmenter.pushSamples(samples.subarray(0, sr), sr, 0);
    segmenter.arm(0, 0);
    segmenter.noteSourceClipped(10, 4);
    segmenter.pushOnset({ sample: 8000, flux: 10 });
    segmenter.pushOnset({ sample: 8000 + Math.round(0.3 * sr), flux: 4 });
    segmenter.pushSamples(samples.subarray(0, sr), sr, sr);
    const captured = segmenter.poll();
    expect(captured?.secondOnset).toBe(false);
    expect(captured?.endReason).toBe("post-window");
    expect(captured?.pcm.length).toBe(segmenter.preRoll + Math.round(1.2 * sr));
    expect(captured?.clippedSource).toBe(false);
    const clipped = new PluckSegmenter(cfg, DEFAULT_FEATURE_CONFIG);
    clipped.pushSamples(samples, samples.length, 0);
    clipped.arm(0, 0);
    clipped.noteSourceClipped(8000, 8);
    clipped.pushOnset({ sample: 8000, flux: 10 });
    expect(clipped.poll()?.clippedSource).toBe(true);
  });
});
