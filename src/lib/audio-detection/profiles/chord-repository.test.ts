import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, describe, expect, it } from "vitest";
import { catalogueFor } from "@/lib/audio-detection/calibration/chord-catalogue";
import { takeSplit } from "@/lib/audio-detection/calibration/chord-session";
import { openDetectorDb, resetDetectorDbCache } from "@/lib/audio-detection/profiles/db";
import { parseDetectorProfileFile } from "@/lib/audio-detection/profiles/detector-profiles";
import { createChordRepository } from "@/lib/audio-detection/profiles/chord-repository";
import { createProfileRepository } from "@/lib/audio-detection/profiles/repository";
import type { ChordDatasetRecord, ChordTakeRecord, OptimisationProvenance } from "@/lib/audio-detection/profiles/schema";
import { LEGACY_DETECTOR_CONFIG, mergeDetectorConfig } from "@/lib/audio-detection/shared/config";
import { defaultProfileStrings, STANDARD_OPEN_MIDI } from "@/lib/audio-detection/shared/tuning";

describe("chord storage", () => {
  afterEach(() => {
    resetDetectorDbCache();
  });

  it("stores a take apart from the dictionary and keeps the source detector", async () => {
    const factory = new IDBFactory();
    const profiles = createProfileRepository(openDetectorDb(factory));
    const chords = createChordRepository(openDetectorDb(factory));
    const source = await profiles.createDetectorProfile({ name: "Source", settings: LEGACY_DETECTOR_CONFIG });
    const exercise = catalogueFor(defaultProfileStrings(STANDARD_OPEN_MIDI, 22)).exercises[0]!;
    const provenance: OptimisationProvenance = {
      parentDetectorId: source.id,
      parentDetectorRevision: source.revision,
      guitarProfileId: "guitar",
      dictionaryFingerprint: "fp",
      runId: "run",
      datasetId: "dataset",
      datasetRevision: 1,
      baselineSnapshot: source.settings,
      validationStatus: "passed",
      reportId: "run",
      evidence: "real",
    };
    const derived = await profiles.createDetectorProfile({
      name: "Derived",
      settings: mergeDetectorConfig(LEGACY_DETECTOR_CONFIG, { solver: { alpha: 0.04 } }),
      optimisation: provenance,
    });
    expect(derived.id).not.toBe(source.id);
    const again = await profiles.getDetectorProfile(source.id);
    expect(again?.revision).toBe(source.revision);
    expect(again?.settings.solver.alpha).toBe(LEGACY_DETECTOR_CONFIG.solver.alpha);
    const db = await openDetectorDb(factory);
    expect(await db.getAll("dictionaries")).toHaveLength(0);

    const unchanged = await profiles.saveDetectorProfile(derived.id, derived.settings);
    expect(unchanged.optimisation?.validationStatus).toBe("passed");
    expect(unchanged.optimisation?.stale).toBeFalsy();
    const edited = await profiles.saveDetectorProfile(derived.id, mergeDetectorConfig(derived.settings, { solver: { alpha: 0.01 } }));
    expect(edited.id).toBe(derived.id);
    expect(edited.optimisation?.stale).toBe(true);
    expect(edited.optimisation?.validationStatus).toBe("insufficient");
    expect((await profiles.getDetectorProfile(source.id))?.revision).toBe(source.revision);

    const exported = parseDetectorProfileFile(await profiles.exportDetectorProfile(derived.id));
    expect(exported.optimisation?.runId).toBe("run");
    expect(exported.optimisation?.stale).toBe(true);

    const dataset: ChordDatasetRecord = {
      id: "dataset",
      revision: 1,
      guitarProfileId: "guitar",
      dictionaryId: "dict",
      dictionaryFingerprint: "fp",
      exercises: [exercise],
      omitted: [],
      takeIds: [],
      schemaVersion: 1,
      status: "recording",
      createdAt: "t",
      updatedAt: "t",
    };
    const take: ChordTakeRecord = {
      id: "take",
      datasetId: "dataset",
      exerciseId: exercise.id,
      role: exercise.role,
      pass: 1,
      split: takeSplit(exercise.role, 1),
      pcmId: "audio",
      pcmHash: "h",
      sampleRate: 22050,
      expectedPositions: exercise.positions,
      expectedSilentStrings: exercise.silentStrings,
      kind: exercise.kind,
      attacksExpected: exercise.attacksExpected,
      onsetSample: 1,
      stableStartSample: 2,
      stableEndSample: 3,
      quality: "confirmed",
      qualityFlags: [],
      capture: "microphone",
      createdAt: "t",
    };
    await chords.saveDataset(dataset);
    await chords.saveTake(dataset, take, { id: "audio", datasetId: "dataset", sampleRate: 22050, pcm: new Int16Array([1, 2, 3]) });
    expect((await chords.listTakes("dataset")).map((row) => row.id)).toEqual(["take"]);
    expect((await chords.getAudio("audio"))?.pcm).toEqual(new Int16Array([1, 2, 3]));
    await chords.deleteTake("take");
    expect(await chords.listTakes("dataset")).toEqual([]);
    expect(await chords.getAudio("audio")).toBeUndefined();
  });
});
