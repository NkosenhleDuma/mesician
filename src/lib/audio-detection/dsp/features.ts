import type { FeatureConfig } from "@/lib/audio-detection/shared/config";
import { featureBinRange } from "@/lib/audio-detection/shared/fingerprint";
import { hannPeriodic } from "./fft";
import type { StftFrame } from "./stft";

/**
 * Maps one STFT frame onto F feature bins.
 * `extract` does not allocate and does not normalise the frame.
 */
export class FeatureExtractor {
  readonly F: number;
  readonly binLo: number;
  readonly binHi: number;
  private readonly representation: FeatureConfig["representation"];
  private readonly noiseSubtract: boolean;
  private readonly noiseSubtractFactor: number;
  private readonly scale: number;
  private noise: Float32Array | null = null;
  private weights: Float32Array | null = null;

  constructor(cfg: FeatureConfig) {
    const range = featureBinRange(cfg);
    this.F = range.F;
    this.binLo = range.binLo;
    this.binHi = range.binHi;
    this.representation = cfg.representation;
    this.noiseSubtract = cfg.noiseSubtract;
    this.noiseSubtractFactor = cfg.noiseSubtractFactor;
    const window = hannPeriodic(cfg.fftSize);
    let sum = 0;
    for (let i = 0; i < window.length; i++) sum += window[i];
    this.scale = 2 / sum;
  }

  /** `2 / Σ window`. */
  magnitudeScale(): number {
    return this.scale;
  }

  /** `spectrum` has length F and uses the same units as the extractor output. */
  setNoiseFloor(spectrum: Float32Array | null): void {
    if (spectrum && spectrum.length !== this.F) throw new Error("noise floor length must be F");
    this.noise = spectrum;
  }

  /** Null keeps every bin at unity gain. */
  setWeights(weights: Float32Array | null): void {
    if (weights && weights.length !== this.F) throw new Error("weights length must be F");
    this.weights = weights;
  }

  /** Writes F values at `out[offset]`. Noise is removed before weights. */
  extract(frame: StftFrame, out: Float32Array, offset = 0): void {
    const re = frame.re;
    const im = frame.im;
    const scale = this.scale;
    const power = this.representation === "power";
    const subtract = this.noiseSubtract && this.noise !== null;
    const noise = this.noise;
    const factor = this.noiseSubtractFactor;
    const weights = this.weights;
    const binLo = this.binLo;
    const n = this.F;
    for (let i = 0; i < n; i++) {
      const k = binLo + i;
      let v = Math.hypot(re[k], im[k]) * scale;
      if (power) v *= v;
      if (subtract && noise) v = Math.max(0, v - factor * noise[i]);
      if (weights) v *= weights[i];
      out[offset + i] = v;
    }
  }
}
