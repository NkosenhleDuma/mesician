import type { FrameSummary } from "@/lib/audio-detection/detector/detector";
import type { Fft } from "@/lib/audio-detection/dsp/fft";
import type { FeatureExtractor } from "@/lib/audio-detection/dsp/features";
import type { CellKey } from "@/lib/audio-detection/profiles/schema";
import type { ColumnInfo, TemplateVariant } from "@/lib/audio-detection/shared/types";

export type TraceSpan = { startSample: number; endSample: number };

export type TraceContribution = {
  col: number;
  key: CellKey;
  variant: TemplateVariant;
  values: Float32Array;
};

export type FrameDetail = {
  observed: Float32Array;
  reconstructed: Float32Array;
  residual: Float32Array;
  h: Float32Array;
  contributions: TraceContribution[];
  weightedObjective: number;
};

export type TraceRange = {
  summaries: FrameSummary[];
  /** Length `(to - from) * K`. */
  activations: Float32Array;
  /** Length `(to - from) * P`. */
  positionActivations: Float32Array;
};

type Slot = {
  summary: FrameSummary;
  startSample: number;
  endSample: number;
};

/**
 * Analysis-rate samples plus per-frame coefficients.
 * Live stores are rings. Offline stores grow so a recording is kept whole.
 * `frameDetail` re-windows the stored samples, so the observed vector matches
 * the features the solver saw.
 */
export class TraceStore {
  readonly K: number;
  readonly P: number;
  readonly fftSize: number;
  readonly hop: number;
  readonly ring: boolean;
  private capacity: number;
  private summaries: Array<Slot | undefined>;
  private h: Float32Array;
  private positions: Float32Array;
  private frameOfSlot: Int32Array;
  private write = 0;
  private filled = 0;
  private samples: Float32Array;
  private readonly sampleCapacity: number;
  /** Exclusive end of the newest stored analysis sample. */
  private sampleEnd = 0;
  private columnMap: ColumnInfo[] = [];

  constructor(opts: {
    K: number;
    P: number;
    capacityFrames: number;
    fftSize: number;
    hop: number;
    keepAnalysisSamples?: boolean;
    ring?: boolean;
  }) {
    if (opts.K < 1 || opts.P < 0) throw new Error("K and P must be valid");
    if (opts.capacityFrames < 1) throw new Error("capacityFrames must be positive");
    this.K = opts.K;
    this.P = opts.P;
    this.fftSize = opts.fftSize;
    this.hop = opts.hop;
    this.ring = opts.ring ?? false;
    this.capacity = opts.capacityFrames;
    this.summaries = new Array(this.capacity);
    this.h = new Float32Array(this.capacity * opts.K);
    this.positions = new Float32Array(this.capacity * opts.P);
    this.frameOfSlot = new Int32Array(this.capacity);
    this.frameOfSlot.fill(-1);
    const sampleNeed = opts.keepAnalysisSamples === false ? 0 : opts.capacityFrames * opts.hop + opts.fftSize;
    this.sampleCapacity = Math.max(opts.fftSize, sampleNeed);
    this.samples = new Float32Array(this.ring ? this.sampleCapacity : Math.max(opts.fftSize, 1024));
  }

  setColumnMap(columnMap: ColumnInfo[]): void {
    this.columnMap = columnMap;
  }

  reset(): void {
    this.summaries = new Array(this.capacity);
    this.h.fill(0);
    this.positions.fill(0);
    this.frameOfSlot.fill(-1);
    this.write = 0;
    this.filled = 0;
    this.sampleEnd = 0;
  }

  pushSamples(samples: Float32Array, count: number, first: number): void {
    const n = Math.min(count, samples.length);
    if (n <= 0) return;
    if (this.ring) {
      for (let i = 0; i < n; i++) this.samples[(first + i) % this.sampleCapacity] = samples[i];
    } else {
      const end = first + n;
      if (end > this.samples.length) this.growSamples(end);
      this.samples.set(samples.subarray(0, n), first);
    }
    this.sampleEnd = Math.max(this.sampleEnd, first + n);
  }

  /**
   * Store one solved frame. `h` and `positionActivations` are copied.
   * Pass the analysis samples that arrived since the previous frame, or an
   * empty buffer when those samples were already stored with `pushSamples`.
   */
  append(
    summary: FrameSummary,
    h: Float64Array,
    positionActivations: Float32Array,
    analysisSamples: Float32Array,
    firstSample: number,
    count: number,
    span: TraceSpan,
  ): void {
    if (count > 0) this.pushSamples(analysisSamples, count, firstSample);
    this.appendFrame(summary, h, positionActivations, span);
  }

  appendFrame(summary: FrameSummary, h: Float64Array, positionActivations: Float32Array, span: TraceSpan): void {
    const slot = this.claim(summary.frameIndex);
    this.summaries[slot] = {
      summary: cloneSummary(summary),
      startSample: span.startSample,
      endSample: span.endSample,
    };
    this.frameOfSlot[slot] = summary.frameIndex;
    const hOff = slot * this.K;
    for (let col = 0; col < this.K; col++) this.h[hOff + col] = col < h.length ? h[col] : 0;
    const pOff = slot * this.P;
    if (this.P > 0) {
      this.positions.fill(0, pOff, pOff + this.P);
      const n = Math.min(this.P, positionActivations.length);
      this.positions.set(positionActivations.subarray(0, n), pOff);
    }
  }

  has(frameIndex: number): boolean {
    return this.slotFor(frameIndex) !== undefined;
  }

  frameDetail(
    frameIndex: number,
    extractor: FeatureExtractor,
    fft: Fft,
    window: Float32Array,
    columns: Float32Array,
    F: number,
    topN: number,
  ): FrameDetail {
    const slot = this.slotFor(frameIndex);
    const stored = slot === undefined ? undefined : this.summaries[slot];
    if (slot === undefined || !stored) throw new Error(`frame ${frameIndex} is not in the trace`);
    if (fft.n !== this.fftSize || window.length !== this.fftSize) throw new Error("FFT size does not match the trace");
    if (extractor.F !== F) throw new Error("feature length does not match");

    const observed = new Float32Array(F);
    const re = new Float32Array(this.fftSize);
    const im = new Float32Array(this.fftSize);
    const start = stored.endSample - this.fftSize;
    for (let i = 0; i < this.fftSize; i++) {
      re[i] = this.sampleAt(start + i) * window[i];
    }
    fft.transform(re, im);
    extractor.extract({ frameIndex, startSample: start, endSample: stored.endSample, gapBefore: stored.summary.gapBefore, re, im, rms: 0, peak: 0 }, observed);

    const h = this.h.subarray(slot * this.K, (slot + 1) * this.K).slice();
    const reconstructed = new Float32Array(F);
    const residual = new Float32Array(F);
    for (let bin = 0; bin < F; bin++) {
      let acc = 0;
      for (let col = 0; col < this.K; col++) acc += h[col] * columns[col * F + bin];
      reconstructed[bin] = acc;
      residual[bin] = observed[bin] - acc;
    }

    const order = [...h.keys()].sort((a, b) => h[b] - h[a] || a - b);
    const contributions: TraceContribution[] = [];
    const limit = Math.max(0, Math.min(topN, this.K));
    for (let n = 0; n < limit; n++) {
      const col = order[n];
      const info = this.columnMap[col];
      const values = new Float32Array(F);
      const coeff = h[col];
      const base = col * F;
      for (let bin = 0; bin < F; bin++) values[bin] = coeff * columns[base + bin];
      contributions.push({
        col,
        key: info ? `${info.string}:${info.fret}` : `${col}`,
        variant: info?.variant ?? "sustain",
        values,
      });
    }

    return {
      observed,
      reconstructed,
      residual,
      h,
      contributions,
      weightedObjective: stored.summary.objective,
    };
  }

  /** `to` is exclusive. Missing frames are zeroed so the length is `(to - from) * K`. */
  range(from: number, to: number): TraceRange {
    const count = Math.max(0, to - from);
    const summaries: FrameSummary[] = [];
    const activations = new Float32Array(count * this.K);
    const positionActivations = new Float32Array(count * this.P);
    for (let index = 0; index < count; index++) {
      const frameIndex = from + index;
      const slot = this.slotFor(frameIndex);
      const stored = slot === undefined ? undefined : this.summaries[slot];
      summaries.push(stored ? stored.summary : emptySummary(frameIndex));
      if (slot === undefined) continue;
      activations.set(this.h.subarray(slot * this.K, (slot + 1) * this.K), index * this.K);
      if (this.P > 0) {
        positionActivations.set(this.positions.subarray(slot * this.P, (slot + 1) * this.P), index * this.P);
      }
    }
    return { summaries, activations, positionActivations };
  }

  private claim(frameIndex: number): number {
    const existing = this.slotFor(frameIndex);
    if (existing !== undefined) return existing;
    if (!this.ring) {
      if (frameIndex >= this.capacity) this.growFrames(frameIndex + 1);
      if (this.filled <= frameIndex) this.filled = frameIndex + 1;
      return frameIndex;
    }
    const slot = this.write;
    this.write = (this.write + 1) % this.capacity;
    if (this.filled < this.capacity) this.filled += 1;
    return slot;
  }

  private slotFor(frameIndex: number): number | undefined {
    if (!this.ring) {
      if (frameIndex < 0 || frameIndex >= this.filled) return undefined;
      return this.summaries[frameIndex] ? frameIndex : undefined;
    }
    if (this.filled === 0) return undefined;
    const oldest = this.filled < this.capacity ? 0 : this.write;
    for (let n = 0; n < this.filled; n++) {
      const slot = (oldest + n) % this.capacity;
      if (this.frameOfSlot[slot] === frameIndex) return slot;
    }
    return undefined;
  }

  private sampleAt(index: number): number {
    if (index < 0) return 0;
    if (this.ring) {
      if (index < this.sampleEnd - this.sampleCapacity || index >= this.sampleEnd) return 0;
      return this.samples[index % this.sampleCapacity];
    }
    if (index >= this.samples.length) return 0;
    return this.samples[index];
  }

  private growSamples(need: number): void {
    let next = Math.max(this.samples.length, 1024);
    while (next < need) next *= 2;
    const grown = new Float32Array(next);
    grown.set(this.samples);
    this.samples = grown;
  }

  private growFrames(need: number): void {
    let next = this.capacity;
    while (next < need) next *= 2;
    const summaries = new Array<Slot | undefined>(next);
    for (let i = 0; i < this.capacity; i++) summaries[i] = this.summaries[i];
    const h = new Float32Array(next * this.K);
    h.set(this.h);
    const positions = new Float32Array(next * this.P);
    positions.set(this.positions);
    const frameOfSlot = new Int32Array(next);
    frameOfSlot.fill(-1);
    frameOfSlot.set(this.frameOfSlot);
    this.summaries = summaries;
    this.h = h;
    this.positions = positions;
    this.frameOfSlot = frameOfSlot;
    this.capacity = next;
  }
}

function cloneSummary(summary: FrameSummary): FrameSummary {
  return {
    ...summary,
    positions: summary.positions.map((row) => ({ ...row })),
    pitches: summary.pitches.map((pitch) => ({ ...pitch, positions: [...pitch.positions] })),
    timings: { ...summary.timings },
  };
}

function emptySummary(frameIndex: number): FrameSummary {
  return {
    frameIndex,
    timeMs: 0,
    gapBefore: false,
    rms: 0,
    solverStatus: "silent",
    iterations: 0,
    converged: false,
    kkt: 0,
    objective: 0,
    relativeResidual: 0,
    gated: false,
    positions: [],
    pitches: [],
    timings: { featureMs: 0, solverMs: 0, decodeMs: 0 },
  };
}
