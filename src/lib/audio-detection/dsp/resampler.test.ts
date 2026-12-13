import { describe, expect, it } from "vitest";
import { StreamingResampler } from "./resampler";

function render(resampler: StreamingResampler, input: Float32Array, chunk: number): Float32Array {
  const out = new Float32Array(resampler.maxOutputFor(input.length));
  let written = 0;
  for (let i = 0; i < input.length; i += chunk) {
    const slice = input.subarray(i, Math.min(input.length, i + chunk));
    const tmp = new Float32Array(resampler.maxOutputFor(slice.length));
    const count = resampler.process(slice, tmp);
    out.set(tmp.subarray(0, count), written);
    written += count;
  }
  return out.slice(0, written);
}

function sine(rate: number, hz: number, seconds: number, amplitude = 1): Float32Array {
  const n = Math.floor(rate * seconds);
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = amplitude * Math.sin((2 * Math.PI * hz * i) / rate);
  return x;
}

/** Least-squares amplitude of a known-frequency sine. */
function sineAmplitude(samples: Float32Array, hz: number, rate: number, start: number): number {
  let s = 0;
  let c = 0;
  let n = 0;
  for (let i = start; i < samples.length; i++) {
    const angle = (2 * Math.PI * hz * i) / rate;
    s += samples[i] * Math.sin(angle);
    c += samples[i] * Math.cos(angle);
    n++;
  }
  return (2 * Math.hypot(s, c)) / n;
}

function rms(samples: Float32Array, start: number): number {
  let acc = 0;
  let n = 0;
  for (let i = start; i < samples.length; i++) {
    acc += samples[i] * samples[i];
    n++;
  }
  return Math.sqrt(acc / n);
}

describe("StreamingResampler", () => {
  it("reduces 48000, 44100, and 22050 to the expected ratio", () => {
    const a = new StreamingResampler(48000);
    expect(a.L).toBe(147);
    expect(a.M).toBe(320);
    const b = new StreamingResampler(44100);
    expect(b.L).toBe(1);
    expect(b.M).toBe(2);
    const c = new StreamingResampler(22050);
    expect(c.L).toBe(1);
    expect(c.M).toBe(1);
    expect(c.groupDelayInputSamples).toBe(0);
    expect(c.analysisToSourceSample(10)).toBe(10);
  });

  it.each([48000, 44100])("keeps passband amplitude and rejects 12 kHz from %i Hz", (inRate) => {
    for (const hz of [100, 1000, 8000]) {
      const rs = new StreamingResampler(inRate);
      const out = render(rs, sine(inRate, hz, 0.5), 1024);
      const skip = Math.ceil(2 * rs.groupDelayInputSamples * (rs.L / rs.M));
      const amp = sineAmplitude(out, hz, 22050, skip);
      const db = 20 * Math.log10(amp);
      expect(Math.abs(db), `${hz} Hz from ${inRate}`).toBeLessThanOrEqual(0.1);
    }

    const rs = new StreamingResampler(inRate);
    const out = render(rs, sine(inRate, 12000, 0.5), 512);
    const skip = Math.ceil(2 * rs.groupDelayInputSamples * (rs.L / rs.M));
    const db = 20 * Math.log10(rms(out, skip) / Math.SQRT1_2);
    expect(db, `12 kHz from ${inRate}`).toBeLessThanOrEqual(-60);
  });

  it("is bitwise identical across chunk sizes", () => {
    for (const inRate of [48000, 44100]) {
      const seconds = 2;
      const n = inRate * seconds;
      const input = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        input[i] =
          0.4 * Math.sin((2 * Math.PI * 440 * i) / inRate) +
          0.2 * Math.sin((2 * Math.PI * 2500 * i) / inRate);
      }
      const oneShot = render(new StreamingResampler(inRate), input, input.length);
      for (const chunk of [128, 1000]) {
        const parted = render(new StreamingResampler(inRate), input, chunk);
        expect(parted.length, `${inRate} chunk ${chunk}`).toBe(oneShot.length);
        for (let i = 0; i < oneShot.length; i++) {
          if (parted[i] !== oneShot[i]) {
            throw new Error(`${inRate} chunk ${chunk} mismatch at ${i}: ${parted[i]} vs ${oneShot[i]}`);
          }
        }
      }
    }
  });

  it("maps an impulse back to its input sample within one output sample", () => {
    const rs = new StreamingResampler(48000);
    const clickAt = 2000;
    const input = new Float32Array(8000);
    input[clickAt] = 1;
    const out = render(rs, input, 480);
    let peak = -1;
    let peakAt = 0;
    for (let i = 0; i < out.length; i++) {
      const mag = Math.abs(out[i]);
      if (mag > peak) {
        peak = mag;
        peakAt = i;
      }
    }
    const expected = (clickAt + rs.groupDelayInputSamples) * (rs.L / rs.M);
    expect(Math.abs(peakAt - expected)).toBeLessThanOrEqual(1);
    expect(Math.abs(rs.analysisToSourceSample(peakAt) - clickAt) * (rs.L / rs.M)).toBeLessThanOrEqual(1);
  });

  it("copies 22050 Hz unchanged and restarts after reset", () => {
    const rs = new StreamingResampler(22050);
    const input = sine(22050, 440, 0.05);
    const out = new Float32Array(rs.maxOutputFor(input.length));
    const n = rs.process(input, out);
    expect(n).toBe(input.length);
    for (let i = 0; i < n; i++) expect(out[i]).toBe(input[i]);

    rs.reset();
    const again = new Float32Array(rs.maxOutputFor(input.length));
    rs.process(input, again);
    for (let i = 0; i < n; i++) expect(again[i]).toBe(input[i]);
  });
});
