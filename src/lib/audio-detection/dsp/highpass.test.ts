import { describe, expect, it } from "vitest";
import { Biquad } from "./highpass";

function dbAt(hz: number, fs = 22050): number {
  const n = fs * 2;
  const input = new Float32Array(n);
  for (let i = 0; i < n; i++) input[i] = Math.sin((2 * Math.PI * hz * i) / fs);
  const filtered = new Float32Array(input);
  const hp = new Biquad(30, fs);
  hp.process(filtered, 0, n);
  const start = Math.floor(fs * 0.25);
  let inSq = 0;
  let outSq = 0;
  const count = n - start;
  for (let i = start; i < n; i++) {
    inSq += input[i] * input[i];
    outSq += filtered[i] * filtered[i];
  }
  return 20 * Math.log10(Math.sqrt(outSq / count) / Math.sqrt(inSq / count));
}

describe("Biquad high-pass", () => {
  it("matches the Butterworth shape at 5 Hz, 30 Hz, and 82 Hz", () => {
    expect(dbAt(5)).toBeLessThanOrEqual(-20);
    expect(dbAt(30)).toBeGreaterThanOrEqual(-3.5);
    expect(dbAt(30)).toBeLessThanOrEqual(-2.5);
    expect(Math.abs(dbAt(82))).toBeLessThan(0.2);
  });

  it("matches one-shot processing when the input is chunked", () => {
    const n = 5000;
    const input = new Float32Array(n);
    for (let i = 0; i < n; i++) input[i] = Math.sin(i * 0.07) * 0.5 + ((i % 17) - 8) / 40;

    const once = new Float32Array(input);
    new Biquad(30).process(once, 0, n);

    for (const chunk of [1, 7, 128, 1024]) {
      const hp = new Biquad(30);
      const parted = new Float32Array(input);
      for (let i = 0; i < n; i += chunk) hp.process(parted, i, Math.min(n, i + chunk));
      for (let i = 0; i < n; i++) {
        if (parted[i] !== once[i]) throw new Error(`chunk ${chunk} mismatch at ${i}`);
      }
    }
  });

  it("is a no-op at 0 Hz and restarts after reset", () => {
    const input = Float32Array.from([0.2, -0.4, 0.6, -0.1]);
    const copy = new Float32Array(input);
    new Biquad(0).process(copy, 0, copy.length);
    expect(Array.from(copy)).toEqual(Array.from(input));

    const hp = new Biquad(30);
    const first = new Float32Array(input);
    hp.process(first, 0, first.length);
    const continued = new Float32Array(input);
    hp.process(continued, 0, continued.length);
    hp.reset();
    const restarted = new Float32Array(input);
    hp.process(restarted, 0, restarted.length);
    expect(Array.from(restarted)).toEqual(Array.from(first));
    expect(Array.from(continued)).not.toEqual(Array.from(first));
  });
});
