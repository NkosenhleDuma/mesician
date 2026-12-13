import "fake-indexeddb/auto";
import { IDBFactory, IDBObjectStore } from "fake-indexeddb";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_DETECTOR_CONFIG } from "@/lib/audio-detection/shared/config";
import { defaultProfileStrings } from "@/lib/audio-detection/shared/tuning";
import type { SolverBackendName } from "@/lib/audio-detection/shared/types";
import { openDetectorDb, resetDetectorDbCache, StorageError } from "./db";
import { createProfileRepository, type CreateProfileInput, type ProfileRepository } from "./repository";
import type { AudioRecord, CompiledDictionary, PluckRecord, ProfileRecord, TraceRecord } from "./schema";

const FINGERPRINT = "f1-repo";

function input(name = "Guitar"): CreateProfileInput {
  return {
    name,
    schemaVersion: 1,
    instrumentType: "acoustic",
    strings: defaultProfileStrings(undefined, 0),
    referenceA4Hz: 440,
    input: { channel: 0 },
    setup: {},
    inputGain: 1,
    storeAudio: true,
    featureFingerprint: FINGERPRINT,
  } as CreateProfileInput;
}

function pluck(profileId: string, patch: Partial<PluckRecord> = {}): PluckRecord {
  return {
    id: patch.id ?? crypto.randomUUID(),
    profileId,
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
      yinHz: 82,
      centsErr: 1,
      yinConf: 0.9,
      harmonicPurity: 0.8,
      secondOnset: false,
    },
    F: 2,
    featureFingerprint: FINGERPRINT,
    attackFrames: new Float32Array([1, 0]),
    attackCount: 1,
    sustainFrames: new Float32Array([0, 1]),
    sustainCount: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
    ...patch,
  };
}

function audio(profileId: string, pluckId: string, id = crypto.randomUUID()): AudioRecord {
  return {
    id,
    profileId,
    pluckId,
    sampleRate: 22050,
    pcm: new Int16Array([10, 20, 30, 40]),
    onsetIndex: 1,
    sustainEndIndex: 4,
  };
}

function dictionary(profile: ProfileRecord, id = "dict-1"): CompiledDictionary {
  return {
    id,
    profileId: profile.id,
    featureFingerprint: profile.featureFingerprint,
    builderVersion: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
    F: 2,
    K: 1,
    binLo: 0,
    binHi: 1,
    columns: new Float32Array([1, 0]),
    columnNorms: new Float32Array([1]),
    columnMap: [{ string: 6, fret: 0, variant: "attack" }],
    positionKeys: ["6:0"],
    positionColumns: new Int32Array([0, -1]),
    weights: null,
    noiseFloor: null,
    noiseRms: 0,
    noiseNorm: 0,
    leakageThresholds: new Float32Array([1e-9]),
    correlatedPairs: [],
    missingPositions: [],
    flaggedPositions: [],
    sourcePluckIds: [],
  };
}

async function repo(): Promise<ProfileRepository> {
  resetDetectorDbCache();
  return createProfileRepository(openDetectorDb(new IDBFactory()));
}

describe("profile repository", () => {
  afterEach(() => {
    resetDetectorDbCache();
  });

  it("creates, reads, and lists profiles by updatedAt descending", async () => {
    const profiles = await repo();
    const first = await profiles.createProfile(input("First"));
    const second = await profiles.createProfile(input("Second"));
    await profiles.renameProfile(first.id, "First renamed");
    const listed = await profiles.listProfiles();
    expect(listed.map((profile) => profile.id)).toEqual([first.id, second.id]);
    expect(listed[0]?.name).toBe("First renamed");
    expect(await profiles.getProfile(second.id)).toMatchObject({ name: "Second", status: "draft" });
    expect(await profiles.getProfile("missing")).toBeUndefined();
    expect(first.featureFingerprint.startsWith("f1-")).toBe(true);
    expect(first.skippedCells).toEqual([]);
    expect(first.storeAudio).toBe(true);
  });

  it("rolls back a pluck when the audio write fails", async () => {
    const profiles = await repo();
    const profile = await profiles.createProfile(input());
    const row = pluck(profile.id);
    const clip = audio(profile.id, row.id);
    const original = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function put(this: IDBObjectStore, value: unknown, key?: IDBValidKey) {
      if (this.name === "audio") throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
      return original.call(this, value, key);
    };
    try {
      await expect(profiles.savePluck(row, clip)).rejects.toMatchObject({ name: "StorageError", code: "quota" });
    } finally {
      IDBObjectStore.prototype.put = original;
    }
    expect(await profiles.listPlucks(profile.id)).toEqual([]);
    expect(await profiles.getAudio(clip.id)).toBeUndefined();
  });

  it("deep-copies a profile with remapped audio and dictionary ids", async () => {
    const profiles = await repo();
    const profile = await profiles.createProfile(input("Original"));
    const clip = audio(profile.id, "pluck-1", "audio-1");
    const row = pluck(profile.id, { id: "pluck-1", audioId: clip.id });
    await profiles.savePluck(row, clip);
    await profiles.saveAudio(audio(profile.id, "noise", "noise-1"));
    const dict = dictionary(await profiles.getProfile(profile.id) as ProfileRecord);
    await profiles.saveDictionary(dict);
    await profiles.saveSession({
      id: "session-1",
      profileId: profile.id,
      createdAt: "2026-01-02T00:00:00.000Z",
      skipped: false,
      persisted: false,
      warnings: [],
    });

    const copy = await profiles.duplicateProfile(profile.id, "Copy");
    expect(copy.id).not.toBe(profile.id);
    expect(copy.name).toBe("Copy");
    expect(copy.dictionaryId).toBeTruthy();
    expect(copy.dictionaryId).not.toBe(dict.id);

    const copiedPlucks = await profiles.listPlucks(copy.id);
    expect(copiedPlucks).toHaveLength(1);
    expect(copiedPlucks[0]?.id).not.toBe(row.id);
    expect(copiedPlucks[0]?.audioId).toBeTruthy();
    expect(copiedPlucks[0]?.audioId).not.toBe(clip.id);
    const copiedAudio = await profiles.getAudio(copiedPlucks[0]?.audioId ?? "");
    expect(copiedAudio?.pluckId).toBe(copiedPlucks[0]?.id);
    expect(Array.from(copiedAudio?.pcm ?? [])).toEqual([10, 20, 30, 40]);

    const copiedNoise = await profiles.getNoiseAudio(copy.id);
    expect(copiedNoise?.id).not.toBe("noise-1");
    expect(copiedNoise?.pluckId).toBe("noise");
    expect(await profiles.latestSession(copy.id)).toBeUndefined();
    expect(await profiles.latestSession(profile.id)).toMatchObject({ id: "session-1" });
    expect(await profiles.getSession("session-1")).toMatchObject({ profileId: profile.id });
    expect(await profiles.getSession("missing")).toBeUndefined();

    const copiedDict = await profiles.getDictionaryById(copy.dictionaryId ?? "");
    expect(copiedDict?.profileId).toBe(copy.id);
    expect(Array.from(copiedDict?.columns ?? [])).toEqual([1, 0]);
  });

  it("cascades a profile delete and clears trace profile ids", async () => {
    const profiles = await repo();
    const profile = await profiles.createProfile(input());
    const clip = audio(profile.id, "pluck-1");
    await profiles.savePluck(pluck(profile.id, { id: "pluck-1", audioId: clip.id }), clip);
    await profiles.saveDictionary(dictionary(profile));
    await profiles.saveSession({
      id: "session-1",
      profileId: profile.id,
      createdAt: "2026-01-02T00:00:00.000Z",
      skipped: true,
      persisted: false,
      warnings: [],
    });
    const trace: TraceRecord = {
      id: "trace-1",
      name: "take",
      createdAt: "2026-01-03T00:00:00.000Z",
      source: "live",
      profileId: profile.id,
      sourceSampleRate: 48000,
      durationMs: 10,
      config: {
        feature: {
          analysisRate: 22050,
          fftSize: 4096,
          hop: 512,
          window: "hann-periodic",
          fMinHz: 40,
          fMaxHz: 8000,
          representation: "magnitude",
          highpassHz: 30,
          noiseSubtract: false,
          noiseSubtractFactor: 1,
          weighting: "identity",
          preprocVersion: 1,
        },
        solver: {
          backend: "auto",
          lambdaMode: "relative",
          alpha: 0.02,
          lambdaAbs: 0,
          maxSweeps: 30,
          tol: 1e-3,
          timeBudgetMs: 8,
          silenceGateFactor: 3,
        },
        decoder: {
          relMin: 0.05,
          absMinFactor: 2,
          stringMargin: 0.15,
          residualMax: 0.6,
          ambiguityDelta: 0.02,
          maxPositions: 6,
          relRef: 0.3,
          marginRef: 0.5,
          inspectionRel: 0.02,
        },
        tracker: {
          onFrames: 2,
          offFrames: 3,
          enterScore: 0.5,
          exitScore: 0.3,
          strumWindowMs: 120,
          reattackRatio: 1.5,
          onsetBackdateMs: 120,
          gapGraceFrames: 2,
        },
      },
      backend: "ts" satisfies SolverBackendName,
      frames: 0,
      K: 0,
      events: [],
    };
    await profiles.saveTrace(trace);
    await profiles.deleteProfile(profile.id);

    expect(await profiles.getProfile(profile.id)).toBeUndefined();
    expect(await profiles.listPlucks(profile.id)).toEqual([]);
    expect(await profiles.getAudio(clip.id)).toBeUndefined();
    expect(await profiles.getDictionary(profile.id, profile.featureFingerprint)).toBeUndefined();
    expect(await profiles.latestSession(profile.id)).toBeUndefined();
    const kept = await profiles.getTrace("trace-1");
    expect(kept?.profileId).toBeUndefined();
    expect(await profiles.listTraces()).toHaveLength(1);
    expect(await profiles.listTraces(profile.id)).toEqual([]);
  });

  it("round-trips a trace with typed arrays and typed events", async () => {
    const profiles = await repo();
    const trace: TraceRecord = {
      id: "trace-typed",
      name: "take",
      createdAt: "2026-01-01T00:00:00.000Z",
      source: "live",
      sourceSampleRate: 48000,
      pcm: Int16Array.from([1, -2, 3]),
      durationMs: 10,
      config: DEFAULT_DETECTOR_CONFIG,
      backend: "ts",
      frames: 1,
      K: 2,
      activations: Float32Array.from([0.25, 0.5]),
      summaries: [
        {
          frameIndex: 4,
          timeMs: 12,
          gapBefore: false,
          rms: 0.2,
          solverStatus: "ok",
          iterations: 3,
          converged: true,
          kkt: 0,
          objective: 1,
          relativeResidual: 0.1,
          gated: false,
          positions: [],
          pitches: [],
          timings: { featureMs: 1, solverMs: 1, decodeMs: 1 },
        },
      ],
      events: [
        {
          type: "note_on",
          note: {
            id: "n",
            pitchMidi: 40,
            startMs: 12,
            source: "nnls",
            positionStatus: "unverified",
            emittedAtMs: 1,
          },
        },
      ],
      liveEvents: [],
    };
    await profiles.saveTrace(trace);
    const loaded = await profiles.getTrace("trace-typed");
    expect(Array.from(loaded?.pcm ?? [])).toEqual([1, -2, 3]);
    expect(Array.from(loaded?.activations ?? [])).toEqual([0.25, 0.5]);
    expect(loaded?.summaries?.[0]?.frameIndex).toBe(4);
    expect(loaded?.events[0]?.type).toBe("note_on");
    expect(loaded?.liveEvents).toEqual([]);
  });

  it("clears audio ids and reports the freed bytes", async () => {
    const profiles = await repo();
    const profile = await profiles.createProfile(input());
    const clip = audio(profile.id, "pluck-1");
    await profiles.savePluck(pluck(profile.id, { id: "pluck-1", audioId: clip.id }), clip);
    await profiles.saveAudio(audio(profile.id, "noise", "noise-1"));
    const freed = await profiles.deleteStoredAudio(profile.id);
    expect(freed).toBe(clip.pcm.byteLength * 2);
    const kept = await profiles.listPlucks(profile.id);
    expect(kept[0]?.audioId).toBeUndefined();
    expect(await profiles.getAudio(clip.id)).toBeUndefined();
    expect(await profiles.getNoiseAudio(profile.id)).toBeUndefined();
  });

  it("persists ready once every open string has three accepted plucks and a dictionary", async () => {
    const profiles = await repo();
    const profile = await profiles.createProfile(input());
    const intensities = ["soft", "normal", "hard"] as const;
    for (const row of profile.strings) {
      for (const intensity of intensities) {
        await profiles.savePluck(
          pluck(profile.id, { string: row.string, fret: 0, intensity, featureFingerprint: profile.featureFingerprint }),
        );
      }
    }
    expect((await profiles.getProfile(profile.id))?.status).toBe("draft");
    await profiles.saveDictionary({ ...dictionary(profile), featureFingerprint: profile.featureFingerprint });
    expect((await profiles.getProfile(profile.id))?.status).toBe("ready");
  });

  it("throws StorageError when a profile update misses", async () => {
    const profiles = await repo();
    await expect(profiles.renameProfile("missing", "x")).rejects.toBeInstanceOf(StorageError);
  });
});
