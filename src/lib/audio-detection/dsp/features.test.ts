import { describe, expect, it } from "vitest";
import { DEFAULT_FEATURE_CONFIG, type FeatureConfig } from "@/lib/audio-detection/shared/config";
import { FeatureExtractor } from "./features";
import { StftFramer } from "./stft";

function frameForSine(cfg: FeatureConfig, amplitude: number, bin: number) {
  const freq = (bin * cfg.analysisRate) / cfg.fftSize;
  const samples = new Float32Array(cfg.fftSize);
  for (let i = 0; i < samples.length; i++) {
    samples[i] = amplitude * Math.sin((2 * Math.PI * freq * i) / cfg.analysisRate);
  }
  const framer = new StftFramer({ fftSize: cfg.fftSize, hop: cfg.hop });
  framer.write(samples, samples.length);
  const frame = framer.computeNext();
  if (!frame) throw new Error("expected a frame");
  return frame;
}

describe("FeatureExtractor", () => {
  const amplitude = 0.5;
  const bin = Math.round((440 * DEFAULT_FEATURE_CONFIG.fftSize) / DEFAULT_FEATURE_CONFIG.analysisRate);

  it("uses the default bin range", () => {
    const extractor = new FeatureExtractor(DEFAULT_FEATURE_CONFIG);
    expect(extractor.F).toBe(1479);
    expect(extractor.binLo).toBe(8);
    expect(extractor.binHi).toBe(1486);
  });

  it("peaks at the rounded 440 Hz bin with magnitude about A", () => {
    const extractor = new FeatureExtractor(DEFAULT_FEATURE_CONFIG);
    const frame = frameForSine(DEFAULT_FEATURE_CONFIG, amplitude, bin);
    const out = new Float32Array(extractor.F);
    extractor.extract(frame, out);
    let peakIndex = 0;
    for (let i = 1; i < out.length; i++) {
      if (out[i] > out[peakIndex]) peakIndex = i;
    }
    expect(peakIndex).toBe(bin - extractor.binLo);
    expect(Math.abs(out[peakIndex] - amplitude) / amplitude).toBeLessThan(0.03);
  });

  it("squares magnitude when the representation is power", () => {
    const powerCfg: FeatureConfig = { ...DEFAULT_FEATURE_CONFIG, representation: "power" };
    const magnitude = new Float32Array(new FeatureExtractor(DEFAULT_FEATURE_CONFIG).F);
    const power = new Float32Array(magnitude.length);
    const frame = frameForSine(DEFAULT_FEATURE_CONFIG, amplitude, bin);
    new FeatureExtractor(DEFAULT_FEATURE_CONFIG).extract(frame, magnitude);
    new FeatureExtractor(powerCfg).extract(frame, power);
    for (let i = 0; i < magnitude.length; i++) {
      expect(power[i]).toBeCloseTo(magnitude[i] * magnitude[i], 5);
    }
  });

  it("clips noise subtraction at zero", () => {
    const cfg: FeatureConfig = { ...DEFAULT_FEATURE_CONFIG, noiseSubtract: true, noiseSubtractFactor: 1 };
    const extractor = new FeatureExtractor(cfg);
    const frame = frameForSine(cfg, amplitude, bin);
    const floor = new Float32Array(extractor.F);
    floor.fill(1e3);
    extractor.setNoiseFloor(floor);
    const out = new Float32Array(extractor.F);
    extractor.extract(frame, out);
    for (let i = 0; i < out.length; i++) expect(out[i]).toBe(0);

    floor.fill(0);
    const index = bin - extractor.binLo;
    floor[index] = amplitude;
    extractor.extract(frame, out);
    expect(out[index]).toBeGreaterThanOrEqual(0);
    expect(out[index]).toBeLessThan(amplitude * 0.1);
  });

  it("writes into an offset of a larger buffer and applies weights", () => {
    const extractor = new FeatureExtractor(DEFAULT_FEATURE_CONFIG);
    const frame = frameForSine(DEFAULT_FEATURE_CONFIG, amplitude, bin);
    const direct = new Float32Array(extractor.F);
    extractor.extract(frame, direct);

    const big = new Float32Array(extractor.F + 10);
    big.fill(-1);
    extractor.extract(frame, big, 4);
    expect(big[3]).toBe(-1);
    expect(big[4 + extractor.F]).toBe(-1);
    for (let i = 0; i < extractor.F; i++) expect(big[4 + i]).toBe(direct[i]);

    const weights = new Float32Array(extractor.F);
    weights.fill(0.5);
    extractor.setWeights(weights);
    extractor.extract(frame, direct);
    const index = bin - extractor.binLo;
    expect(direct[index]).toBeCloseTo(amplitude * 0.5, 2);
  });
});
