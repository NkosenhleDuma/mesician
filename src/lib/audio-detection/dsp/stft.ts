import { Fft, hannPeriodic } from "./fft";

export type StftFrame = {
  frameIndex: number;
  /** Analysis-rate index, inclusive. */
  startSample: number;
  /** Analysis-rate index, exclusive. */
  endSample: number;
  gapBefore: boolean;
  /** Reused spectrum buffers. Copy if the values are retained past the next `computeNext`. */
  re: Float32Array;
  im: Float32Array;
  /** RMS and peak of the raw (pre-window) frame. */
  rms: number;
  peak: number;
};

/**
 * Overlapping Hann STFT. Frame ends sit on hop multiples relative to the stream
 * start, or to the first sample after a gap. The first frame after either needs
 * `fftSize` fresh samples. `re` / `im` are the forward FFT of the windowed frame.
 */
export class StftFramer {
  readonly fftSize: number;
  readonly hop: number;
  private readonly ringSize: number;
  private readonly ring: Float32Array;
  private readonly window: Float32Array;
  private readonly fft: Fft;
  private readonly re: Float32Array;
  private readonly im: Float32Array;
  private writePos = 0;
  private written = 0;
  private contiguousFrom = 0;
  private nextEnd: number;
  private pendingGap = false;
  private frameIndex = 0;
  /** When set, frames that end at or before this sample are still emitted, then a gap opens. */
  private deferredGapAt: number | null = null;

  constructor(cfg: { fftSize: number; hop: number; ringSize?: number }) {
    if (!Number.isInteger(cfg.fftSize) || cfg.fftSize < 2 || (cfg.fftSize & (cfg.fftSize - 1)) !== 0) {
      throw new Error("fftSize must be a power of two");
    }
    if (!Number.isInteger(cfg.hop) || cfg.hop < 1) throw new Error("hop must be a positive integer");
    const ringSize = cfg.ringSize ?? 65536;
    if (!Number.isInteger(ringSize) || ringSize < cfg.fftSize) {
      throw new Error("ringSize must be an integer >= fftSize");
    }
    this.fftSize = cfg.fftSize;
    this.hop = cfg.hop;
    this.ringSize = ringSize;
    this.ring = new Float32Array(ringSize);
    this.window = hannPeriodic(cfg.fftSize);
    this.fft = new Fft(cfg.fftSize);
    this.re = new Float32Array(cfg.fftSize);
    this.im = new Float32Array(cfg.fftSize);
    this.nextEnd = this.align(cfg.fftSize);
  }

  /** Total analysis samples written. */
  get newestSample(): number {
    return this.written;
  }

  /** `endSample` of the next frame that will be computed. */
  nextFrameEnd(): number {
    return this.nextEnd;
  }

  /** Append `count` analysis-rate samples. */
  write(samples: Float32Array, count: number): void {
    const ring = this.ring;
    const ringSize = this.ringSize;
    let writePos = this.writePos;
    const n = Math.min(count, samples.length);
    for (let i = 0; i < n; i++) {
      ring[writePos] = samples[i];
      writePos++;
      if (writePos === ringSize) writePos = 0;
    }
    this.writePos = writePos;
    this.written += n;
  }

  /**
   * The next frame needs `fftSize` samples that arrive after this call, and carries `gapBefore`.
   * Frames already complete in the samples written so far are still returned first.
   */
  markGap(): void {
    if (this.nextEnd > this.written) this.openGap(this.written);
    else this.deferredGapAt = this.written;
  }

  /** Drop frames that would end before `endSample`. The next frame carries `gapBefore`. */
  skipTo(endSample: number): void {
    if (this.deferredGapAt !== null && endSample > this.deferredGapAt) {
      this.contiguousFrom = this.deferredGapAt;
      this.nextEnd = this.contiguousFrom;
      this.deferredGapAt = null;
      this.pendingGap = true;
    }
    if (endSample <= this.nextEnd) return;
    const minEnd = Math.max(endSample, this.contiguousFrom + this.fftSize);
    const aligned = this.align(minEnd);
    if (aligned <= this.nextEnd) return;
    this.nextEnd = aligned;
    this.pendingGap = true;
  }

  reset(): void {
    this.ring.fill(0);
    this.writePos = 0;
    this.written = 0;
    this.contiguousFrom = 0;
    this.nextEnd = this.align(this.fftSize);
    this.pendingGap = false;
    this.frameIndex = 0;
    this.deferredGapAt = null;
    this.re.fill(0);
    this.im.fill(0);
  }

  /** The next frame, or null when not enough samples have arrived. */
  computeNext(): StftFrame | null {
    this.promoteDeferredGap();
    if (this.written < this.nextEnd) return null;
    const end = this.nextEnd;
    const start = end - this.fftSize;
    if (start < this.contiguousFrom || start < this.written - this.ringSize) {
      const oldest = Math.max(this.contiguousFrom, this.written - this.ringSize);
      this.nextEnd = this.align(oldest + this.fftSize);
      this.pendingGap = true;
      if (this.nextEnd <= end) this.nextEnd = end + this.hop;
      return this.written >= this.nextEnd ? this.computeNext() : null;
    }

    const fftSize = this.fftSize;
    const re = this.re;
    const im = this.im;
    const window = this.window;
    let sumSq = 0;
    let peak = 0;
    for (let i = 0; i < fftSize; i++) {
      const x = this.sampleAt(start + i);
      const ax = x < 0 ? -x : x;
      if (ax > peak) peak = ax;
      sumSq += x * x;
      re[i] = x * window[i];
      im[i] = 0;
    }
    this.fft.transform(re, im);

    const frame: StftFrame = {
      frameIndex: this.frameIndex,
      startSample: start,
      endSample: end,
      gapBefore: this.pendingGap,
      re,
      im,
      rms: Math.sqrt(sumSq / fftSize),
      peak,
    };
    this.frameIndex += 1;
    this.pendingGap = false;
    this.nextEnd = end + this.hop;
    return frame;
  }

  private openGap(at: number): void {
    this.contiguousFrom = at;
    this.nextEnd = this.align(at + this.fftSize);
    this.pendingGap = true;
    this.deferredGapAt = null;
  }

  private promoteDeferredGap(): void {
    if (this.deferredGapAt !== null && this.nextEnd > this.deferredGapAt) {
      this.openGap(this.deferredGapAt);
    }
  }

  /** Next frame end on the hop grid that starts at `contiguousFrom`. */
  private align(end: number): number {
    const rel = end - this.contiguousFrom;
    const hops = Math.ceil(rel / this.hop);
    return this.contiguousFrom + hops * this.hop;
  }

  private sampleAt(index: number): number {
    const age = this.written - 1 - index;
    let pos = this.writePos - 1 - age;
    const ringSize = this.ringSize;
    pos %= ringSize;
    if (pos < 0) pos += ringSize;
    return this.ring[pos];
  }
}
