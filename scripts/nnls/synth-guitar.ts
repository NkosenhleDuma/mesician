import { extractPluckFrames } from "@/lib/audio-detection/calibration/frames";
import { NoiseMeasurer } from "@/lib/audio-detection/calibration/noise";
import { buildDictionary } from "@/lib/audio-detection/calibration/template-builder";
import { FeatureFrontend } from "@/lib/audio-detection/dsp/frontend";
import { FeatureExtractor } from "@/lib/audio-detection/dsp/features";
import { createTsSolver } from "@/lib/audio-detection/nnls/solver-ts";
import type { CompiledDictionary } from "@/lib/audio-detection/profiles/schema";
import type { CalibrationConfig, FeatureConfig } from "@/lib/audio-detection/shared/config";
import { featureBinRange, featureFingerprint } from "@/lib/audio-detection/shared/fingerprint";
import type { GuitarProfile, Intensity, StringNumber } from "@/lib/audio-detection/shared/types";
import { defaultProfileStrings, midiAt, midiToHz, STANDARD_OPEN_MIDI } from "@/lib/audio-detection/shared/tuning";

export type SynthNoteSpec = {
  string: StringNumber;
  fret: number;
  startSec: number;
  durSec: number;
  /** 0..1. Soft 0.15, normal 0.35, hard 0.7. */
  velocity: number;
  /** Fixed partial phase. Omit to draw a random phase per partial. */
  phase?: number;
};

export type SynthTruth = SynthNoteSpec & { midi: number; onsetSample: number };

export type SynthRecording = {
  pcm: Float32Array;
  sampleRate: number;
  truth: SynthTruth[];
};

type ProfileSlice = Pick<GuitarProfile, "strings" | "referenceA4Hz">;

/** String 6 → 1. */
const B_S = [1.6e-4, 1.2e-4, 0.9e-4, 0.7e-4, 0.5e-4, 0.4e-4];
const GAMMA_S = [0.9, 1.0, 1.1, 1.2, 1.35, 1.5];
const TAU_S = [2.5, 2.2, 1.9, 1.6, 1.4, 1.2];

export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussian(rng: () => number): number {
  const u = Math.max(rng(), 1e-12);
  const v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

function jitter(rng: () => number): number {
  return rng() * 2 - 1;
}

/** One plucked note. `rng` supplies the per-pluck jitter and partial phases. */
export function synthNote(spec: SynthNoteSpec, profile: ProfileSlice, sr: number, rng: () => number): Float32Array {
  const n = Math.max(0, Math.round(spec.durSec * sr));
  const out = new Float32Array(n);
  if (n === 0 || !(sr > 0)) return out;

  const index = 6 - spec.string;
  const f0 = midiToHz(midiAt(profile, spec.string, spec.fret), profile.referenceA4Hz);
  const beta = Math.min(0.5, 0.13 * 2 ** (spec.fret / 12)) * (1 + 0.05 * jitter(rng));
  const inharmonic = (B_S[index] ?? B_S[0]) * 2 ** ((2 * spec.fret) / 12) * (1 + 0.03 * jitter(rng));
  const ampScale = Math.max(0, spec.velocity) * (1 + 0.1 * jitter(rng));
  const gamma = (GAMMA_S[index] ?? 1) - 0.2 * spec.velocity;
  const tauS = TAU_S[index] ?? 1.2;
  const twoPi = 2 * Math.PI;
  const nyquist = Math.min(8000, sr / 2 - 1);

  for (let k = 1; k < 200; k++) {
    const freq = k * f0 * Math.sqrt(1 + inharmonic * k * k);
    if (freq >= nyquist) break;
    const amp = (Math.abs(Math.sin(Math.PI * k * beta)) / k ** gamma) * ampScale;
    if (!(amp > 0)) {
      rng();
      continue;
    }
    const drawn = rng();
    let phase = spec.phase === undefined ? drawn * twoPi : spec.phase + twoPi * freq * spec.startSec;
    let env = amp;
    const dPhase = (twoPi * freq) / sr;
    const dEnv = Math.exp(-1 / ((tauS / (1 + 0.12 * k)) * sr));
    for (let i = 0; i < n; i++) {
      out[i] += env * Math.sin(phase);
      phase += dPhase;
      if (phase >= twoPi) phase -= twoPi;
      env *= dEnv;
    }
  }

  const burst = Math.min(n, Math.round(0.003 * sr));
  for (let i = 0; i < burst; i++) {
    const env = 1 - i / Math.max(1, burst);
    out[i] += ampScale * gaussian(rng) * env;
  }

  const fade = Math.min(n, Math.round(0.12 * sr));
  for (let i = 0; i < fade; i++) {
    const w = 0.5 * (1 + Math.cos((Math.PI * i) / fade));
    out[n - fade + i] *= w;
  }

  let peak = 0;
  for (let i = 0; i < n; i++) {
    const ax = out[i] < 0 ? -out[i] : out[i];
    if (ax > peak) peak = ax;
  }
  if (peak > 0 && ampScale > 0) {
    const gain = ampScale / peak;
    for (let i = 0; i < n; i++) out[i] *= gain;
  }
  return out;
}

export function synthRecording(
  notes: readonly SynthNoteSpec[],
  totalSec: number,
  profile: ProfileSlice,
  sr: number,
  seed: number,
  opts?: { noiseDbfs?: number },
): SynthRecording {
  const rng = mulberry32(seed);
  const total = Math.max(0, Math.round(totalSec * sr));
  const pcm = new Float32Array(total);
  const truth: SynthTruth[] = [];
  for (const spec of notes) {
    const note = synthNote(spec, profile, sr, rng);
    const start = Math.max(0, Math.round(spec.startSec * sr));
    const end = Math.min(total, start + note.length);
    for (let i = start; i < end; i++) pcm[i] += note[i - start];
    truth.push({
      ...spec,
      midi: midiAt(profile, spec.string, spec.fret),
      onsetSample: start,
    });
  }
  const noiseAmp = 10 ** ((opts?.noiseDbfs ?? -60) / 20);
  for (let i = 0; i < total; i++) pcm[i] += noiseAmp * gaussian(rng);
  return { pcm, sampleRate: sr, truth };
}

export function synthCalibrationPlucks(
  profile: ProfileSlice,
  sr: number,
  seed: number,
): Array<{ string: StringNumber; fret: number; intensity: Intensity; pcm: Float32Array; onsetIndex: number }> {
  const rng = mulberry32(seed);
  const pre = Math.round(0.05 * sr);
  const noiseAmp = 10 ** (-60 / 20);
  const plucks: Array<{ string: StringNumber; fret: number; intensity: Intensity; pcm: Float32Array; onsetIndex: number }> = [];
  for (const row of profile.strings) {
    for (let fret = 0; fret <= row.maxFret; fret++) {
      const body = synthNote(
        { string: row.string, fret, startSec: 0, durSec: 1.15, velocity: 0.35 },
        profile,
        sr,
        rng,
      );
      const pcm = new Float32Array(pre + body.length);
      pcm.set(body, pre);
      for (let i = 0; i < pcm.length; i++) pcm[i] += noiseAmp * gaussian(rng);
      plucks.push({ string: row.string, fret, intensity: "normal", pcm, onsetIndex: pre });
    }
  }
  return plucks;
}

export async function synthDictionary(
  profile: ProfileSlice,
  feature: FeatureConfig,
  cal: CalibrationConfig,
  seed: number,
): Promise<CompiledDictionary> {
  const sr = feature.analysisRate;
  const fingerprint = await featureFingerprint(feature);
  const extractor = new FeatureExtractor({ ...feature, noiseSubtract: false });
  const plucks = synthCalibrationPlucks(profile, sr, seed).map((pluck, index) => {
    const frames = extractPluckFrames(pluck.pcm, pluck.onsetIndex, pluck.pcm.length, feature, cal, extractor);
    return {
      id: `p-${String(index).padStart(3, "0")}`,
      string: pluck.string,
      fret: pluck.fret,
      accepted: true,
      flagged: false,
      attackFrames: frames.attack,
      attackCount: frames.attackCount,
      sustainFrames: frames.sustain,
      sustainCount: frames.sustainCount,
      featureFingerprint: fingerprint,
    };
  });

  const { F } = featureBinRange(feature);
  const noisePcm = new Float32Array(Math.round(0.5 * sr));
  const noiseRng = mulberry32(seed ^ 0x9e3779b9);
  const noiseAmp = 10 ** (-60 / 20);
  for (let i = 0; i < noisePcm.length; i++) noisePcm[i] += noiseAmp * gaussian(noiseRng);
  const frontend = new FeatureFrontend({
    feature: { ...feature, noiseSubtract: false },
    sourceRate: sr,
    maxLagHops: Infinity,
  });
  const measurer = new NoiseMeasurer(F, 400, feature.hop, sr);
  frontend.pushChunk({ data: noisePcm, startSample: 0, ctxFrameAtStart: 0, gap: false }, (frame) => {
    measurer.pushFrame(frame.features, frame.rms);
  });
  const noise = measurer.result();

  const built = await buildDictionary(
    {
      profile: { id: "synth-guitar", strings: profile.strings, skippedCells: [] },
      plucks,
      feature,
      calibration: cal,
      noise: { floor: noise.spectrum, rms: noise.rms, frames: noise.frames, n: noise.n },
      id: "synth-dictionary",
      createdAt: "2026-01-01T00:00:00.000Z",
    },
    (bins, columns) => createTsSolver(bins, columns, () => 0),
  );
  return built.dictionary;
}

function singles(profile: ProfileSlice): SynthNoteSpec[] {
  const pool: Array<{ string: StringNumber; fret: number }> = [];
  for (const row of profile.strings) {
    for (let fret = 0; fret <= row.maxFret; fret++) pool.push({ string: row.string, fret });
  }
  const rng = mulberry32(1);
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const swap = pool[i];
    pool[i] = pool[j] as { string: StringNumber; fret: number };
    pool[j] = swap as { string: StringNumber; fret: number };
  }
  const notes: SynthNoteSpec[] = [];
  for (let i = 0; i < 30; i++) {
    const pos = pool[i];
    if (!pos) break;
    notes.push({ string: pos.string, fret: pos.fret, startSec: 0.12 + i * 0.42, durSec: 0.3, velocity: 0.35 });
  }
  return notes;
}

function strum(pairs: Array<[StringNumber, number]>, start: number): SynthNoteSpec[] {
  return pairs.map(([string, fret], index) => ({
    string,
    fret,
    startSec: start + index * 0.02,
    durSec: 0.5,
    velocity: 0.22 + (6 - string) * 0.1,
  }));
}

const SCENARIO_PROFILE: ProfileSlice = {
  strings: defaultProfileStrings(STANDARD_OPEN_MIDI, 12),
  referenceA4Hz: 440,
};

export const SCENARIOS: Record<"singles" | "duplicatePitch" | "unison" | "chords" | "silence" | "reattack", SynthNoteSpec[]> = {
  singles: singles(SCENARIO_PROFILE),
  duplicatePitch: [
    { string: 1, fret: 0, startSec: 0.15, durSec: 0.35, velocity: 0.35 },
    { string: 2, fret: 5, startSec: 0.65, durSec: 0.35, velocity: 0.35 },
    { string: 3, fret: 9, startSec: 1.15, durSec: 0.35, velocity: 0.35 },
    { string: 2, fret: 0, startSec: 1.65, durSec: 0.35, velocity: 0.35 },
    { string: 3, fret: 4, startSec: 2.15, durSec: 0.35, velocity: 0.35 },
    { string: 4, fret: 9, startSec: 2.65, durSec: 0.35, velocity: 0.35 },
  ],
  unison: [
    { string: 1, fret: 0, startSec: 0.2, durSec: 0.45, velocity: 0.35 },
    { string: 2, fret: 5, startSec: 0.2, durSec: 0.45, velocity: 0.35 },
  ],
  chords: [
    ...strum([[5, 3], [4, 2], [3, 0], [2, 1], [1, 0]], 0.15),
    ...strum([[6, 3], [5, 2], [4, 0], [3, 0], [2, 0], [1, 3]], 0.9),
    ...strum([[4, 0], [3, 2], [2, 3], [1, 2]], 1.7),
    ...strum([[6, 0], [5, 2], [4, 2], [3, 0], [2, 0], [1, 0]], 2.45),
    ...strum([[5, 0], [4, 2], [3, 2]], 3.25),
  ],
  silence: [],
  reattack: Array.from({ length: 8 }, (_, index) => ({
    string: 1 as StringNumber,
    fret: 0,
    startSec: 0.15 + index * 0.4,
    durSec: 0.62,
    velocity: 0.35,
    phase: 0,
  })),
};

export function scenarioDuration(name: keyof typeof SCENARIOS): number {
  if (name === "silence") return 10;
  const notes = SCENARIOS[name];
  let end = 0.4;
  for (const note of notes) end = Math.max(end, note.startSec + note.durSec + 0.15);
  return end;
}

export { SCENARIO_PROFILE };
