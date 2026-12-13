import { detectPitchHz } from "@/lib/tuner/continuous-pitch";

/** Median. Even counts use the average of the two central values. */
export function medianOf(values: ArrayLike<number>): number {
  const n = values.length;
  if (n === 0) return 0;
  const sorted = new Float64Array(n);
  for (let i = 0; i < n; i++) sorted[i] = values[i];
  sorted.sort();
  const mid = Math.floor(n / 2);
  if (n % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Collects raw feature frames until `durationMs` of hops have arrived.
 * The spectrum is the per-bin median. `rms` is the median frame RMS.
 */
export class NoiseMeasurer {
  private readonly needed: number;
  private readonly collected: Float32Array[] = [];
  private readonly rmsValues: number[] = [];

  constructor(
    private readonly F: number,
    durationMs: number,
    hop: number,
    sr: number,
  ) {
    const frames = (durationMs / 1000) * (sr / hop);
    this.needed = Math.max(1, Math.ceil(frames));
  }

  /** Copies `features`. Returns true once enough frames have arrived. */
  pushFrame(features: Float32Array, rms: number): boolean {
    const copy = new Float32Array(this.F);
    copy.set(features.subarray(0, this.F));
    this.collected.push(copy);
    this.rmsValues.push(rms);
    return this.collected.length >= this.needed;
  }

  result(): { spectrum: Float32Array; rms: number; frames: Float32Array; n: number } {
    const n = this.collected.length;
    const frames = new Float32Array(n * this.F);
    const spectrum = new Float32Array(this.F);
    const column = new Float64Array(n);
    for (let bin = 0; bin < this.F; bin++) {
      for (let i = 0; i < n; i++) column[i] = this.collected[i][bin];
      spectrum[bin] = medianOf(column.subarray(0, n));
    }
    for (let i = 0; i < n; i++) frames.set(this.collected[i], i * this.F);
    return { spectrum, rms: medianOf(this.rmsValues), frames, n };
  }
}

/** YIN on the last 2048 samples, plus the RMS of that window. */
export function probePitchWindow(
  pcm: Float32Array,
  sampleRate: number,
): { hz: number | null; confidence: number; rms: number } {
  const count = Math.min(2048, pcm.length);
  const window = pcm.subarray(pcm.length - count);
  let sum = 0;
  for (let i = 0; i < window.length; i++) sum += window[i] * window[i];
  const rms = window.length === 0 ? 0 : Math.sqrt(sum / window.length);
  const hit = detectPitchHz(window, sampleRate);
  return { hz: hit?.hz ?? null, confidence: hit?.confidence ?? 0, rms };
}
