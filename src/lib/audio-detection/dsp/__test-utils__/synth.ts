import { midiToFreq } from "@/lib/audio/midi-to-freq";

const HARMONICS = 12;

/**
 * Decaying harmonic pluck with a 5 ms linear attack.
 * Samples before `startSample` are silent. Peak amplitude is 0.5.
 * M3A extends this into `scripts/nnls/synth-guitar.ts`.
 */
export function synthPluck(
  midi: number,
  startSample: number,
  durationSec: number,
  sr: number,
): Float32Array {
  const start = Math.max(0, startSample);
  const dur = Math.max(0, Math.ceil(durationSec * sr));
  const out = new Float32Array(start + dur);
  if (dur === 0 || !(sr > 0)) return out;

  const freq = midiToFreq(midi);
  // Exponential rise that is essentially complete by 5 ms, then a decay.
  const attackTau = sr * 0.0015;
  const decaySamples = sr * 0.12;
  const fade = Math.min(dur, Math.round(sr * 0.02));
  const nyquist = sr / 2;
  const end = start + dur;

  for (let i = start; i < end; i++) {
    const t = i - start;
    let env = (1 - Math.exp(-t / attackTau)) * Math.exp(-t / decaySamples);
    const fadePos = dur - fade;
    if (t > fadePos) env *= (dur - t) / fade;
    let sample = 0;
    for (let h = 1; h <= HARMONICS; h++) {
      const harmonic = freq * h;
      if (harmonic >= nyquist) break;
      sample += Math.sin((2 * Math.PI * harmonic * t) / sr) / h;
    }
    out[i] = sample * env;
  }

  let peak = 0;
  for (let i = start; i < end; i++) {
    const ax = out[i] < 0 ? -out[i] : out[i];
    if (ax > peak) peak = ax;
  }
  if (peak > 0) {
    const gain = 0.5 / peak;
    for (let i = start; i < end; i++) out[i] *= gain;
  }
  return out;
}
