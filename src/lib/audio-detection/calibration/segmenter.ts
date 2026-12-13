import type { CalibrationConfig, FeatureConfig } from "@/lib/audio-detection/shared/config";

export type CapturedPluck = {
  /** Analysis rate, from `onset - preRoll` to the end of the capture. */
  pcm: Float32Array;
  /** Index of the onset within `pcm`. This is `preRoll` when the history was available. */
  onsetIndex: number;
  endReason: "post-window" | "next-onset";
  firstFlux: number;
  secondOnset: boolean;
  clippedSource: boolean;
};

type ActiveCapture = {
  onsetSample: number;
  firstFlux: number;
  endSample: number;
  endReason: "post-window" | "next-onset";
  secondOnset: boolean;
};

/**
 * Cuts one pluck out of the analysis-rate stream.
 * Pre-roll is `fftSize + pluckPreMs` so attack frames have a full window.
 */
export class PluckSegmenter {
  readonly preRoll: number;
  private readonly sr: number;
  private readonly postSamples: number;
  private readonly secondWindowSamples: number;
  private readonly fluxRatio: number;
  private readonly cutSamples: number;
  private readonly ring: Float32Array;
  private written = 0;
  private armed = false;
  private armUntil = Number.POSITIVE_INFINITY;
  private active: ActiveCapture | null = null;
  private clips: Array<{ start: number; end: number }> = [];

  constructor(cfg: CalibrationConfig, feature: FeatureConfig) {
    this.sr = feature.analysisRate;
    this.preRoll = feature.fftSize + Math.round((cfg.pluckPreMs * this.sr) / 1000);
    this.postSamples = Math.round((cfg.pluckPostMs * this.sr) / 1000);
    this.secondWindowSamples = Math.round((cfg.secondOnsetWindowMs * this.sr) / 1000);
    this.fluxRatio = cfg.secondOnsetFluxRatio;
    this.cutSamples = Math.round(0.02 * this.sr);
    this.ring = new Float32Array(this.sr * 3);
  }

  pushSamples(samples: Float32Array, count: number, firstAnalysisSample: number): void {
    const n = Math.min(count, samples.length);
    for (let i = 0; i < n; i++) {
      const abs = firstAnalysisSample + i;
      if (abs < 0) continue;
      this.ring[abs % this.ring.length] = samples[i];
    }
    const end = firstAnalysisSample + n;
    if (end > this.written) this.written = end;
  }

  /** Ignore onsets before `nowAnalysisSample + armDelayMs`. */
  arm(nowAnalysisSample: number, armDelayMs: number): void {
    this.armed = true;
    this.armUntil = nowAnalysisSample + Math.round((armDelayMs * this.sr) / 1000);
    this.active = null;
  }

  disarm(): void {
    this.armed = false;
    this.active = null;
  }

  /** `analysisSample` is the first clipped analysis sample. `count` defaults to 1. */
  noteSourceClipped(analysisSample: number, count = 1): void {
    this.clips.push({ start: analysisSample, end: analysisSample + Math.max(1, count) });
  }

  pushOnset(onset: { sample: number; flux: number }): void {
    if (!this.armed || onset.sample < this.armUntil) return;
    if (this.active && this.written >= this.active.endSample) return;
    if (!this.active) {
      this.active = {
        onsetSample: onset.sample,
        firstFlux: onset.flux,
        endSample: onset.sample + this.postSamples,
        endReason: "post-window",
        secondOnset: false,
      };
      return;
    }
    if (onset.sample <= this.active.onsetSample) return;
    if (onset.flux < this.fluxRatio * this.active.firstFlux) return;
    const delta = onset.sample - this.active.onsetSample;
    if (delta < this.secondWindowSamples) {
      this.active.secondOnset = true;
      return;
    }
    const cut = onset.sample - this.cutSamples;
    if (cut < this.active.endSample) {
      this.active.endSample = Math.max(this.active.onsetSample + 1, cut);
      this.active.endReason = "next-onset";
    }
  }

  /** Returns the capture once its end sample has been written, then clears it. */
  poll(): CapturedPluck | null {
    const active = this.active;
    if (!active || this.written < active.endSample) return null;
    const start = active.onsetSample - this.preRoll;
    const length = active.endSample - start;
    const pcm = new Float32Array(Math.max(0, length));
    for (let i = 0; i < pcm.length; i++) pcm[i] = this.sampleAt(start + i);
    const clippedSource = this.clips.some((clip) => clip.end > start && clip.start < active.endSample);
    this.active = null;
    const oldest = this.written - this.ring.length;
    this.clips = this.clips.filter((clip) => clip.end >= oldest);
    return {
      pcm,
      onsetIndex: this.preRoll,
      endReason: active.endReason,
      firstFlux: active.firstFlux,
      secondOnset: active.secondOnset,
      clippedSource,
    };
  }

  private sampleAt(abs: number): number {
    if (abs < 0 || abs >= this.written || abs < this.written - this.ring.length) return 0;
    const index = abs % this.ring.length;
    return this.ring[index < 0 ? index + this.ring.length : index];
  }
}
