import { wrap, type DBSchema, type IDBPDatabase } from "idb";
import type {
  AudioRecord,
  ChordAudioRecord,
  ChordDatasetRecord,
  ChordRunRecord,
  ChordTakeRecord,
  ChordTrialRecord,
  CompiledDictionary,
  DetectorProfileRecord,
  PluckRecord,
  ProfileRecord,
  SessionRecord,
  TraceRecord,
} from "./schema";

export const DB_NAME = "mesician-detector";
export const DB_VERSION = 3;

export interface DetectorDB extends DBSchema {
  profiles: { key: string; value: ProfileRecord; indexes: { byUpdated: string } };
  plucks: {
    key: string;
    value: PluckRecord;
    indexes: { byProfile: string; byPosition: [string, number, number] };
  };
  audio: { key: string; value: AudioRecord; indexes: { byProfile: string; byPluck: string } };
  dictionaries: {
    key: string;
    value: CompiledDictionary;
    indexes: { byProfile: string; byProfileFingerprint: [string, string] };
  };
  sessions: { key: string; value: SessionRecord; indexes: { byProfile: string } };
  traces: { key: string; value: TraceRecord; indexes: { byProfile: string; byCreated: string } };
  detectorProfiles: { key: string; value: DetectorProfileRecord; indexes: { byUpdated: string } };
  chordDatasets: { key: string; value: ChordDatasetRecord; indexes: { byGuitar: string } };
  chordTakes: { key: string; value: ChordTakeRecord; indexes: { byDataset: string } };
  chordAudio: { key: string; value: ChordAudioRecord; indexes: { byDataset: string } };
  chordRuns: { key: string; value: ChordRunRecord; indexes: { byDataset: string } };
  chordTrials: { key: string; value: ChordTrialRecord; indexes: { byRun: string } };
}

export type StorageErrorCode = "quota" | "unavailable" | "blocked" | "version" | "not-found" | "unknown";

export class StorageError extends Error {
  readonly code: StorageErrorCode;

  constructor(code: StorageErrorCode, message: string) {
    super(message);
    this.name = "StorageError";
    this.code = code;
  }
}

function errorName(error: unknown): string {
  if (typeof error === "object" && error !== null && "name" in error && typeof error.name === "string") {
    return error.name;
  }
  return "";
}

/** Maps IndexedDB exceptions onto `StorageError`. */
export function toStorageError(error: unknown): StorageError {
  if (error instanceof StorageError) return error;
  const name = errorName(error);
  const message = error instanceof Error && error.message ? error.message : "Storage request failed";
  switch (name) {
    case "QuotaExceededError":
      return new StorageError("quota", message);
    case "VersionError":
      return new StorageError("version", message);
    case "NotFoundError":
      return new StorageError("not-found", message);
    case "InvalidStateError":
      return new StorageError("unavailable", message);
    default:
      return new StorageError("unknown", message);
  }
}

const cache = new Map<IDBFactory, Promise<IDBPDatabase<DetectorDB>>>();

/** Drops the memo so tests can open a fresh connection. Does not delete data. */
export function resetDetectorDbCache(): void {
  cache.clear();
}

function upgradeDatabase(database: IDBPDatabase<DetectorDB>, oldVersion: number): void {
  if (oldVersion < 1) {
    const profiles = database.createObjectStore("profiles", { keyPath: "id" });
    profiles.createIndex("byUpdated", "updatedAt");

    const plucks = database.createObjectStore("plucks", { keyPath: "id" });
    plucks.createIndex("byProfile", "profileId");
    plucks.createIndex("byPosition", ["profileId", "string", "fret"]);

    const audio = database.createObjectStore("audio", { keyPath: "id" });
    audio.createIndex("byProfile", "profileId");
    audio.createIndex("byPluck", "pluckId");

    const dictionaries = database.createObjectStore("dictionaries", { keyPath: "id" });
    dictionaries.createIndex("byProfile", "profileId");
    dictionaries.createIndex("byProfileFingerprint", ["profileId", "featureFingerprint"]);

    const sessions = database.createObjectStore("sessions", { keyPath: "id" });
    sessions.createIndex("byProfile", "profileId");

    const traces = database.createObjectStore("traces", { keyPath: "id" });
    traces.createIndex("byProfile", "profileId");
    traces.createIndex("byCreated", "createdAt");
  }
  if (oldVersion < 2) {
    const detectorProfiles = database.createObjectStore("detectorProfiles", { keyPath: "id" });
    detectorProfiles.createIndex("byUpdated", "updatedAt");
  }
  if (oldVersion < 3) {
    const datasets = database.createObjectStore("chordDatasets", { keyPath: "id" });
    datasets.createIndex("byGuitar", "guitarProfileId");
    const takes = database.createObjectStore("chordTakes", { keyPath: "id" });
    takes.createIndex("byDataset", "datasetId");
    const chordAudio = database.createObjectStore("chordAudio", { keyPath: "id" });
    chordAudio.createIndex("byDataset", "datasetId");
    const runs = database.createObjectStore("chordRuns", { keyPath: "id" });
    runs.createIndex("byDataset", "datasetId");
    const trials = database.createObjectStore("chordTrials", { keyPath: "id" });
    trials.createIndex("byRun", "runId");
  }
}

function openWithFactory(factory: IDBFactory): Promise<IDBPDatabase<DetectorDB>> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const request = factory.open(DB_NAME, DB_VERSION);
    const opened = wrap(request) as Promise<IDBPDatabase<DetectorDB>>;

    request.addEventListener("upgradeneeded", (event) => {
      const versionEvent = event as IDBVersionChangeEvent;
      upgradeDatabase(wrap(request.result) as IDBPDatabase<DetectorDB>, versionEvent.oldVersion);
    });

    request.addEventListener("blocked", () => {
      if (settled) return;
      settled = true;
      reject(new StorageError("blocked", "Database upgrade is blocked by another tab"));
    });

    opened.then(
      (database) => {
        database.addEventListener("versionchange", () => {
          database.close();
          cache.delete(factory);
        });
        if (settled) {
          database.close();
          return;
        }
        settled = true;
        resolve(database);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        reject(error instanceof StorageError ? error : toStorageError(error));
      },
    );
  });
}

/**
 * Opens `mesician-detector`. The promise is memoised per `IDBFactory`.
 * Repository code calls this on the main thread only. The worker never touches IndexedDB.
 */
export function openDetectorDb(factory?: IDBFactory): Promise<IDBPDatabase<DetectorDB>> {
  const resolved = factory ?? globalThis.indexedDB;
  if (!resolved) return Promise.reject(new StorageError("unavailable", "IndexedDB is not available"));
  const existing = cache.get(resolved);
  if (existing) return existing;
  const pending = openWithFactory(resolved).catch((error: unknown) => {
    if (cache.get(resolved) === pending) cache.delete(resolved);
    throw error instanceof StorageError ? error : toStorageError(error);
  });
  cache.set(resolved, pending);
  return pending;
}
