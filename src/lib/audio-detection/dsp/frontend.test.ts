import { describe, expect, it } from "vitest";
import { DEFAULT_FEATURE_CONFIG } from "@/lib/audio-detection/shared/config";
import { FeatureFrontend, type FeatureChunk, type FeatureFrame } from "./frontend";
import { StreamingResampler } from "./resampler";

const HOP = DEFAULT_FEATURE_CONFIG.hop;
const FFT = DEFAULT_FEATURE_CONFIG.fftSize;

function tone(n: number, rate: number): Float32Array {
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    x[i] =
      0.4 * Math.sin((2 * Math.PI * 220 * i) / rate) + 0.2 * Math.sin((2 * Math.PI * 660 * i) / rate);
  }
  return x;
}

function pushAll(
  frontend: FeatureFrontend,
  pcm: Float32Array,
  chunkSize: number,
  onFrame: (frame: FeatureFrame) => void,
  gapAtChunk = -1,
): void {
  for (let offset = 0; offset < pcm.length; offset += chunkSize) {
    const data = pcm.subarray(offset, Math.min(pcm.length, offset + chunkSize));
    const chunkIndex = offset / chunkSize;
    const chunk: FeatureChunk = {
      data,
      startSample: offset,
      ctxFrameAtStart: offset,
      gap: chunkIndex === gapAtChunk,
    };
    frontend.pushChunk(chunk, onFrame);
  }
}

function copyFrames(
  frontend: FeatureFrontend,
  pcm: Float32Array,
  chunkSize: number,
  gapAtChunk = -1,
): FeatureFrame[] {
  const frames: FeatureFrame[] = [];
  pushAll(
    frontend,
    pcm,
    chunkSize,
    (frame) => {
      frames.push({ ...frame, features: Float32Array.from(frame.features) });
    },
    gapAtChunk,
  );
  return frames;
}

describe("FeatureFrontend", () => {
  it("counts frames for a 3 s 48 kHz signal and timestamps them within 1 ms", () => {
    const sourceRate = 48000;
    const pcm = tone(sourceRate * 3, sourceRate);
    const probe = new StreamingResampler(sourceRate);
    const resampled = new Float32Array(probe.maxOutputFor(pcm.length));
    const n22 = probe.process(pcm, resampled);
    const expectedFrames = Math.floor((n22 - FFT) / HOP) + 1;

    const frontend = new FeatureFrontend({
      feature: DEFAULT_FEATURE_CONFIG,
      sourceRate,
      maxLagHops: Infinity,
    });
    const frames = copyFrames(frontend, pcm, 1024);
    expect(frames).toHaveLength(expectedFrames);

    const groupDelay = probe.groupDelayInputSamples;
    const sourcePerAnalysis = probe.M / probe.L;
    for (const frame of frames) {
      const source = frame.endSample * sourcePerAnalysis - groupDelay;
      const analyticMs = (source / sourceRate) * 1000;
      expect(Math.abs(frame.timeMs - analyticMs)).toBeLessThanOrEqual(1);
      expect(frame.sourceEndSample).toBeCloseTo(source, 4);
    }
  });

  it("flags exactly one frame when a chunk arrives with a gap", () => {
    const sourceRate = 22050;
    const pcm = tone(sourceRate, sourceRate);
    const frontend = new FeatureFrontend({
      feature: DEFAULT_FEATURE_CONFIG,
      sourceRate,
      maxLagHops: Infinity,
    });
    const frames = copyFrames(frontend, pcm, 4096, 1);
    const flagged = frames.filter((frame) => frame.gapBefore);
    expect(flagged).toHaveLength(1);
    expect(frontend.stats().gaps).toBe(1);
  });

  it("drops a deferred backlog and marks the next frame as a gap", () => {
    const sourceRate = 22050;
    const frontend = new FeatureFrontend({
      feature: DEFAULT_FEATURE_CONFIG,
      sourceRate,
      maxLagHops: 4,
      deferFrames: true,
    });
    const pcm = tone(sourceRate, sourceRate);
    pushAll(frontend, pcm, 1024, () => {
      throw new Error("frames should stay deferred");
    });
    const dropped = frontend.enforceLag();
    expect(dropped).toBeGreaterThan(0);
    expect(frontend.stats().framesDropped).toBe(dropped);

    const flushed: FeatureFrame[] = [];
    frontend.flushFrames((frame) => {
      flushed.push({ ...frame, features: Float32Array.from(frame.features) });
    });
    expect(flushed.length).toBeGreaterThan(0);
    expect(flushed[0].gapBefore).toBe(true);
    expect(flushed.slice(1).every((frame) => !frame.gapBefore)).toBe(true);
  });

  it("matches feature samples bitwise between live-sized chunks and a different slice", () => {
    const sourceRate = 48000;
    const pcm = tone(sourceRate, sourceRate);
    const live = new FeatureFrontend({
      feature: DEFAULT_FEATURE_CONFIG,
      sourceRate,
      maxLagHops: Infinity,
    });
    const offline = new FeatureFrontend({
      feature: DEFAULT_FEATURE_CONFIG,
      sourceRate,
      maxLagHops: Infinity,
    });
    const a = copyFrames(live, pcm, 1024);
    const b = copyFrames(offline, pcm, 1000);
    expect(b).toHaveLength(a.length);
    for (let i = 0; i < a.length; i++) {
      expect(b[i].endSample).toBe(a[i].endSample);
      expect(b[i].gapBefore).toBe(a[i].gapBefore);
      expect(b[i].timeMs).toBe(a[i].timeMs);
      const left = a[i].features;
      const right = b[i].features;
      for (let k = 0; k < left.length; k++) {
        if (left[k] !== right[k]) {
          throw new Error(`frame ${i} bin ${k}: ${left[k]} vs ${right[k]}`);
        }
      }
    }
  });
});
