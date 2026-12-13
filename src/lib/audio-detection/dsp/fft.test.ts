import { describe, expect, it } from "vitest";
import { Fft, hannPeriodic } from "./fft";

function naiveDft(reIn: Float32Array): { re: Float64Array; im: Float64Array } {
  const n = reIn.length;
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  for (let k = 0; k < n; k++) {
    let sr = 0;
    let si = 0;
    for (let t = 0; t < n; t++) {
      const angle = (-2 * Math.PI * k * t) / n;
      const x = reIn[t];
      sr += x * Math.cos(angle);
      si += x * Math.sin(angle);
    }
    re[k] = sr;
    im[k] = si;
  }
  return { re, im };
}

function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

describe("Fft", () => {
  it.each([64, 1024, 4096])("matches a naive DFT at n = %i", (n) => {
    const rand = lcg(n);
    const input = new Float32Array(n);
    for (let i = 0; i < n; i++) input[i] = rand() * 2 - 1;
    const ref = naiveDft(input);
    const re = new Float32Array(input);
    const im = new Float32Array(n);
    new Fft(n).transform(re, im);

    let err = 0;
    let energy = 0;
    let peak = 0;
    let maxAbs = 0;
    for (let i = 0; i < n; i++) {
      const dr = re[i] - ref.re[i];
      const di = im[i] - ref.im[i];
      err += dr * dr + di * di;
      energy += ref.re[i] * ref.re[i] + ref.im[i] * ref.im[i];
      peak = Math.max(peak, Math.hypot(ref.re[i], ref.im[i]));
      maxAbs = Math.max(maxAbs, Math.hypot(dr, di));
    }
    expect(Math.sqrt(err / energy)).toBeLessThan(1e-4);
    expect(maxAbs / peak).toBeLessThan(1e-4);
  });

  it("puts a bin-centred sine on that bin", () => {
    const n = 1024;
    const k = 10;
    const re = new Float32Array(n);
    const im = new Float32Array(n);
    for (let i = 0; i < n; i++) re[i] = Math.sin((2 * Math.PI * k * i) / n);
    new Fft(n).transform(re, im);
    let best = 0;
    let bestMag = -1;
    for (let i = 0; i <= n / 2; i++) {
      const mag = Math.hypot(re[i], im[i]);
      if (mag > bestMag) {
        bestMag = mag;
        best = i;
      }
    }
    expect(best).toBe(k);
    expect(Math.hypot(re[k], im[k])).toBeGreaterThan(Math.hypot(re[k + 1], im[k + 1]) * 10);
  });

  it("rejects sizes that are not powers of two", () => {
    expect(() => new Fft(1000)).toThrow();
  });
});

describe("hannPeriodic", () => {
  it("uses the periodic formula and sums to n/2", () => {
    const n = 16;
    const w = hannPeriodic(n);
    expect(w[0]).toBeCloseTo(0, 6);
    expect(w[n / 2]).toBeCloseTo(1, 5);
    let sum = 0;
    for (let i = 0; i < n; i++) {
      expect(w[i]).toBeCloseTo(0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n), 6);
      sum += w[i];
    }
    expect(sum).toBeCloseTo(n / 2, 5);
  });
});
