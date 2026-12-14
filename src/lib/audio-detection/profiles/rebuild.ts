import { NoiseMeasurer } from "@/lib/audio-detection/calibration/noise";
import { int16ToFloat } from "@/lib/audio-detection/calibration/pcm";
import type { BuildReport, TemplateBuildInput } from "@/lib/audio-detection/calibration/template-builder";
import { FeatureExtractor } from "@/lib/audio-detection/dsp/features";
import { StftFramer } from "@/lib/audio-detection/dsp/stft";
import type { CalibrationConfig, FeatureConfig } from "@/lib/audio-detection/shared/config";
import { featureBinRange, featureFingerprint } from "@/lib/audio-detection/shared/fingerprint";
import { positionKey } from "@/lib/audio-detection/shared/tuning";
import type { CellKey, CompiledDictionary, PluckRecord } from "./schema";
import type { ProfileRepository } from "./repository";

export type RebuildClient = {
  extractFromAudio(
    feature: FeatureConfig,
    cfg: CalibrationConfig,
    items: Array<{ pluckId: string; pcm: Int16Array; onsetIndex: number; sustainEndIndex: number }>,
  ): Promise<
    Array<{
      pluckId: string;
      attack: Float32Array;
      attackCount: number;
      sustain: Float32Array;
      sustainCount: number;
      sustainSpectrum: Float32Array;
      sustainEnvelope: Float32Array;
      featureFingerprint: string;
    }>
  >;
  buildDictionary(
    input: TemplateBuildInput,
    onProgress?: (done: number, total: number) => void,
  ): Promise<{ dictionary: CompiledDictionary; report: BuildReport }>;
};

const BATCH = 32;

/** Re-derives the noise floor from a stored analysis-rate silence capture. */
export function recomputeNoise(
  pcm: Int16Array,
  feature: FeatureConfig,
): { spectrum: Float32Array; rms: number; frames: Float32Array; n: number } {
  const samples = int16ToFloat(pcm);
  const framer = new StftFramer({ fftSize: feature.fftSize, hop: feature.hop });
  const extractor = new FeatureExtractor({ ...feature, noiseSubtract: false });
  const { F } = featureBinRange(feature);
  const measurer = new NoiseMeasurer(F, 1e9, feature.hop, feature.analysisRate);
  framer.write(samples, samples.length);
  const frameFeatures = new Float32Array(F);
  for (;;) {
    const frame = framer.computeNext();
    if (!frame) break;
    extractor.extract(frame, frameFeatures);
    measurer.pushFrame(frameFeatures, frame.rms);
  }
  return measurer.result();
}

/**
 * Re-extracts stale plucks that still have audio, then rebuilds the dictionary.
 * A stale pluck with no audio is marked `needsRecapture` and stops filling its slot.
 */
export async function rebuildProfile(
  repo: ProfileRepository,
  client: RebuildClient,
  profileId: string,
  feature: FeatureConfig,
  cfg: CalibrationConfig,
  onProgress?: (stage: "extract" | "build", done: number, total: number) => void,
): Promise<{ dictionary: CompiledDictionary; report: BuildReport; needsRecapture: CellKey[] }> {
  const profile = await repo.getProfile(profileId);
  if (!profile) throw new Error(`Profile ${profileId} not found`);
  const fingerprint = await featureFingerprint(feature);
  const { F } = featureBinRange(feature);
  const plucks = await repo.listPlucks(profileId);
  const stale = plucks.filter((pluck) => pluck.featureFingerprint !== fingerprint);
  const pending: Array<{ pluck: PluckRecord; audio: { pcm: Int16Array; onsetIndex: number; sustainEndIndex: number } }> = [];
  const needsRecapture: CellKey[] = [];

  for (const pluck of stale) {
    const audio = pluck.audioId ? await repo.getAudio(pluck.audioId) : undefined;
    if (!audio) {
      await repo.savePluck({ ...pluck, needsRecapture: true });
      const key = positionKey(pluck);
      if (!needsRecapture.includes(key)) needsRecapture.push(key);
      continue;
    }
    pending.push({
      pluck,
      audio: { pcm: audio.pcm, onsetIndex: audio.onsetIndex, sustainEndIndex: audio.sustainEndIndex },
    });
  }

  let extracted = 0;
  onProgress?.("extract", 0, pending.length);
  for (let offset = 0; offset < pending.length; offset += BATCH) {
    const batch = pending.slice(offset, offset + BATCH);
    const frames = await client.extractFromAudio(
      feature,
      cfg,
      batch.map((item) => ({
        pluckId: item.pluck.id,
        pcm: item.audio.pcm,
        onsetIndex: item.audio.onsetIndex,
        sustainEndIndex: item.audio.sustainEndIndex,
      })),
    );
    const byId = new Map(frames.map((item) => [item.pluckId, item]));
    for (const item of batch) {
      const next = byId.get(item.pluck.id);
      if (!next) continue;
      const updated: PluckRecord = {
        ...item.pluck,
        F,
        featureFingerprint: next.featureFingerprint,
        attackFrames: next.attack,
        attackCount: next.attackCount,
        sustainFrames: next.sustain,
        sustainCount: next.sustainCount,
        ...(next.sustainSpectrum.length > 0 ? { sustainSpectrum: next.sustainSpectrum } : {}),
        ...(next.sustainEnvelope.length > 0 ? { sustainEnvelope: next.sustainEnvelope } : {}),
      };
      delete updated.needsRecapture;
      await repo.savePluck(updated);
      extracted += 1;
      onProgress?.("extract", extracted, pending.length);
    }
  }

  let floor: Float32Array | null = null;
  let rms = profile.noiseRms ?? 0;
  let noiseFrames: Float32Array | null = null;
  let noiseCount = 0;
  if (profile.noiseFeatureFingerprint === fingerprint && profile.noiseFloor && profile.noiseFloor.length === F) {
    floor = profile.noiseFloor;
  } else {
    const noise = await repo.getNoiseAudio(profileId);
    if (noise) {
      const measured = recomputeNoise(noise.pcm, feature);
      floor = measured.spectrum;
      rms = measured.rms;
      noiseFrames = measured.frames;
      noiseCount = measured.n;
    }
  }

  await repo.updateProfile(profileId, {
    featureFingerprint: fingerprint,
    noiseFloor: floor ?? undefined,
    noiseRms: rms,
    noiseFeatureFingerprint: floor ? fingerprint : undefined,
  });

  const current = await repo.listPlucks(profileId);
  const built = await client.buildDictionary(
    {
      profile: { id: profile.id, strings: profile.strings, skippedCells: profile.skippedCells },
      plucks: current,
      feature,
      calibration: cfg,
      noise: { floor, rms, frames: noiseFrames, n: noiseCount },
    },
    (done, total) => onProgress?.("build", done, total),
  );
  await repo.saveDictionary(built.dictionary);
  return { dictionary: built.dictionary, report: built.report, needsRecapture };
}
