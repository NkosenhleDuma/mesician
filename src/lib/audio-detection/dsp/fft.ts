/** In-place forward radix-2 FFT. Twiddles are computed in Float64 and stored as Float32. */
export class Fft {
  readonly n: number;
  private readonly bits: number;
  private readonly rev: Uint32Array;
  private readonly cos: Float32Array;
  private readonly sin: Float32Array;

  constructor(n: number) {
    if (!Number.isInteger(n) || n < 2 || (n & (n - 1)) !== 0) {
      throw new Error("FFT size must be a power of two");
    }
    this.n = n;
    this.bits = Math.round(Math.log2(n));
    this.rev = new Uint32Array(n);
    for (let i = 0; i < n; i++) this.rev[i] = reverseBits(i, this.bits);

    const half = n >>> 1;
    this.cos = new Float32Array(half);
    this.sin = new Float32Array(half);
    for (let k = 0; k < half; k++) {
      const angle = (-2 * Math.PI * k) / n;
      this.cos[k] = Math.cos(angle);
      this.sin[k] = Math.sin(angle);
    }
  }

  /** Forward transform. Does not allocate. */
  transform(re: Float32Array, im: Float32Array): void {
    const n = this.n;
    const rev = this.rev;
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (j > i) {
        let tmp = re[i];
        re[i] = re[j];
        re[j] = tmp;
        tmp = im[i];
        im[i] = im[j];
        im[j] = tmp;
      }
    }

    const cos = this.cos;
    const sin = this.sin;
    for (let len = 2; len <= n; len <<= 1) {
      const half = len >>> 1;
      const step = n / len;
      for (let i = 0; i < n; i += len) {
        for (let j = 0; j < half; j++) {
          const wRe = cos[j * step];
          const wIm = sin[j * step];
          const k = i + j + half;
          const rk = re[k];
          const ik = im[k];
          const tre = wRe * rk - wIm * ik;
          const tim = wRe * ik + wIm * rk;
          const ure = re[i + j];
          const uim = im[i + j];
          re[i + j] = ure + tre;
          im[i + j] = uim + tim;
          re[k] = ure - tre;
          im[k] = uim - tim;
        }
      }
    }
  }
}

/** Periodic Hann. `w[i] = 0.5 - 0.5 * cos(2π i / n)`. */
export function hannPeriodic(n: number): Float32Array {
  const w = new Float32Array(n);
  const scale = (2 * Math.PI) / n;
  for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos(scale * i);
  return w;
}

function reverseBits(i: number, bits: number): number {
  let rev = 0;
  let x = i;
  for (let b = 0; b < bits; b++) {
    rev = (rev << 1) | (x & 1);
    x >>= 1;
  }
  return rev;
}
