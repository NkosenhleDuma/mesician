/**
 * Second-order Butterworth high-pass (RBJ cookbook, Q = 1/√2).
 * Transposed Direct Form II. `highpassHz = 0` leaves samples unchanged.
 */
export class Biquad {
  readonly highpassHz: number;
  readonly fs: number;
  private readonly enabled: boolean;
  private readonly b0: number;
  private readonly b1: number;
  private readonly b2: number;
  private readonly a1: number;
  private readonly a2: number;
  private z1 = 0;
  private z2 = 0;

  constructor(highpassHz: number, fs = 22050) {
    if (!(fs > 0)) throw new Error("sample rate must be positive");
    if (highpassHz < 0) throw new Error("highpassHz must be >= 0");
    if (highpassHz >= fs / 2) throw new Error("highpassHz must be below Nyquist");
    this.highpassHz = highpassHz;
    this.fs = fs;
    this.enabled = highpassHz > 0;
    if (!this.enabled) {
      this.b0 = 1;
      this.b1 = 0;
      this.b2 = 0;
      this.a1 = 0;
      this.a2 = 0;
      return;
    }

    const w0 = (2 * Math.PI * highpassHz) / fs;
    const cosw = Math.cos(w0);
    const sinw = Math.sin(w0);
    const q = 1 / Math.SQRT2;
    const alpha = sinw / (2 * q);
    const a0 = 1 + alpha;
    this.b0 = (1 + cosw) / 2 / a0;
    this.b1 = -(1 + cosw) / a0;
    this.b2 = (1 + cosw) / 2 / a0;
    this.a1 = (-2 * cosw) / a0;
    this.a2 = (1 - alpha) / a0;
  }

  /** In-place over `[start, end)`. */
  process(inOut: Float32Array, start: number, end: number): void {
    if (!this.enabled) return;
    const b0 = this.b0;
    const b1 = this.b1;
    const b2 = this.b2;
    const a1 = this.a1;
    const a2 = this.a2;
    let z1 = this.z1;
    let z2 = this.z2;
    for (let i = start; i < end; i++) {
      const x = inOut[i];
      const y = b0 * x + z1;
      z1 = b1 * x - a1 * y + z2;
      z2 = b2 * x - a2 * y;
      inOut[i] = y;
    }
    this.z1 = z1;
    this.z2 = z2;
  }

  reset(): void {
    this.z1 = 0;
    this.z2 = 0;
  }
}
