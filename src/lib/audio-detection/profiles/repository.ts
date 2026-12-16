import type { IDBPDatabase, IDBPTransaction } from "idb";
import {
  DEFAULT_CALIBRATION_CONFIG,
  DEFAULT_FEATURE_CONFIG,
  type DetectorConfig,
  type FeatureConfig,
} from "@/lib/audio-detection/shared/config";
import { featureFingerprint } from "@/lib/audio-detection/shared/fingerprint";
import type { StringNumber } from "@/lib/audio-detection/shared/types";
import { openDetectorDb, StorageError, toStorageError, type DetectorDB } from "./db";
import { detectorProfileApi, exportDetectorProfile, type DetectorProfileView } from "./detector-profiles";
import type {
  AudioRecord,
  CellKey,
  CompiledDictionary,
  DetectorProfileRecord,
  PluckRecord,
  ProfileRecord,
  SessionRecord,
  TraceRecord,
} from "./schema";
import { computeCoverage, deriveProfileStatus } from "./status";

/**
 * Fields the caller supplies. The repository assigns the id, timestamps, draft status,
 * and the fingerprint of `feature`.
 */
export type CreateProfileInput = Omit<
  ProfileRecord,
  "id" | "createdAt" | "updatedAt" | "status" | "featureFingerprint" | "skippedCells" | "dictionaryId"
> &
  Partial<Pick<ProfileRecord, "skippedCells" | "storeAudio">>;

export type ImportedProfileTree = {
  profile: ProfileRecord;
  plucks: PluckRecord[];
  audio: AudioRecord[];
  dictionary: CompiledDictionary | null;
};

export interface ProfileRepository {
  /** When set, status is derived against this fingerprint instead of the profile's own. */
  setCurrentFingerprint(fingerprint: string | undefined): void;
  listProfiles(): Promise<ProfileRecord[]>;
  getProfile(id: string): Promise<ProfileRecord | undefined>;
  createProfile(input: CreateProfileInput, feature?: FeatureConfig): Promise<ProfileRecord>;
  updateProfile(id: string, patch: Partial<ProfileRecord>): Promise<ProfileRecord>;
  renameProfile(id: string, name: string): Promise<void>;
  duplicateProfile(id: string, newName?: string): Promise<ProfileRecord>;
  deleteProfile(id: string): Promise<void>;
  savePluck(pluck: PluckRecord, audio?: AudioRecord): Promise<void>;
  setPluckAccepted(id: string, accepted: boolean): Promise<void>;
  deletePluck(id: string): Promise<void>;
  listPlucks(profileId: string): Promise<PluckRecord[]>;
  listPlucksAt(profileId: string, string: StringNumber, fret: number): Promise<PluckRecord[]>;
  getAudio(id: string): Promise<AudioRecord | undefined>;
  saveAudio(audio: AudioRecord): Promise<void>;
  getNoiseAudio(profileId: string): Promise<AudioRecord | undefined>;
  /** Deletes every audio row for the profile, including the noise capture. Returns bytes freed. */
  deleteStoredAudio(profileId: string): Promise<number>;
  saveDictionary(dictionary: CompiledDictionary): Promise<void>;
  getDictionary(profileId: string, fingerprint: string): Promise<CompiledDictionary | undefined>;
  getDictionaryById(id: string): Promise<CompiledDictionary | undefined>;
  setSkippedCell(profileId: string, key: CellKey, skipped: boolean): Promise<void>;
  saveSession(session: SessionRecord): Promise<void>;
  getSession(id: string): Promise<SessionRecord | undefined>;
  latestSession(profileId: string): Promise<SessionRecord | undefined>;
  saveTrace(trace: TraceRecord): Promise<void>;
  listTraces(profileId?: string): Promise<TraceRecord[]>;
  getTrace(id: string): Promise<TraceRecord | undefined>;
  deleteTrace(id: string): Promise<void>;
  /** Writes an imported tree and derives status against `currentFingerprint`. */
  putProfileTree(tree: ImportedProfileTree, currentFingerprint: string): Promise<ProfileRecord>;
  listDetectorProfiles(): Promise<DetectorProfileView[]>;
  getDetectorProfile(id: string): Promise<DetectorProfileView | undefined>;
  createDetectorProfile(input: {
    name: string;
    settings: DetectorConfig;
    basedOnPreset?: string;
    id?: string;
    optimisation?: import("./schema").OptimisationProvenance;
  }): Promise<DetectorProfileRecord>;
  duplicateDetectorProfile(id: string, newName?: string): Promise<DetectorProfileRecord>;
  renameDetectorProfile(id: string, name: string): Promise<void>;
  saveDetectorProfile(id: string, settings: DetectorConfig): Promise<DetectorProfileRecord>;
  resetDetectorProfile(id: string): Promise<DetectorProfileRecord>;
  deleteDetectorProfile(id: string): Promise<void>;
  importDetectorProfile(json: string): Promise<DetectorProfileRecord>;
  exportDetectorProfile(id: string): Promise<string>;
}

type StoreName = "profiles" | "plucks" | "audio" | "dictionaries" | "sessions" | "traces";
type WriteTx = IDBPTransaction<DetectorDB, StoreName[], "readwrite">;

const WRITE_STORES: StoreName[] = ["profiles", "plucks", "audio", "dictionaries", "sessions", "traces"];

/** Main-thread profile store. The worker never calls this. */
export function createProfileRepository(db: Promise<IDBPDatabase<DetectorDB>> = openDetectorDb()): ProfileRepository {
  let currentFingerprint: string | undefined;

  async function database(): Promise<IDBPDatabase<DetectorDB>> {
    return db;
  }

  async function runWrite<T>(fn: (tx: WriteTx) => Promise<T>): Promise<T> {
    const connection = await database();
    const tx = connection.transaction(WRITE_STORES, "readwrite");
    try {
      const result = await fn(tx);
      await tx.done;
      return result;
    } catch (error) {
      try {
        tx.abort();
      } catch {
        /* The transaction may already be finished or aborting. */
      }
      void tx.done.catch(() => undefined);
      throw toStorageError(error);
    }
  }

  function fingerprintFor(profile: ProfileRecord): string {
    return currentFingerprint ?? profile.featureFingerprint;
  }

  async function refresh(tx: WriteTx, profile: ProfileRecord, keepTimestamps = false): Promise<ProfileRecord> {
    const plucks = await tx.objectStore("plucks").index("byProfile").getAll(profile.id);
    const dict = profile.dictionaryId
      ? await tx.objectStore("dictionaries").get(profile.dictionaryId)
      : undefined;
    const coverage = computeCoverage(profile, plucks);
    profile.status = deriveProfileStatus(profile, coverage, dict, fingerprintFor(profile));
    if (!keepTimestamps) profile.updatedAt = new Date().toISOString();
    await tx.objectStore("profiles").put(profile);
    return profile;
  }

  async function requireProfile(tx: WriteTx, id: string): Promise<ProfileRecord> {
    const profile = await tx.objectStore("profiles").get(id);
    if (!profile) throw notFound(`Profile ${id} not found`);
    return profile;
  }

  const detectors = detectorProfileApi(database);

  return {
    setCurrentFingerprint(fingerprint: string | undefined): void {
      currentFingerprint = fingerprint;
    },

    async listProfiles(): Promise<ProfileRecord[]> {
      try {
        const connection = await database();
        const profiles = await connection.getAll("profiles");
        profiles.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
        return profiles;
      } catch (error) {
        throw toStorageError(error);
      }
    },

    async getProfile(id: string): Promise<ProfileRecord | undefined> {
      try {
        const connection = await database();
        return connection.get("profiles", id);
      } catch (error) {
        throw toStorageError(error);
      }
    },

    async createProfile(input: CreateProfileInput, feature: FeatureConfig = DEFAULT_FEATURE_CONFIG): Promise<ProfileRecord> {
      try {
        const now = new Date().toISOString();
        const record: ProfileRecord = {
          ...input,
          id: crypto.randomUUID(),
          skippedCells: input.skippedCells ? [...input.skippedCells] : [],
          storeAudio: input.storeAudio ?? DEFAULT_CALIBRATION_CONFIG.storeAudio,
          featureFingerprint: await featureFingerprint(feature),
          status: "draft",
          createdAt: now,
          updatedAt: now,
        };
        delete record.dictionaryId;
        const connection = await database();
        await connection.put("profiles", record);
        return record;
      } catch (error) {
        throw toStorageError(error);
      }
    },

    async updateProfile(id: string, patch: Partial<ProfileRecord>): Promise<ProfileRecord> {
      return runWrite(async (tx) => {
        const profile = await requireProfile(tx, id);
        const rest: Partial<ProfileRecord> = { ...patch };
        delete rest.id;
        delete rest.createdAt;
        Object.assign(profile, rest);
        profile.id = id;
        return refresh(tx, profile);
      });
    },

    async renameProfile(id: string, name: string): Promise<void> {
      await runWrite(async (tx) => {
        const profile = await requireProfile(tx, id);
        profile.name = name;
        await refresh(tx, profile);
      });
    },

    async duplicateProfile(id: string, newName?: string): Promise<ProfileRecord> {
      return runWrite(async (tx) => {
        const source = await requireProfile(tx, id);
        const profileId = crypto.randomUUID();
        const plucks = await tx.objectStore("plucks").index("byProfile").getAll(id);
        const audioRows = await tx.objectStore("audio").index("byProfile").getAll(id);
        const dictionaries = await tx.objectStore("dictionaries").index("byProfile").getAll(id);

        const pluckIds = new Map<string, string>();
        for (const pluck of plucks) pluckIds.set(pluck.id, crypto.randomUUID());
        const audioIds = new Map<string, string>();
        for (const audio of audioRows) audioIds.set(audio.id, crypto.randomUUID());
        const dictionaryIds = new Map<string, string>();
        for (const dictionary of dictionaries) dictionaryIds.set(dictionary.id, crypto.randomUUID());

        const copy: ProfileRecord = copyProfile(source, {
          id: profileId,
          name: newName ?? `${source.name} copy`,
          dictionaryId: source.dictionaryId ? dictionaryIds.get(source.dictionaryId) : undefined,
          createdAt: new Date().toISOString(),
        });

        for (const pluck of plucks) {
          await tx.objectStore("plucks").put(
            copyPluck(pluck, {
              id: pluckIds.get(pluck.id) ?? crypto.randomUUID(),
              profileId,
              audioId: pluck.audioId ? audioIds.get(pluck.audioId) : undefined,
            }),
          );
        }
        for (const audio of audioRows) {
          await tx.objectStore("audio").put(
            copyAudio(audio, {
              id: audioIds.get(audio.id) ?? crypto.randomUUID(),
              profileId,
              pluckId: audio.pluckId === "noise" ? "noise" : (pluckIds.get(audio.pluckId) ?? audio.pluckId),
            }),
          );
        }
        for (const dictionary of dictionaries) {
          await tx.objectStore("dictionaries").put(
            copyDictionary(dictionary, {
              id: dictionaryIds.get(dictionary.id) ?? crypto.randomUUID(),
              profileId,
              sourcePluckIds: dictionary.sourcePluckIds.map((pluckId) => pluckIds.get(pluckId) ?? pluckId),
            }),
          );
        }
        return refresh(tx, copy);
      });
    },

    async deleteProfile(id: string): Promise<void> {
      await runWrite(async (tx) => {
        const profile = await tx.objectStore("profiles").get(id);
        if (!profile) return;
        for (const pluck of await tx.objectStore("plucks").index("byProfile").getAll(id)) {
          await tx.objectStore("plucks").delete(pluck.id);
        }
        for (const audio of await tx.objectStore("audio").index("byProfile").getAll(id)) {
          await tx.objectStore("audio").delete(audio.id);
        }
        for (const dictionary of await tx.objectStore("dictionaries").index("byProfile").getAll(id)) {
          await tx.objectStore("dictionaries").delete(dictionary.id);
        }
        for (const session of await tx.objectStore("sessions").index("byProfile").getAll(id)) {
          await tx.objectStore("sessions").delete(session.id);
        }
        for (const trace of await tx.objectStore("traces").index("byProfile").getAll(id)) {
          const next: TraceRecord = { ...trace };
          delete next.profileId;
          await tx.objectStore("traces").put(next);
        }
        await tx.objectStore("profiles").delete(id);
      });
    },

    async savePluck(pluck: PluckRecord, audio?: AudioRecord): Promise<void> {
      await runWrite(async (tx) => {
        const profile = await requireProfile(tx, pluck.profileId);
        await tx.objectStore("plucks").put(pluck);
        if (audio) await tx.objectStore("audio").put(audio);
        await refresh(tx, profile);
      });
    },

    async setPluckAccepted(id: string, accepted: boolean): Promise<void> {
      await runWrite(async (tx) => {
        const pluck = await tx.objectStore("plucks").get(id);
        if (!pluck) throw notFound(`Pluck ${id} not found`);
        pluck.accepted = accepted;
        await tx.objectStore("plucks").put(pluck);
        const profile = await requireProfile(tx, pluck.profileId);
        await refresh(tx, profile);
      });
    },

    async deletePluck(id: string): Promise<void> {
      await runWrite(async (tx) => {
        const pluck = await tx.objectStore("plucks").get(id);
        if (!pluck) return;
        await tx.objectStore("plucks").delete(id);
        if (pluck.audioId) await tx.objectStore("audio").delete(pluck.audioId);
        const profile = await tx.objectStore("profiles").get(pluck.profileId);
        if (profile) await refresh(tx, profile);
      });
    },

    async listPlucks(profileId: string): Promise<PluckRecord[]> {
      try {
        const connection = await database();
        return connection.getAllFromIndex("plucks", "byProfile", profileId);
      } catch (error) {
        throw toStorageError(error);
      }
    },

    async listPlucksAt(profileId: string, string: StringNumber, fret: number): Promise<PluckRecord[]> {
      try {
        const connection = await database();
        return connection.getAllFromIndex("plucks", "byPosition", [profileId, string, fret]);
      } catch (error) {
        throw toStorageError(error);
      }
    },

    async getAudio(id: string): Promise<AudioRecord | undefined> {
      try {
        const connection = await database();
        return connection.get("audio", id);
      } catch (error) {
        throw toStorageError(error);
      }
    },

    async saveAudio(audio: AudioRecord): Promise<void> {
      await runWrite(async (tx) => {
        if (audio.pluckId === "noise") {
          const existing = await tx.objectStore("audio").index("byProfile").getAll(audio.profileId);
          for (const row of existing) {
            if (row.pluckId === "noise" && row.id !== audio.id) await tx.objectStore("audio").delete(row.id);
          }
        }
        await tx.objectStore("audio").put(audio);
      });
    },

    async getNoiseAudio(profileId: string): Promise<AudioRecord | undefined> {
      try {
        const connection = await database();
        const rows = await connection.getAllFromIndex("audio", "byProfile", profileId);
        return rows.find((row) => row.pluckId === "noise");
      } catch (error) {
        throw toStorageError(error);
      }
    },

    async deleteStoredAudio(profileId: string): Promise<number> {
      return runWrite(async (tx) => {
        const rows = await tx.objectStore("audio").index("byProfile").getAll(profileId);
        let bytes = 0;
        for (const row of rows) {
          bytes += row.pcm.byteLength;
          await tx.objectStore("audio").delete(row.id);
        }
        const plucks = await tx.objectStore("plucks").index("byProfile").getAll(profileId);
        for (const pluck of plucks) {
          if (!pluck.audioId) continue;
          delete pluck.audioId;
          await tx.objectStore("plucks").put(pluck);
        }
        return bytes;
      });
    },

    async saveDictionary(dictionary: CompiledDictionary): Promise<void> {
      await runWrite(async (tx) => {
        const profile = await requireProfile(tx, dictionary.profileId);
        const index = tx.objectStore("dictionaries").index("byProfileFingerprint");
        const previous = await index.getAll([dictionary.profileId, dictionary.featureFingerprint]);
        for (const old of previous) {
          if (old.id !== dictionary.id) await tx.objectStore("dictionaries").delete(old.id);
        }
        await tx.objectStore("dictionaries").put(dictionary);
        profile.dictionaryId = dictionary.id;
        await refresh(tx, profile);
      });
    },

    async getDictionary(profileId: string, fingerprint: string): Promise<CompiledDictionary | undefined> {
      try {
        const connection = await database();
        const rows = await connection.getAllFromIndex("dictionaries", "byProfileFingerprint", [profileId, fingerprint]);
        return rows[rows.length - 1];
      } catch (error) {
        throw toStorageError(error);
      }
    },

    async getDictionaryById(id: string): Promise<CompiledDictionary | undefined> {
      try {
        const connection = await database();
        return connection.get("dictionaries", id);
      } catch (error) {
        throw toStorageError(error);
      }
    },

    async setSkippedCell(profileId: string, key: CellKey, skipped: boolean): Promise<void> {
      await runWrite(async (tx) => {
        const profile = await requireProfile(tx, profileId);
        const has = profile.skippedCells.includes(key);
        if (skipped && !has) profile.skippedCells = [...profile.skippedCells, key];
        if (!skipped && has) profile.skippedCells = profile.skippedCells.filter((cell) => cell !== key);
        await refresh(tx, profile);
      });
    },

    async saveSession(session: SessionRecord): Promise<void> {
      await runWrite(async (tx) => {
        await tx.objectStore("sessions").put(session);
      });
    },

    async getSession(id: string): Promise<SessionRecord | undefined> {
      try {
        const connection = await database();
        return connection.get("sessions", id);
      } catch (error) {
        throw toStorageError(error);
      }
    },

    async latestSession(profileId: string): Promise<SessionRecord | undefined> {
      try {
        const connection = await database();
        const sessions = await connection.getAllFromIndex("sessions", "byProfile", profileId);
        sessions.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
        return sessions[0];
      } catch (error) {
        throw toStorageError(error);
      }
    },

    async saveTrace(trace: TraceRecord): Promise<void> {
      await runWrite(async (tx) => {
        await tx.objectStore("traces").put(trace);
      });
    },

    async listTraces(profileId?: string): Promise<TraceRecord[]> {
      try {
        const connection = await database();
        const traces = profileId
          ? await connection.getAllFromIndex("traces", "byProfile", profileId)
          : await connection.getAll("traces");
        traces.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
        return traces;
      } catch (error) {
        throw toStorageError(error);
      }
    },

    async getTrace(id: string): Promise<TraceRecord | undefined> {
      try {
        const connection = await database();
        return connection.get("traces", id);
      } catch (error) {
        throw toStorageError(error);
      }
    },

    async deleteTrace(id: string): Promise<void> {
      await runWrite(async (tx) => {
        await tx.objectStore("traces").delete(id);
      });
    },

    async putProfileTree(tree: ImportedProfileTree, fingerprint: string): Promise<ProfileRecord> {
      return runWrite(async (tx) => {
        const previous = currentFingerprint;
        currentFingerprint = fingerprint;
        try {
          await tx.objectStore("profiles").put(tree.profile);
          for (const pluck of tree.plucks) await tx.objectStore("plucks").put(pluck);
          for (const audio of tree.audio) await tx.objectStore("audio").put(audio);
          if (tree.dictionary) await tx.objectStore("dictionaries").put(tree.dictionary);
          const profile = await requireProfile(tx, tree.profile.id);
          return await refresh(tx, profile, true);
        } finally {
          currentFingerprint = previous;
        }
      });
    },

    listDetectorProfiles: () => detectors.list(),
    getDetectorProfile: (id) => detectors.get(id),
    createDetectorProfile: (input) => detectors.create(input),
    duplicateDetectorProfile: (id, newName) => detectors.duplicate(id, newName),
    renameDetectorProfile: (id, name) => detectors.rename(id, name),
    saveDetectorProfile: (id, settings) => detectors.save(id, settings),
    resetDetectorProfile: (id) => detectors.reset(id),
    deleteDetectorProfile: (id) => detectors.delete(id),
    importDetectorProfile: (json) => detectors.importJson(json),
    async exportDetectorProfile(id: string): Promise<string> {
      const profile = await detectors.get(id);
      if (!profile) throw new StorageError("not-found", `Detector profile ${id} not found`);
      return exportDetectorProfile(profile);
    },
  };
}

function notFound(message: string): StorageError {
  return new StorageError("not-found", message);
}

function copyProfile(profile: ProfileRecord, patch: Partial<ProfileRecord>): ProfileRecord {
  return {
    ...profile,
    ...patch,
    strings: profile.strings.map((row) => ({ ...row })),
    input: { ...profile.input },
    setup: { ...profile.setup },
    skippedCells: [...profile.skippedCells],
    openStringCents: profile.openStringCents ? [...profile.openStringCents] : undefined,
    noiseFloor: profile.noiseFloor ? new Float32Array(profile.noiseFloor) : undefined,
  };
}

function copyPluck(pluck: PluckRecord, patch: Partial<PluckRecord>): PluckRecord {
  return {
    ...pluck,
    ...patch,
    flagReasons: [...pluck.flagReasons],
    quality: { ...pluck.quality },
    attackFrames: new Float32Array(pluck.attackFrames),
    sustainFrames: new Float32Array(pluck.sustainFrames),
    ...(pluck.sustainSpectrum ? { sustainSpectrum: new Float32Array(pluck.sustainSpectrum) } : {}),
    ...(pluck.sustainEnvelope ? { sustainEnvelope: new Float32Array(pluck.sustainEnvelope) } : {}),
  };
}

function copyAudio(audio: AudioRecord, patch: Partial<AudioRecord>): AudioRecord {
  return { ...audio, ...patch, pcm: new Int16Array(audio.pcm) };
}

function copyDictionary(dictionary: CompiledDictionary, patch: Partial<CompiledDictionary>): CompiledDictionary {
  return {
    ...dictionary,
    ...patch,
    columns: new Float32Array(dictionary.columns),
    columnNorms: new Float32Array(dictionary.columnNorms),
    columnMap: dictionary.columnMap.map((column) => ({ ...column })),
    positionKeys: [...dictionary.positionKeys],
    positionColumns: new Int32Array(dictionary.positionColumns),
    weights: dictionary.weights ? new Float32Array(dictionary.weights) : null,
    noiseFloor: dictionary.noiseFloor ? new Float32Array(dictionary.noiseFloor) : null,
    leakageThresholds: new Float32Array(dictionary.leakageThresholds),
    correlatedPairs: dictionary.correlatedPairs.map((pair) => [pair[0], pair[1], pair[2]]),
    missingPositions: [...dictionary.missingPositions],
    flaggedPositions: [...dictionary.flaggedPositions],
    sourcePluckIds: [...dictionary.sourcePluckIds],
  };
}
