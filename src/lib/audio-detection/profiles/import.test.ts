import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import { DEFAULT_FEATURE_CONFIG } from "@/lib/audio-detection/shared/config";
import { featureFingerprint } from "@/lib/audio-detection/shared/fingerprint";
import { defaultProfileStrings } from "@/lib/audio-detection/shared/tuning";
import { openDetectorDb, resetDetectorDbCache } from "./db";
import { b64ToFloat32, exportProfile, typedToB64, type ExportOptions } from "./export";
import { commitImport, previewImport, type ProfileFileSource } from "./import";
import { createProfileRepository, type CreateProfileInput, type ProfileRepository } from "./repository";
import type { PluckRecord, ProfileFileJson } from "./schema";

const opts: ExportOptions = { includePlucks: true, includeAudio: true, feature: DEFAULT_FEATURE_CONFIG };

function source(body: string | unknown, size = 0): ProfileFileSource {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return { size: size || text.length, text: async () => text };
}

async function emptyRepo(): Promise<ProfileRepository> {
  resetDetectorDbCache();
  return createProfileRepository(openDetectorDb(new IDBFactory()));
}

async function savedFile(): Promise<{ repo: ProfileRepository; json: ProfileFileJson; fingerprint: string }> {
  const repo = await emptyRepo();
  const created = await repo.createProfile({
    name: "Round",
    schemaVersion: 1,
    instrumentType: "acoustic",
    strings: defaultProfileStrings(undefined, 0),
    referenceA4Hz: 440,
    input: { channel: 0 },
    setup: {},
    inputGain: 1,
    storeAudio: true,
  } satisfies CreateProfileInput);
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
      yinHz: 82,
      centsErr: 0,
      yinConf: 0.9,
      harmonicPurity: 0.8,
      secondOnset: false,
    },
    F: 2,
    featureFingerprint: created.featureFingerprint,
    attackFrames: new Float32Array([0.25, 0.5]),
    attackCount: 1,
    sustainFrames: new Float32Array([0.75, 1]),
    sustainCount: 1,
    audioId: "audio-1",
    createdAt: "2026-01-01T00:00:00.000Z",
  };
  await repo.savePluck(pluck, {
    id: "audio-1",
    profileId: created.id,
    pluckId: pluck.id,
    sampleRate: 22050,
    pcm: new Int16Array([4, 5, 6]),
    onsetIndex: 1,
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
    binLo: 1,
    binHi: 2,
    columns: new Float32Array([0.6, 0.8]),
    columnNorms: new Float32Array([1]),
    columnMap: [{ string: 6, fret: 0, variant: "sustain" }],
    positionKeys: ["6:0"],
    positionColumns: new Int32Array([-1, 0]),
    weights: null,
    noiseFloor: null,
    noiseRms: 0,
    noiseNorm: 0,
    leakageThresholds: new Float32Array([1e-3]),
    correlatedPairs: [],
    missingPositions: ["5:0"],
    flaggedPositions: [],
    sourcePluckIds: [pluck.id],
  });
  const blob = await exportProfile(repo, created.id, opts);
  return { repo, json: JSON.parse(await blob.text()) as ProfileFileJson, fingerprint: created.featureFingerprint };
}

async function expectReject(file: ProfileFileSource, fingerprint: string, message: string): Promise<void> {
  const repo = await emptyRepo();
  await expect(previewImport(file, repo, fingerprint)).rejects.toThrow(message);
}

describe("previewImport", () => {
  it("rejects an oversize file before reading it", async () => {
    let read = false;
    const file: ProfileFileSource = {
      size: 150 * 1024 * 1024 + 1,
      text: async () => {
        read = true;
        return "{}";
      },
    };
    await expect(previewImport(file, await emptyRepo(), "f1-x")).rejects.toThrow("Profile file exceeds 150 MB");
    expect(read).toBe(false);
  });

  it("rejects invalid JSON", async () => {
    await expectReject(source("{"), "f1-x", "Profile file is not valid JSON");
  });

  it("rejects the wrong format", async () => {
    await expectReject(source({ format: "other", schemaVersion: 1 }), "f1-x", 'Expected format "mesician-profile"');
  });

  it("rejects an unsupported schemaVersion", async () => {
    await expectReject(
      source({ format: "mesician-profile", schemaVersion: 2 }),
      "f1-x",
      "Unsupported schemaVersion; expected 1",
    );
  });

  it("rejects a file that fails schema validation", async () => {
    const { json, fingerprint } = await savedFile();
    const broken = { ...json, profile: { ...json.profile, name: 4 } };
    await expectReject(source(broken), fingerprint, "Invalid profile file");
  });

  it("rejects columns whose length is not F*K", async () => {
    const { json, fingerprint } = await savedFile();
    json.dictionary!.columns_b64 = typedToB64(new Float32Array([1, 2, 3]));
    await expectReject(source(json), fingerprint, "columns length 3 does not equal F*K (2)");
  });

  it("rejects a columnMap whose length is not K", async () => {
    const { json, fingerprint } = await savedFile();
    json.dictionary!.columnMap = [];
    await expectReject(source(json), fingerprint, "columnMap length 0 does not equal K (1)");
  });

  it("rejects positionColumns whose length is not 2*positionKeys", async () => {
    const { json, fingerprint } = await savedFile();
    json.dictionary!.positionKeys = ["6:0", "5:0"];
    await expectReject(source(json), fingerprint, "positionColumns length 2 does not equal 2*positionKeys (4)");
  });

  it("rejects a non-finite column", async () => {
    const { json, fingerprint } = await savedFile();
    const columns = b64ToFloat32(json.dictionary!.columns_b64);
    columns[0] = Number.NaN;
    json.dictionary!.columns_b64 = typedToB64(columns);
    await expectReject(source(json), fingerprint, "Dictionary columns contain a non-finite value");
  });

  it("rejects a negative column", async () => {
    const { json, fingerprint } = await savedFile();
    const columns = b64ToFloat32(json.dictionary!.columns_b64);
    columns[0] = -0.2;
    json.dictionary!.columns_b64 = typedToB64(columns);
    await expectReject(source(json), fingerprint, "Dictionary columns must be >= 0");
  });

  it("rejects a negative leakage threshold", async () => {
    const { json, fingerprint } = await savedFile();
    const leakage = b64ToFloat32(json.dictionary!.leakageThresholds_b64);
    leakage[0] = -1;
    json.dictionary!.leakageThresholds_b64 = typedToB64(leakage);
    await expectReject(source(json), fingerprint, "leakageThresholds must be >= 0");
  });

  it("rejects an openMidi outside 20..90", async () => {
    const { json, fingerprint } = await savedFile();
    json.profile.strings[0].openMidi = 10;
    await expectReject(source(json), fingerprint, "openMidi 10 is outside 20..90");
  });

  it("rejects a maxFret outside 0..30", async () => {
    const { json, fingerprint } = await savedFile();
    json.profile.strings[0].maxFret = 31;
    await expectReject(source(json), fingerprint, "maxFret 31 is outside 0..30");
  });

  it("rejects a string number outside 1..6", async () => {
    const { json, fingerprint } = await savedFile();
    json.profile.strings[0].string = 7;
    await expectReject(source(json), fingerprint, "String number 7 is outside 1..6");
  });

  it("rejects duplicate string numbers", async () => {
    const { json, fingerprint } = await savedFile();
    json.profile.strings[1].string = json.profile.strings[0].string;
    await expectReject(source(json), fingerprint, `Duplicate string number ${json.profile.strings[0].string}`);
  });

  it("rejects a pluck whose frame length does not match count*F", async () => {
    const { json, fingerprint } = await savedFile();
    json.plucks![0].attackCount = 4;
    await expectReject(source(json), fingerprint, "Pluck pluck-1 attackFrames length does not equal attackCount*F");
  });
});

describe("commitImport", () => {
  it("round-trips a profile, ignoring exportedAt", async () => {
    const { json, fingerprint } = await savedFile();
    const dest = await emptyRepo();
    const preview = await previewImport(source(json), dest, fingerprint);
    expect(preview.compatible).toBe(true);
    expect(preview.counts).toEqual({ plucks: 1, audio: 1, K: 1 });
    const imported = await commitImport(preview, dest, { asCopy: false });
    const again = JSON.parse(await (await exportProfile(dest, imported.id, opts)).text()) as ProfileFileJson;
    const left = { ...json, exportedAt: "" };
    const right = { ...again, exportedAt: "" };
    expect(right).toEqual(left);
  });

  it("throws on an id conflict unless importing as a copy", async () => {
    const { repo, json, fingerprint } = await savedFile();
    const preview = await previewImport(source(json), repo, fingerprint);
    expect(preview.idConflict).toBe(true);
    await expect(commitImport(preview, repo, { asCopy: false })).rejects.toThrow(
      "Profile id already exists. Import as a copy.",
    );
    expect(await repo.listProfiles()).toHaveLength(1);
  });

  it("remaps every id when importing as a copy", async () => {
    const { repo, json, fingerprint } = await savedFile();
    const preview = await previewImport(source(json), repo, fingerprint);
    const copy = await commitImport(preview, repo, { asCopy: true });
    expect(copy.id).not.toBe(json.profile.id);
    expect(copy.name).toBe("Round (imported)");
    expect(copy.dictionaryId).toBeTruthy();
    expect(copy.dictionaryId).not.toBe("dict-1");
    const plucks = await repo.listPlucks(copy.id);
    expect(plucks).toHaveLength(1);
    expect(plucks[0]?.id).not.toBe("pluck-1");
    expect(plucks[0]?.profileId).toBe(copy.id);
    expect(plucks[0]?.audioId).not.toBe("audio-1");
    const clip = await repo.getAudio(plucks[0]?.audioId ?? "");
    expect(clip?.pluckId).toBe(plucks[0]?.id);
    expect(clip?.profileId).toBe(copy.id);
    const dictionary = await repo.getDictionaryById(copy.dictionaryId ?? "");
    expect(dictionary?.profileId).toBe(copy.id);
    expect(dictionary?.sourcePluckIds).toEqual([plucks[0]?.id]);
    expect(await repo.listProfiles()).toHaveLength(2);
  });

  it("imports an incompatible fingerprint without overwriting it", async () => {
    const { json, fingerprint } = await savedFile();
    const dest = await emptyRepo();
    const other = await featureFingerprint({ ...DEFAULT_FEATURE_CONFIG, fftSize: 2048 });
    expect(other).not.toBe(fingerprint);
    const preview = await previewImport(source(json), dest, other);
    expect(preview.compatible).toBe(false);
    const imported = await commitImport(preview, dest, { asCopy: false });
    expect(imported.featureFingerprint).toBe(fingerprint);
    expect(imported.status).toBe("incompatible");
  });
});
