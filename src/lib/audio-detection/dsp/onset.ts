import { Fft, hannPeriodic } from "./fft";

export type Onset = {
  /** Analysis-rate sample index of the onset. */
  sample: number;
  flux: number;
  threshold: number;
  rms: number;
};

export type OnsetOptions = {
  fftSize?: number;
  hop?: number;
  medianLen?: number;
  factor?: number;
  delta?: number;
  minIntervalMs?: number;
  gamma?: number;
  maxHz?: number;
  absRmsGate?: number;
};

const ANALYSIS_RATE = 22050;
const RING_SIZE = 4096;

/**
 * Spectral-flux onset detector at 22 050 Hz.
 * A frame is reported one hop late, at `frameEnd - hop/2`.
 */
export class OnsetDetector {
  private readonly fftSize: number;
  private readonly hop: number;
  private readonly medianLen: number;
  private readonly factor: number;
  private readonly delta: number;
  private readonly minIntervalSamples: number;
  private readonly gamma: number;
  private readonly absRmsGate: number;
  private readonly binHi: number;
  private readonly ring: Float32Array;
  private readonly window: Float32Array;
  private readonly fft: Fft;
  private readonly re: Float32Array;
  private readonly im: Float32Array;
  private readonly spectrum: Float32Array;
  private readonly prevSpectrum: Float32Array;
  private readonly fluxHist: Float32Array;
  private readonly scratch: Float32Array;

  private writePos = 0;
  private written = 0;
  private contiguousFrom = 0;
  private nextEnd: number;
  private hasPrevSpectrum = false;
  private fluxCount = 0;
  private fluxPos = 0;
  private prev2Flux = 0;
  private prev2Valid = false;
  private prevFlux = 0;
  private prevThreshold = 0;
  private prevRms = 0;
  private prevEnd = 0;
  private prevValid = false;
  private hold = 0;
  private lastOnsetSample = Number.NEGATIVE_INFINITY;
  private noiseRms: number | null = null;

  constructor(opts?: OnsetOptions) {
    const fftSize = opts?.fftSize ?? 1024;
    const hop = opts?.hop ?? 256;
    const medianLen = opts?.medianLen ?? 32;
    this.fftSize = fftSize;
    this.hop = hop;
    this.medianLen = medianLen;
    this.factor = opts?.factor ?? 2;
    this.delta = opts?.delta ?? 1e-4;
    this.minIntervalSamples = ((opts?.minIntervalMs ?? 50) * ANALYSIS_RATE) / 1000;
    this.gamma = opts?.gamma ?? 100;
    this.absRmsGate = opts?.absRmsGate ?? 0.003;
    const maxHz = opts?.maxHz ?? 5000;
    this.binHi = Math.max(1, Math.floor((maxHz * fftSize) / ANALYSIS_RATE));
    this.ring = new Float32Array(RING_SIZE);
    this.window = hannPeriodic(fftSize);
    this.fft = new Fft(fftSize);
    this.re = new Float32Array(fftSize);
    this.im = new Float32Array(fftSize);
    this.spectrum = new Float32Array(this.binHi + 1);
    this.prevSpectrum = new Float32Array(this.binHi + 1);
    this.fluxHist = new Float32Array(medianLen);
    this.scratch = new Float32Array(medianLen);
    this.nextEnd = fftSize;
  }

  /** `gate = max(absRmsGate, noiseRms * 4)` when a noise RMS is set. */
  setNoiseRms(rms: number | null): void {
    this.noiseRms = rms;
  }

  /**
   * Append analysis-rate samples. Onsets detected while consuming this chunk
   * are returned (usually none, sometimes one).
   */
  write(samples: Float32Array, count: number): Onset[] {
    const found: Onset[] = [];
    const n = Math.min(count, samples.length);
    for (let i = 0; i < n; i++) {
      this.ring[this.writePos] = samples[i];
      this.writePos++;
      if (this.writePos === RING_SIZE) this.writePos = 0;
      this.written++;
      while (this.written >= this.nextEnd) {
        const onset = this.consumeFrame();
        if (onset) found.push(onset);
      }
    }
    return found;
  }

  /** Drop history across the discontinuity and wait `medianLen/4` frames before detecting. */
  markGap(): void {
    this.contiguousFrom = this.written;
    this.nextEnd = this.align(this.written + this.fftSize);
    this.hasPrevSpectrum = false;
    this.prevValid = false;
    this.prev2Valid = false;
    this.hold = Math.floor(this.medianLen / 4);
  }

  reset(): void {
    this.ring.fill(0);
    this.writePos = 0;
    this.written = 0;
    this.contiguousFrom = 0;
    this.nextEnd = this.fftSize;
    this.hasPrevSpectrum = false;
    this.fluxCount = 0;
    this.fluxPos = 0;
    this.fluxHist.fill(0);
    this.prevValid = false;
    this.prev2Valid = false;
    this.hold = 0;
    this.lastOnsetSample = Number.NEGATIVE_INFINITY;
    this.spectrum.fill(0);
    this.prevSpectrum.fill(0);
  }

  private consumeFrame(): Onset | null {
    const end = this.nextEnd;
    const start = end - this.fftSize;
    if (start < this.contiguousFrom) {
      this.nextEnd = this.align(this.contiguousFrom + this.fftSize);
      return null;
    }

    const fftSize = this.fftSize;
    let sumSq = 0;
    const re = this.re;
    const im = this.im;
    const window = this.window;
    for (let i = 0; i < fftSize; i++) {
      const x = this.sampleAt(start + i);
      sumSq += x * x;
      re[i] = x * window[i];
      im[i] = 0;
    }
    const rms = Math.sqrt(sumSq / fftSize);
    this.fft.transform(re, im);

    const gamma = this.gamma;
    const spectrum = this.spectrum;
    const binHi = this.binHi;
    for (let k = 1; k <= binHi; k++) {
      spectrum[k] = Math.log(1 + gamma * Math.hypot(re[k], im[k]));
    }

    let flux = 0;
    if (this.hasPrevSpectrum) {
      const prev = this.prevSpectrum;
      for (let k = 1; k <= binHi; k++) {
        const diff = spectrum[k] - prev[k];
        if (diff > 0) flux += diff;
      }
    }
    this.prevSpectrum.set(spectrum);
    this.hasPrevSpectrum = true;

    this.pushFlux(flux);
    const threshold = this.median() * this.factor + this.delta;

    let onset: Onset | null = null;
    const gate = this.noiseRms == null ? this.absRmsGate : Math.max(this.absRmsGate, this.noiseRms * 4);
    if (this.hold > 0) {
      this.hold--;
    } else if (
      this.prevValid &&
      this.prev2Valid &&
      this.prevFlux > this.prev2Flux &&
      this.prevFlux >= flux &&
      this.prevFlux > this.prevThreshold &&
      this.prevRms >= gate
    ) {
      const sample = this.prevEnd - this.hop / 2;
      if (sample - this.lastOnsetSample >= this.minIntervalSamples) {
        onset = {
          sample,
          flux: this.prevFlux,
          threshold: this.prevThreshold,
          rms: this.prevRms,
        };
        this.lastOnsetSample = sample;
      }
    }

    this.prev2Flux = this.prevFlux;
    this.prev2Valid = this.prevValid;
    this.prevFlux = flux;
    this.prevThreshold = threshold;
    this.prevRms = rms;
    this.prevEnd = end;
    this.prevValid = true;
    this.nextEnd = end + this.hop;
    return onset;
  }

  private align(end: number): number {
    const rel = end - this.contiguousFrom;
    const hops = Math.ceil(rel / this.hop);
    return this.contiguousFrom + hops * this.hop;
  }

  private sampleAt(index: number): number {
    const age = this.written - 1 - index;
    let pos = this.writePos - 1 - age;
    pos %= RING_SIZE;
    if (pos < 0) pos += RING_SIZE;
    return this.ring[pos];
  }

  private pushFlux(value: number): void {
    this.fluxHist[this.fluxPos] = value;
    this.fluxPos++;
    if (this.fluxPos === this.medianLen) this.fluxPos = 0;
    if (this.fluxCount < this.medianLen) this.fluxCount++;
  }

  private median(): number {
    const n = this.fluxCount;
    if (n === 0) return 0;
    const scratch = this.scratch;
    if (n < this.medianLen) {
      for (let i = 0; i < n; i++) scratch[i] = this.fluxHist[i];
    } else {
      scratch.set(this.fluxHist);
    }
    const slice = scratch.subarray(0, n);
    slice.sort();
    const mid = n >> 1;
    if (n & 1) return slice[mid];
    return 0.5 * (slice[mid - 1] + slice[mid]);
  }
}
