import { DEFAULT_CALIBRATION_CONFIG } from "@/lib/audio-detection/shared/config";

/** Notes younger than this keep their spectral score. Matches calibration `sustainStartMs`. */
export const SUSTAIN_RING_MS = DEFAULT_CALIBRATION_CONFIG.sustainStartMs;

const DISPLAY_MIN_FACTOR = 0.9;

function clamp01(value: number): number {
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

/**
 * Cosine of the overlapping tails. Positive RMS envelopes are scale-free under cosine,
 * so mic gain does not decide the note.
 * Returns null when either side is empty or silent.
 */
export function cosineTail(live: ArrayLike<number>, stored: ArrayLike<number>): number | null {
  const n = Math.min(live.length, stored.length);
  if (n <= 0) return null;
  const live0 = live.length - n;
  const stored0 = stored.length - n;
  let dot = 0;
  let liveNorm = 0;
  let storedNorm = 0;
  for (let i = 0; i < n; i++) {
    const x = live[live0 + i] ?? 0;
    const y = stored[stored0 + i] ?? 0;
    dot += x * y;
    liveNorm += x * x;
    storedNorm += y * y;
  }
  if (!(liveNorm > 0) || !(storedNorm > 0)) return null;
  return dot / Math.sqrt(liveNorm * storedNorm);
}

/**
 * Multiplier for the displayed score of a note that is already ringing.
 * Missing envelope data leaves the factor at 1. The result stays in [0.9, 1],
 * so it can dim a line on the slider without crossing the tracker's enter/exit gap on its own.
 */
export function sustainDisplayFactor(input: {
  ageMs: number;
  sustainShare: number | null;
  envelopeSimilarity: number | null;
  sustainStartMs?: number;
}): number {
  const start = input.sustainStartMs ?? SUSTAIN_RING_MS;
  if (!(input.ageMs >= start)) return 1;
  if (input.envelopeSimilarity == null || !Number.isFinite(input.envelopeSimilarity)) return 1;
  const share = input.sustainShare == null || !Number.isFinite(input.sustainShare) ? 1 : clamp01(input.sustainShare);
  const env = clamp01(input.envelopeSimilarity);
  const fit = clamp01(0.5 * share + 0.5 * env);
  return DISPLAY_MIN_FACTOR + (1 - DISPLAY_MIN_FACTOR) * fit;
}

export function displayedMatchScore(
  matchScore: number,
  factor: number,
): number {
  if (!Number.isFinite(matchScore)) return 0;
  const scaled = matchScore * (Number.isFinite(factor) ? factor : 1);
  if (scaled < 0) return 0;
  if (scaled > 1) return 1;
  return scaled;
}

/** Median RMS curve per fret, from accepted plucks that stored an envelope. */
export function medianEnvelopesByPosition(
  plucks: readonly { string: number; fret: number; accepted: boolean; sustainEnvelope?: Float32Array }[],
): Map<string, Float32Array> {
  const groups = new Map<string, Float32Array[]>();
  for (const pluck of plucks) {
    if (!pluck.accepted || !pluck.sustainEnvelope || pluck.sustainEnvelope.length === 0) continue;
    const key = `${pluck.string}:${pluck.fret}`;
    const list = groups.get(key);
    if (list) list.push(pluck.sustainEnvelope);
    else groups.set(key, [pluck.sustainEnvelope]);
  }
  const out = new Map<string, Float32Array>();
  for (const [key, curves] of groups) {
    const merged = medianCurve(curves);
    if (merged) out.set(key, merged);
  }
  return out;
}

function medianCurve(curves: Float32Array[]): Float32Array | null {
  if (curves.length === 0) return null;
  const lengths = curves.map((curve) => curve.length).sort((a, b) => a - b);
  const length = lengths[Math.floor(lengths.length / 2)] ?? 0;
  if (length <= 0) return null;
  const out = new Float32Array(length);
  const column = new Array<number>(curves.length);
  for (let i = 0; i < length; i++) {
    for (let c = 0; c < curves.length; c++) {
      const curve = curves[c];
      column[c] = curve[Math.min(i, curve.length - 1)] ?? 0;
    }
    column.sort((a, b) => a - b);
    out[i] = column[Math.floor(column.length / 2)] ?? 0;
  }
  return out;
}
