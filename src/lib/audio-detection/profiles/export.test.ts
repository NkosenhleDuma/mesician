import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import { DEFAULT_FEATURE_CONFIG } from "@/lib/audio-detection/shared/config";
import { defaultProfileStrings } from "@/lib/audio-detection/shared/tuning";
import { openDetectorDb, resetDetectorDbCache } from "./db";
import { b64ToFloat32, b64ToInt16, b64ToInt32, exportProfile, typedToB64 } from "./export";
import { createProfileRepository, type CreateProfileInput } from "./repository";
import { ProfileFileSchema, type PluckRecord } from "./schema";

function sameBytes(left: ArrayBufferView, right: ArrayBufferView): void {
  const a = new Uint8Array(left.buffer, left.byteOffset, left.byteLength);
  const b = new Uint8Array(right.buffer, right.byteOffset, right.byteLength);
  expect(Array.from(a)).toEqual(Array.from(b));
}

describe("typed array base64", () => {
  it("round-trips Float32, Int16, and Int32 including NaN payloads", () => {
    const floats = new Float32Array([1.25, -0, Number.NaN, Number.POSITIVE_INFINITY]);
    const payload = new Uint8Array([0x01, 0x00, 0x80, 0x7f]);
    const nan = new Float32Array(payload.buffer);
    const ints = new Int16Array([-3, 0, 32767]);
    const int32 = new Int32Array([-1, 42]);
    sameBytes(b64ToFloat32(typedToB64(floats)), floats);
    sameBytes(b64ToFloat32(typedToB64(nan)), nan);
    sameBytes(b64ToInt16(typedToB64(ints)), ints);
    sameBytes(b64ToInt32(typedToB64(int32)), int32);
    expect(typedToB64(new Float32Array(0))).toBe("");
    expect(b64ToFloat32("")).toHaveLength(0);
  });
});

describe("exportProfile", () => {
  it("writes a file that matches the profile schema", async () => {
    resetDetectorDbCache();
    const repo = createProfileRepository(openDetectorDb(new IDBFactory()));
    const created = await repo.createProfile({
      name: "Export",
      schemaVersion: 1,
      instrumentType: "electric",
      strings: defaultProfileStrings(),
      referenceA4Hz: 440,
      input: { channel: "mix" },
      setup: { notes: "bridge" },
      inputGain: 1,
      storeAudio: true,
    } satisfies CreateProfileInput);
    await repo.updateProfile(created.id, {
      noiseFloor: new Float32Array([0.1, 0.2]),
      noiseRms: 0.01,
      noiseFeatureFingerprint: created.featureFingerprint,
    });
    const pluck: PluckRecord = {
      id: "pluck-1",
      profileId: created.id,
      string: 6,
      fret: 0,
      intensity: "normal",
      accepted: true,
      flagged: false,
      flagReasons: [],
      quality: {
        peak: 0.4,
        clippedSource: false,
        sustainRms: 0.1,
        snrDb: 30,
        sustainMs: 400,
        yinHz: 82.4,
        centsErr: 1,
        yinConf: 0.9,
        harmonicPurity: 0.8,
        secondOnset: false,
      },
      F: 2,
      featureFingerprint: created.featureFingerprint,
      attackFrames: new Float32Array([0.2, 0.3]),
      attackCount: 1,
      sustainFrames: new Float32Array([0.4, 0.5]),
      sustainCount: 1,
      audioId: "audio-1",
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    await repo.savePluck(pluck, {
      id: "audio-1",
      profileId: created.id,
      pluckId: pluck.id,
      sampleRate: 22050,
      pcm: new Int16Array([1, -2, 3]),
      onsetIndex: 0,
      sustainEndIndex: 3,
    });
    await repo.saveDictionary({
      id: "dict-1",
      profileId: created.id,
      featureFingerprint: created.featureFingerprint,
      builderVersion: 1,
      createdAt: "2026-01-01T00:00:00.000Z",
      F: 2,
      K: 1,
      binLo: 8,
      binHi: 9,
      columns: new Float32Array([1, 0]),
      columnNorms: new Float32Array([1]),
      columnMap: [{ string: 6, fret: 0, variant: "attack" }],
      positionKeys: ["6:0"],
      positionColumns: new Int32Array([0, -1]),
      weights: null,
      noiseFloor: new Float32Array([0.1, 0.2]),
      noiseRms: 0.01,
      noiseNorm: 0.22,
      leakageThresholds: new Float32Array([1e-4]),
      correlatedPairs: [[0, 1, 0.99]],
      missingPositions: [],
      flaggedPositions: [],
      sourcePluckIds: [pluck.id],
    });

    const blob = await exportProfile(repo, created.id, {
      includePlucks: true,
      includeAudio: true,
      feature: DEFAULT_FEATURE_CONFIG,
    });
    const json = ProfileFileSchema.parse(JSON.parse(await blob.text()));
    expect(json.format).toBe("mesician-profile");
    expect(json.profile.name).toBe("Export");
    expect(json.plucks).toHaveLength(1);
    expect(json.audio).toHaveLength(1);
    expect(json.dictionary?.K).toBe(1);
    expect(Array.from(b64ToFloat32(json.profile.noiseFloor_b64 ?? ""))).toEqual(
      Array.from(new Float32Array([0.1, 0.2])),
    );
  });
});
