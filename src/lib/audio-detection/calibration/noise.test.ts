import { describe, expect, it } from "vitest";
import { FeatureExtractor } from "@/lib/audio-detection/dsp/features";
import { Fft, hannPeriodic } from "@/lib/audio-detection/dsp/fft";
import { DEFAULT_FEATURE_CONFIG, type FeatureConfig } from "@/lib/audio-detection/shared/config";
import { featureBinRange } from "@/lib/audio-detection/shared/fingerprint";
import { synthPluck } from "@/lib/audio-detection/dsp/__test-utils__/synth";
import { floatToInt16, int16ToFloat } from "./pcm";
import { NoiseMeasurer, probePitchWindow } from "./noise";

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussian(rng: () => number): number {
  const u = Math.max(rng(), 1e-12);
  const v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

describe("pcm", () => {
  it("maps full scale to int16 and back", () => {
    const pcm = new Float32Array([0, 1, -1, 0.5, 2, -2]);
    const encoded = floatToInt16(pcm);
    expect(encoded[1]).toBe(32767);
    expect(encoded[2]).toBe(-32767);
    expect(encoded[4]).toBe(32767);
    expect(encoded[5]).toBe(-32768);
    const decoded = int16ToFloat(encoded);
    expect(decoded[0]).toBe(0);
    expect(decoded[1]).toBeCloseTo(1, 5);
    expect(decoded[3]).toBeCloseTo(0.5, 4);
  });
});

describe("NoiseMeasurer", () => {
  it("matches the Hann-windowed white-noise median", () => {
    const feature: FeatureConfig = { ...DEFAULT_FEATURE_CONFIG, fftSize: 2048, hop: 512, fMaxHz: 2000 };
    const { F, binLo } = featureBinRange(feature);
    const extractor = new FeatureExtractor(feature);
    const fft = new Fft(feature.fftSize);
    const window = hannPeriodic(feature.fftSize);
    let windowEnergy = 0;
    for (let i = 0; i < window.length; i++) windowEnergy += window[i] * window[i];
    const sigma = 0.05;
    const expected = sigma * Math.sqrt(windowEnergy) * Math.sqrt(Math.log(2)) * extractor.magnitudeScale();
    const frames = 240;
    const pcm = new Float32Array(feature.fftSize + (frames - 1) * feature.hop);
    const rng = mulberry32(0x4e4c53);
    for (let i = 0; i < pcm.length; i++) pcm[i] = gaussian(rng) * sigma;
    let signalEnergy = 0;
    for (let i = 0; i < pcm.length; i++) signalEnergy += pcm[i] * pcm[i];
    const signalRms = Math.sqrt(signalEnergy / pcm.length);

    const measurer = new NoiseMeasurer(F, (frames * feature.hop * 1000) / feature.analysisRate, feature.hop, feature.analysisRate);
    const re = new Float32Array(feature.fftSize);
    const im = new Float32Array(feature.fftSize);
    const features = new Float32Array(F);
    for (let index = 0; index < frames; index++) {
      const end = feature.fftSize + index * feature.hop;
      const start = end - feature.fftSize;
      let sum = 0;
      for (let i = 0; i < feature.fftSize; i++) {
        const sample = pcm[start + i];
        sum += sample * sample;
        re[i] = sample * window[i];
        im[i] = 0;
      }
      fft.transform(re, im);
      extractor.extract({ frameIndex: index, startSample: start, endSample: end, gapBefore: false, re, im, rms: 0, peak: 0 }, features);
      measurer.pushFrame(features, Math.sqrt(sum / feature.fftSize));
    }
    const result = measurer.result();
    expect(result.n).toBe(frames);
    expect(result.frames.length).toBe(frames * F);
    const midStart = Math.floor(F / 4);
    const midEnd = Math.floor((3 * F) / 4);
    const mid: number[] = [];
    for (let i = midStart; i < midEnd; i++) mid.push(result.spectrum[i]);
    mid.sort((a, b) => a - b);
    const midMedian = mid[Math.floor(mid.length / 2)];
    expect(Math.abs(midMedian - expected) / expected).toBeLessThan(0.1);
    expect(binLo).toBeGreaterThan(0);
    expect(Math.abs(result.rms - signalRms) / signalRms).toBeLessThan(0.02);
  });
});

describe("probePitchWindow", () => {
  it("reads a synthetic A2 within a few cents", () => {
    const sr = 22050;
    const pcm = synthPluck(45, 0, 0.5, sr);
    const probed = probePitchWindow(pcm.subarray(2000, 2000 + 2048), sr);
    expect(probed.hz).not.toBeNull();
    const cents = 1200 * Math.log2((probed.hz ?? 0) / 110);
    // The shared YIN parabolic step reads this harmonic pluck about 8 cents sharp.
    expect(Math.abs(cents)).toBeLessThan(10);
    expect(probed.confidence).toBeGreaterThan(0.5);
    expect(probed.rms).toBeGreaterThan(0.01);
  });
});
