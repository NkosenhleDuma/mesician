export type ResamplerOptions = {
  /** Default 64. */
  tapsPerPhase?: number;
  /** Default 8. */
  kaiserBeta?: number;
  /** Fraction of the lower Nyquist. Default 0.9. */
  cutoff?: number;
};

/**
 * Streaming rational resampler. Output does not depend on how the input is chunked.
 * Equal rates copy through with zero group delay.
 */
export class StreamingResampler {
  readonly L: number;
  readonly M: number;
  /** `(tapsPerPhase * L - 1) / (2 * L)` input samples. Zero when rates match. */
  readonly groupDelayInputSamples: number;

  private readonly passthrough: boolean;
  private readonly tapsPerPhase: number;
  /** `bank[p * taps + k] = h[p + k * L]`. */
  private readonly bank: Float32Array;
  private readonly history: Float32Array;
  private histWrite = 0;
  private totalIn = 0;
  private nOut = 0;

  constructor(inRate: number, outRate = 22050, opts?: ResamplerOptions) {
    if (!Number.isInteger(inRate) || inRate <= 0) throw new Error("inRate must be a positive integer");
    if (!Number.isInteger(outRate) || outRate <= 0) throw new Error("outRate must be a positive integer");

    if (inRate === outRate) {
      this.passthrough = true;
      this.L = 1;
      this.M = 1;
      this.groupDelayInputSamples = 0;
      this.tapsPerPhase = 1;
      this.bank = new Float32Array(0);
      this.history = new Float32Array(0);
      return;
    }

    const taps = opts?.tapsPerPhase ?? 64;
    const beta = opts?.kaiserBeta ?? 8;
    const cutoff = opts?.cutoff ?? 0.9;
    if (!Number.isInteger(taps) || taps < 1) throw new Error("tapsPerPhase must be a positive integer");
    if (!(cutoff > 0 && cutoff <= 1)) throw new Error("cutoff must be in (0, 1]");

    const g = gcd(inRate, outRate);
    this.L = outRate / g;
    this.M = inRate / g;
    this.passthrough = false;
    this.tapsPerPhase = taps;
    this.groupDelayInputSamples = (taps * this.L - 1) / (2 * this.L);
    this.bank = designPolyphase(inRate, outRate, this.L, taps, beta, cutoff);
    this.history = new Float32Array(taps);
  }

  /**
   * Append `input`. Writes produced samples into `out` at index 0.
   * `out.length` must be at least `maxOutputFor(input.length)`.
   */
  process(input: Float32Array, out: Float32Array): number {
    if (this.passthrough) {
      if (out.length < input.length) throw new Error("resampler output buffer too small");
      out.set(input);
      this.nOut += input.length;
      this.totalIn += input.length;
      return input.length;
    }

    const taps = this.tapsPerPhase;
    const L = this.L;
    const M = this.M;
    const bank = this.bank;
    const history = this.history;
    let histWrite = this.histWrite;
    let totalIn = this.totalIn;
    let nOut = this.nOut;
    let produced = 0;
    const inLen = input.length;

    for (let s = 0; s < inLen; s++) {
      history[histWrite] = input[s];
      histWrite++;
      if (histWrite === taps) histWrite = 0;
      totalIn++;

      // Every newly unlocked output needs i === totalIn - 1, so the ring of `taps` is enough.
      while (produced < out.length) {
        const t = nOut * M;
        const i = Math.floor(t / L);
        if (i >= totalIn) break;
        const p = t - i * L;
        const row = p * taps;
        let acc = 0;
        for (let k = 0; k < taps; k++) {
          const abs = i - k;
          let sample = 0;
          if (abs >= 0) {
            const age = totalIn - 1 - abs;
            if (age < taps) {
              let idx = histWrite - 1 - age;
              if (idx < 0) idx += taps;
              sample = history[idx];
            }
          }
          acc += bank[row + k] * sample;
        }
        out[produced] = acc;
        produced++;
        nOut++;
      }
    }

    if (produced === out.length) {
      const t = nOut * M;
      if (Math.floor(t / L) < totalIn) throw new Error("resampler output buffer too small");
    }

    this.histWrite = histWrite;
    this.totalIn = totalIn;
    this.nOut = nOut;
    return produced;
  }

  /** `ceil(inputLength * L / M) + 2`. */
  maxOutputFor(inputLength: number): number {
    return Math.ceil((inputLength * this.L) / this.M) + 2;
  }

  /**
   * Input-sample time that output index `n` is centred on.
   * Group delay is subtracted, so an impulse at input `s` peaks near the `n` that maps back to `s`.
   */
  analysisToSourceSample(n: number): number {
    return (n * this.M) / this.L - this.groupDelayInputSamples;
  }

  /** Clear history. The output index restarts at 0. */
  reset(): void {
    this.history.fill(0);
    this.histWrite = 0;
    this.totalIn = 0;
    this.nOut = 0;
  }
}

function gcd(a: number, b: number): number {
  while (b !== 0) {
    const t = b;
    b = a % b;
    a = t;
  }
  return a;
}

function sinc(x: number): number {
  if (x === 0) return 1;
  const pix = Math.PI * x;
  return Math.sin(pix) / pix;
}

/** I0(x) = Σ ((x/2)^k / k!)^2. */
function besselI0(x: number): number {
  const half = x * 0.5;
  let sum = 1;
  let term = 1;
  for (let k = 1; k < 80; k++) {
    term *= half / k;
    const add = term * term;
    sum += add;
    if (add < 1e-16 * sum) break;
  }
  return sum;
}

function designPolyphase(
  inRate: number,
  outRate: number,
  L: number,
  taps: number,
  beta: number,
  cutoff: number,
): Float32Array {
  const N = taps * L;
  const fsDesign = L * inRate;
  const fc = cutoff * (Math.min(inRate, outRate) / 2);
  const fcNorm = fc / fsDesign;
  const center = (N - 1) / 2;
  const i0Beta = besselI0(beta);
  const h = new Float64Array(N);

  for (let n = 0; n < N; n++) {
    let w = 1;
    if (center > 0) {
      const r = (n - center) / center;
      const inside = Math.max(0, 1 - r * r);
      w = besselI0(beta * Math.sqrt(inside)) / i0Beta;
    }
    h[n] = 2 * fcNorm * sinc(2 * fcNorm * (n - center)) * w;
  }

  let sum = 0;
  for (let n = 0; n < N; n++) sum += h[n];
  // Sum to L so each polyphase branch has DC gain 1 after decimation.
  const scale = L / sum;
  const bank = new Float32Array(L * taps);
  for (let p = 0; p < L; p++) {
    for (let k = 0; k < taps; k++) bank[p * taps + k] = h[p + k * L] * scale;
  }
  return bank;
}
