import type { CalibrationConfig, FeatureConfig } from "@/lib/audio-detection/shared/config";
import { featureBinRange } from "@/lib/audio-detection/shared/fingerprint";
import { Fft, hannPeriodic } from "@/lib/audio-detection/dsp/fft";
import { FeatureExtractor } from "@/lib/audio-detection/dsp/features";
import type { StftFrame } from "@/lib/audio-detection/dsp/stft";

export type PluckFrames = {
  attack: Float32Array;
  attackCount: number;
  sustain: Float32Array;
  sustainCount: number;
  sustainMean: Float32Array;
};

/**
 * Raw attack and sustain frames. The extractor must not subtract noise or apply weights.
 * Attack windows end at `onsetIndex + hop * k` for `k = 1..attackFrames`.
 */
export function extractPluckFrames(
  pcm: Float32Array,
  onsetIndex: number,
  sustainEndIndex: number,
  feature: FeatureConfig,
  cfg: CalibrationConfig,
  extractor: FeatureExtractor,
): PluckFrames {
  const { F } = featureBinRange(feature);
  const fft = new Fft(feature.fftSize);
  const window = hannPeriodic(feature.fftSize);
  const re = new Float32Array(feature.fftSize);
  const im = new Float32Array(feature.fftSize);
  const sr = feature.analysisRate;

  const attackEnds: number[] = [];
  for (let k = 1; k <= cfg.attackFrames; k++) attackEnds.push(onsetIndex + feature.hop * k);

  const sustainStart = onsetIndex + Math.round((cfg.sustainStartMs * sr) / 1000);
  const sustainLimit = Math.min(onsetIndex + Math.round((cfg.sustainEndMs * sr) / 1000), sustainEndIndex);
  const sustainEnds: number[] = [];
  for (let end = sustainStart; end <= sustainLimit && sustainEnds.length < cfg.maxSustainFrames; end += feature.hop) {
    sustainEnds.push(end);
  }

  const attack = new Float32Array(attackEnds.length * F);
  const sustain = new Float32Array(sustainEnds.length * F);
  attackEnds.forEach((end, index) => writeFrame(pcm, end, fft, window, re, im, extractor, attack, index * F));
  sustainEnds.forEach((end, index) => writeFrame(pcm, end, fft, window, re, im, extractor, sustain, index * F));

  const sustainMean = new Float32Array(F);
  if (sustainEnds.length > 0) {
    for (let i = 0; i < sustainEnds.length; i++) {
      for (let bin = 0; bin < F; bin++) sustainMean[bin] += sustain[i * F + bin];
    }
    for (let bin = 0; bin < F; bin++) sustainMean[bin] /= sustainEnds.length;
  }

  return {
    attack,
    attackCount: attackEnds.length,
    sustain,
    sustainCount: sustainEnds.length,
    sustainMean,
  };
}

/** RMS of each hop from the onset through the end of usable sustain. Not a waveform. */
export function rmsEnvelope(pcm: Float32Array, onsetIndex: number, sustainEndIndex: number, hop: number): Float32Array {
  const from = Math.max(0, Math.floor(onsetIndex));
  const to = Math.min(pcm.length, Math.max(from, Math.floor(sustainEndIndex)));
  if (!(hop > 0) || to <= from) return new Float32Array(0);
  const count = Math.ceil((to - from) / hop);
  const out = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const start = from + i * hop;
    const end = Math.min(to, start + hop);
    let sum = 0;
    let n = 0;
    for (let sample = start; sample < end; sample++) {
      const value = pcm[sample] ?? 0;
      sum += value * value;
      n += 1;
    }
    out[i] = n > 0 ? Math.sqrt(sum / n) : 0;
  }
  return out;
}

function writeFrame(
  pcm: Float32Array,
  end: number,
  fft: Fft,
  window: Float32Array,
  re: Float32Array,
  im: Float32Array,
  extractor: FeatureExtractor,
  out: Float32Array,
  offset: number,
): void {
  const start = end - fft.n;
  for (let i = 0; i < fft.n; i++) {
    const index = start + i;
    const sample = index >= 0 && index < pcm.length ? pcm[index] : 0;
    re[i] = sample * window[i];
    im[i] = 0;
  }
  fft.transform(re, im);
  const frame: StftFrame = {
    frameIndex: 0,
    startSample: start,
    endSample: end,
    gapBefore: false,
    re,
    im,
    rms: 0,
    peak: 0,
  };
  extractor.extract(frame, out, offset);
}
