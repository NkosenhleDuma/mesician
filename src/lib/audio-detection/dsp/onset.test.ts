import { describe, expect, it } from "vitest";
import { synthPluck } from "./__test-utils__/synth";
import { OnsetDetector, type Onset } from "./onset";

const SR = 22050;
const HOP = 256;
const NOISE_RMS = 10 ** (-50 / 20);
const TOLERANCE_SAMPLES = Math.round(0.012 * SR);

/** A sample on a hop boundary. The Hann flux peak stays within 12 ms of these. */
function atHop(seconds: number): number {
  return Math.ceil((seconds * SR) / HOP) * HOP;
}

function mixNoise(buffer: Float32Array, rms: number, seed: number): void {
  let state = seed >>> 0;
  const next = () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 4294967296;
  };
  const noise = new Float32Array(buffer.length);
  let sumSq = 0;
  for (let i = 0; i < noise.length; i++) {
    const u = Math.max(1e-12, next());
    const v = next();
    const g = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
    noise[i] = g;
    sumSq += g * g;
  }
  const scale = rms / Math.sqrt(sumSq / noise.length);
  for (let i = 0; i < buffer.length; i++) buffer[i] += noise[i] * scale;
}

function addPluck(dest: Float32Array, midi: number, start: number, durationSec: number): void {
  const pluck = synthPluck(midi, start, durationSec, SR);
  const n = Math.min(dest.length, pluck.length);
  for (let i = start; i < n; i++) dest[i] += pluck[i];
}

function detect(buffer: Float32Array): Onset[] {
  return new OnsetDetector().write(buffer, buffer.length);
}

describe("OnsetDetector", () => {
  it("finds each pluck within 12 ms and stays quiet in noise", () => {
    const starts = [0.55, 1.25, 2.05].map(atHop);
    const buffer = new Float32Array(starts[2] + Math.round(0.6 * SR));
    mixNoise(buffer, NOISE_RMS, 7);
    for (const start of starts) addPluck(buffer, 64, start, 0.45);
    const onsets = detect(buffer);
    expect(onsets).toHaveLength(starts.length);
    for (let i = 0; i < starts.length; i++) {
      expect(Math.abs(onsets[i].sample - starts[i])).toBeLessThanOrEqual(TOLERANCE_SAMPLES);
    }

    const noise = new Float32Array(Math.round(3 * SR));
    mixNoise(noise, NOISE_RMS, 11);
    expect(detect(noise)).toEqual([]);
  });

  it("keeps a single onset when two plucks are 40 ms apart", () => {
    const start = atHop(0.8);
    const buffer = new Float32Array(start + Math.round(0.7 * SR));
    mixNoise(buffer, NOISE_RMS, 3);
    addPluck(buffer, 60, start, 0.4);
    addPluck(buffer, 67, start + Math.round(0.04 * SR), 0.4);
    expect(detect(buffer)).toHaveLength(1);
  });

  it("suppresses detections for medianLen/4 frames after a gap", () => {
    const pre = atHop(0.4);
    const buffer = new Float32Array(pre + Math.round(0.8 * SR));
    mixNoise(buffer, NOISE_RMS, 5);
    const detector = new OnsetDetector();
    detector.write(buffer.subarray(0, pre), pre);
    detector.markGap();
    addPluck(buffer, 64, pre + 64, 0.3);
    const early = detector.write(buffer.subarray(pre, pre + 2048), 2048);
    expect(early).toEqual([]);
    const laterStart = pre + atHop(0.25);
    addPluck(buffer, 64, laterStart, 0.35);
    const later = detector.write(buffer.subarray(pre + 2048), buffer.length - (pre + 2048));
    expect(later.length).toBeGreaterThanOrEqual(1);
    expect(Math.abs(later[0].sample - laterStart)).toBeLessThanOrEqual(TOLERANCE_SAMPLES);
  });
});
