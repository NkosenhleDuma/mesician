import type { CalibrationConfig, FeatureConfig } from "@/lib/audio-detection/shared/config";
import { featureBinRange } from "@/lib/audio-detection/shared/fingerprint";
import { midiAt, midiToHz, stringIndexLowToHigh } from "@/lib/audio-detection/shared/tuning";
import type { GuitarProfile, StringNumber } from "@/lib/audio-detection/shared/types";
import { detectPitchHz } from "@/lib/tuner/continuous-pitch";
import { medianOf } from "./noise";
import type { CapturedPluck } from "./segmenter";
import type { PluckQuality, PluckVerdict } from "@/lib/audio-detection/profiles/schema";

/** Every reason `assessPluck` can emit. Add copy in `reasonText` when this list grows. */
export const QUALITY_REASONS = [
  "clipped",
  "double-pluck",
  "low-snr",
  "short-sustain",
  "wrong-pitch",
  "octave-error",
  "low-pitch-confidence",
  "impure",
] as const;

export type QualityReason = (typeof QUALITY_REASONS)[number];

const REJECTS = new Set<QualityReason>(["clipped", "double-pluck", "low-snr", "short-sustain", "wrong-pitch"]);

export function expectedPluckHz(
  profile: Pick<GuitarProfile, "strings" | "referenceA4Hz" | "openStringCents">,
  string: StringNumber,
  fret: number,
): number {
  const cents = profile.openStringCents?.[stringIndexLowToHigh(string)] ?? 0;
  return midiToHz(midiAt(profile, string, fret), profile.referenceA4Hz) * 2 ** (cents / 1200);
}

function rms(pcm: Float32Array, start: number, end: number): number {
  const from = Math.max(0, start);
  const to = Math.min(pcm.length, end);
  if (to <= from) return 0;
  let sum = 0;
  for (let i = from; i < to; i++) sum += pcm[i] * pcm[i];
  return Math.sqrt(sum / (to - from));
}

function msToSamples(ms: number, sr: number): number {
  return Math.round((ms * sr) / 1000);
}

function harmonicPurity(spectrum: Float32Array, f0: number, feature: FeatureConfig): number {
  if (!(f0 > 0)) return 0;
  const { binLo, F } = featureBinRange(feature);
  const binHz = feature.analysisRate / feature.fftSize;
  let total = 0;
  for (let i = 0; i < spectrum.length; i++) total += spectrum[i] * spectrum[i];
  if (!(total > 0)) return 0;
  const maxK = Math.floor(feature.fMaxHz / f0);
  const used = new Uint8Array(F);
  let harmonic = 0;
  for (let k = 1; k <= maxK; k++) {
    const center = Math.round((k * f0) / binHz) - binLo;
    for (let delta = -2; delta <= 2; delta++) {
      const bin = center + delta;
      if (bin < 0 || bin >= spectrum.length || bin >= F || used[bin]) continue;
      used[bin] = 1;
      harmonic += spectrum[bin] * spectrum[bin];
    }
  }
  return harmonic / total;
}

export function assessPluck(
  captured: CapturedPluck,
  ctx: {
    expectedHz: number;
    noiseRms: number;
    noiseFloor: Float32Array | null;
    cfg: CalibrationConfig;
    feature: FeatureConfig;
    /** Mean raw sustain frame, length F. */
    sustainSpectrum: Float32Array;
  },
): { quality: PluckQuality; verdict: PluckVerdict; reasons: QualityReason[]; sustainEndIndex: number } {
  const { cfg, feature } = ctx;
  const sr = feature.analysisRate;
  const pcm = captured.pcm;
  let peak = 0;
  for (let i = 0; i < pcm.length; i++) {
    const abs = pcm[i] < 0 ? -pcm[i] : pcm[i];
    if (abs > peak) peak = abs;
  }

  const sustainStart = captured.onsetIndex + msToSamples(cfg.sustainStartMs, sr);
  const sustainLimit = Math.min(captured.onsetIndex + msToSamples(cfg.sustainEndMs, sr), pcm.length);
  const sustainRms = rms(pcm, sustainStart, sustainLimit);
  const snrDb = 20 * Math.log10(sustainRms / Math.max(ctx.noiseRms, 1e-6));

  const gate = ctx.noiseRms * 10 ** (10 / 20);
  let sustainEndIndex = pcm.length;
  for (let i = captured.onsetIndex; i + 512 <= pcm.length; i += 512) {
    if (rms(pcm, i, i + 512) < gate) {
      sustainEndIndex = i;
      break;
    }
  }
  const sustainMs = ((sustainEndIndex - captured.onsetIndex) / sr) * 1000;

  const hz: number[] = [];
  const confidence: number[] = [];
  for (let i = sustainStart; i + 2048 <= sustainLimit; i += 1024) {
    const hit = detectPitchHz(pcm.subarray(i, i + 2048), sr);
    if (!hit) continue;
    hz.push(hit.hz);
    confidence.push(hit.confidence);
  }
  const yinHz = hz.length > 0 ? medianOf(hz) : null;
  const yinConf = confidence.length > 0 ? medianOf(confidence) : 0;
  const centsErr = yinHz !== null && ctx.expectedHz > 0 ? 1200 * Math.log2(yinHz / ctx.expectedHz) : null;
  const f0 = yinHz ?? ctx.expectedHz;
  const purity = harmonicPurity(ctx.sustainSpectrum, f0, feature);

  const reasons: QualityReason[] = [];
  if (peak >= cfg.maxPeak || captured.clippedSource) reasons.push("clipped");
  if (captured.secondOnset) reasons.push("double-pluck");
  if (snrDb < cfg.minSnrDb) reasons.push("low-snr");
  if (sustainMs < cfg.minSustainMs) reasons.push("short-sustain");
  if (yinHz === null || yinConf < cfg.minYinConfidence) reasons.push("low-pitch-confidence");
  if (centsErr !== null) {
    const tol = cfg.centsTolerance;
    const near = (target: number) => Math.abs(centsErr - target) <= tol;
    if (!near(0)) {
      if (near(1200) || near(-1200)) reasons.push("octave-error");
      else reasons.push("wrong-pitch");
    }
  }
  if (purity < cfg.minHarmonicPurity) reasons.push("impure");

  const verdict: PluckVerdict = reasons.some((reason) => REJECTS.has(reason))
    ? "reject"
    : reasons.length > 0
      ? "flag"
      : "accept";

  return {
    quality: {
      peak,
      clippedSource: captured.clippedSource,
      sustainRms,
      snrDb,
      sustainMs,
      yinHz,
      centsErr,
      yinConf,
      harmonicPurity: purity,
      secondOnset: captured.secondOnset,
    },
    verdict,
    reasons,
    sustainEndIndex,
  };
}
