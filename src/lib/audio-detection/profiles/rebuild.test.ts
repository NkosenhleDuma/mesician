import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import { extractPluckFrames, rmsEnvelope } from "@/lib/audio-detection/calibration/frames";
import { int16ToFloat } from "@/lib/audio-detection/calibration/pcm";
import { buildDictionary } from "@/lib/audio-detection/calibration/template-builder";
import { FeatureExtractor } from "@/lib/audio-detection/dsp/features";
import { createTsSolver } from "@/lib/audio-detection/nnls/solver-ts";
import {
  DEFAULT_CALIBRATION_CONFIG,
  DEFAULT_FEATURE_CONFIG,
  type FeatureConfig,
} from "@/lib/audio-detection/shared/config";
import { featureBinRange, featureFingerprint } from "@/lib/audio-detection/shared/fingerprint";
import { defaultProfileStrings } from "@/lib/audio-detection/shared/tuning";
import type { Intensity, StringNumber } from "@/lib/audio-detection/shared/types";
import { openDetectorDb, resetDetectorDbCache } from "./db";
import { rebuildProfile, type RebuildClient } from "./rebuild";
import { createProfileRepository, type CreateProfileInput, type ProfileRepository } from "./repository";
import type { PluckRecord } from "./schema";

const nextFeature: FeatureConfig = { ...DEFAULT_FEATURE_CONFIG, fftSize: 8192 };

const client: RebuildClient = {
  async extractFromAudio(feature, cfg, items) {
    const fingerprint = await featureFingerprint(feature);
    const extractor = new FeatureExtractor({ ...feature, noiseSubtract: false });
    return items.map((item) => {
      const pcm = int16ToFloat(item.pcm);
      const frames = extractPluckFrames(
        pcm,
        item.onsetIndex,
        item.sustainEndIndex,
        feature,
        cfg,
        extractor,
      );
      return {
        pluckId: item.pluckId,
        attack: frames.attack,
        attackCount: frames.attackCount,
        sustain: frames.sustain,
        sustainCount: frames.sustainCount,
        sustainSpectrum: frames.sustainMean,
        sustainEnvelope: rmsEnvelope(pcm, item.onsetIndex, item.sustainEndIndex, feature.hop),
        featureFingerprint: fingerprint,
      };
    });
  },
  buildDictionary(input, onProgress) {
    return buildDictionary(input, (bins, columns) => createTsSolver(bins, columns, () => 0), onProgress);
  },
};

function profiles(): ProfileRepository {
  resetDetectorDbCache();
  return createProfileRepository(openDetectorDb(new IDBFactory()));
}

function tone(): { pcm: Int16Array; onsetIndex: number; sustainEndIndex: number } {
  const onsetIndex = 8192;
  const length = onsetIndex + Math.round(0.7 * 22050);
  const pcm = new Int16Array(length);
  for (let i = 0; i < length; i++) pcm[i] = Math.round(0.25 * Math.sin((2 * Math.PI * 110 * i) / 22050) * 32767);
  return { pcm, onsetIndex, sustainEndIndex: length - 1 };
}

function pluck(profileId: string, fingerprint: string, id: string, string: StringNumber, intensity: Intensity): PluckRecord {
  return {
    id,
    profileId,
    string,
    fret: 0,
    intensity,
    accepted: true,
    flagged: false,
    flagReasons: [],
    quality: {
      peak: 0.25,
      clippedSource: false,
      sustainRms: 0.1,
      snrDb: 30,
      sustainMs: 500,
      yinHz: 110,
      centsErr: 0,
      yinConf: 0.9,
      harmonicPurity: 0.8,
      secondOnset: false,
    },
    F: 4,
    featureFingerprint: fingerprint,
    attackFrames: new Float32Array(4),
    attackCount: 1,
    sustainFrames: new Float32Array(4),
    sustainCount: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

async function create(name: string) {
  const store = profiles();
  const profile = await store.createProfile({
    name,
    schemaVersion: 1,
    instrumentType: "electric",
    strings: defaultProfileStrings(undefined, 0),
    referenceA4Hz: 440,
    input: { channel: "mix" },
    setup: {},
    inputGain: 1,
    storeAudio: true,
  } satisfies CreateProfileInput);
  return { store, profile };
}

describe("rebuildProfile", () => {
  it("re-extracts stored audio, flags the rest, and recomputes a stale noise floor", async () => {
    const { store, profile } = await create("Rebuild");
    const clip = tone();
    const kept = pluck(profile.id, profile.featureFingerprint, "kept", 6, "normal");
    kept.audioId = "audio-kept";
    await store.savePluck(kept, {
      id: "audio-kept",
      profileId: profile.id,
      pluckId: kept.id,
      sampleRate: 22050,
      pcm: clip.pcm,
      onsetIndex: clip.onsetIndex,
      sustainEndIndex: clip.sustainEndIndex,
    });
    await store.savePluck(pluck(profile.id, profile.featureFingerprint, "missing", 5, "normal"));
    const noise = new Int16Array(22050);
    for (let i = 0; i < noise.length; i++) noise[i] = ((i * 17) % 200) - 100;
    await store.saveAudio({
      id: "noise-1",
      profileId: profile.id,
      pluckId: "noise",
      sampleRate: 22050,
      pcm: noise,
      onsetIndex: 0,
      sustainEndIndex: noise.length,
    });
    await store.updateProfile(profile.id, {
      noiseFloor: new Float32Array([1, 2, 3, 4]),
      noiseRms: 0.2,
      noiseFeatureFingerprint: profile.featureFingerprint,
    });

    const fingerprint = await featureFingerprint(nextFeature);
    const rebuilt = await rebuildProfile(store, client, profile.id, nextFeature, DEFAULT_CALIBRATION_CONFIG);
    const saved = await store.listPlucks(profile.id);
    const withAudio = saved.find((row) => row.id === "kept");
    const without = saved.find((row) => row.id === "missing");
    expect(withAudio?.featureFingerprint).toBe(fingerprint);
    expect(withAudio?.F).toBe(featureBinRange(nextFeature).F);
    expect(withAudio?.needsRecapture).toBeUndefined();
    expect(withAudio?.attackCount).toBe(DEFAULT_CALIBRATION_CONFIG.attackFrames);
    expect(without?.needsRecapture).toBe(true);
    expect(rebuilt.needsRecapture).toEqual(["5:0"]);
    expect(rebuilt.dictionary.featureFingerprint).toBe(fingerprint);
    expect(rebuilt.dictionary.K).toBeGreaterThan(0);
    const stored = await store.getProfile(profile.id);
    expect(stored?.featureFingerprint).toBe(fingerprint);
    expect(stored?.noiseFloor?.length).toBe(featureBinRange(nextFeature).F);
    expect(stored?.noiseFeatureFingerprint).toBe(fingerprint);
    expect(stored?.status).toBe("draft");
    expect((await store.getDictionary(profile.id, fingerprint))?.id).toBe(rebuilt.dictionary.id);
  });

  it("is ready when every open-string cell has audio", async () => {
    const { store, profile } = await create("Complete");
    const clip = tone();
    const intensities: Intensity[] = ["soft", "normal", "hard"];
    let n = 0;
    for (const row of profile.strings) {
      for (const intensity of intensities) {
        n += 1;
        const rowPluck = pluck(profile.id, profile.featureFingerprint, `p-${row.string}-${intensity}`, row.string, intensity);
        const audioId = `a-${n}`;
        rowPluck.audioId = audioId;
        await store.savePluck(rowPluck, {
          id: audioId,
          profileId: profile.id,
          pluckId: rowPluck.id,
          sampleRate: 22050,
          pcm: clip.pcm,
          onsetIndex: clip.onsetIndex,
          sustainEndIndex: clip.sustainEndIndex,
        });
      }
    }
    const rebuilt = await rebuildProfile(store, client, profile.id, nextFeature, DEFAULT_CALIBRATION_CONFIG);
    const stored = await store.getProfile(profile.id);
    expect(rebuilt.needsRecapture).toEqual([]);
    expect(rebuilt.dictionary.featureFingerprint).toBe(stored?.featureFingerprint);
    expect(stored?.status).toBe("ready");
  });
});
