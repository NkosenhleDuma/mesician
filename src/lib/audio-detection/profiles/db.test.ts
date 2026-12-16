import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, describe, expect, it } from "vitest";
import { DB_NAME, openDetectorDb, resetDetectorDbCache, StorageError, toStorageError } from "./db";

function indexNames(store: { indexNames: { length: number; item: (index: number) => string | null } }): string[] {
  const names: string[] = [];
  for (let i = 0; i < store.indexNames.length; i++) {
    const name = store.indexNames.item(i);
    if (name) names.push(name);
  }
  return names;
}

describe("detector db", () => {
  afterEach(() => {
    resetDetectorDbCache();
  });

  it("opens the twelve stores and their indexes", async () => {
    const factory = new IDBFactory();
    const db = await openDetectorDb(factory);
    expect(db.name).toBe(DB_NAME);
    expect([...db.objectStoreNames].sort()).toEqual([
      "audio",
      "chordAudio",
      "chordDatasets",
      "chordRuns",
      "chordTakes",
      "chordTrials",
      "detectorProfiles",
      "dictionaries",
      "plucks",
      "profiles",
      "sessions",
      "traces",
    ]);
    const tx = db.transaction([
      "profiles",
      "plucks",
      "audio",
      "dictionaries",
      "sessions",
      "traces",
      "detectorProfiles",
      "chordDatasets",
      "chordTakes",
      "chordAudio",
      "chordRuns",
      "chordTrials",
    ]);
    expect(indexNames(tx.objectStore("profiles"))).toEqual(["byUpdated"]);
    expect(indexNames(tx.objectStore("plucks")).sort()).toEqual(["byPosition", "byProfile"]);
    expect(indexNames(tx.objectStore("audio")).sort()).toEqual(["byPluck", "byProfile"]);
    expect(indexNames(tx.objectStore("dictionaries")).sort()).toEqual(["byProfile", "byProfileFingerprint"]);
    expect(indexNames(tx.objectStore("sessions"))).toEqual(["byProfile"]);
    expect(indexNames(tx.objectStore("traces")).sort()).toEqual(["byCreated", "byProfile"]);
    expect(indexNames(tx.objectStore("detectorProfiles"))).toEqual(["byUpdated"]);
    expect(indexNames(tx.objectStore("chordDatasets"))).toEqual(["byGuitar"]);
    expect(indexNames(tx.objectStore("chordTakes"))).toEqual(["byDataset"]);
    expect(indexNames(tx.objectStore("chordAudio"))).toEqual(["byDataset"]);
    expect(indexNames(tx.objectStore("chordRuns"))).toEqual(["byDataset"]);
    expect(indexNames(tx.objectStore("chordTrials"))).toEqual(["byRun"]);
    db.close();
  });

  it("memoises the open promise per factory", async () => {
    const factory = new IDBFactory();
    const first = openDetectorDb(factory);
    const second = openDetectorDb(factory);
    expect(first).toBe(second);
    const [a, b] = await Promise.all([first, second]);
    expect(a).toBe(b);
    const other = await openDetectorDb(new IDBFactory());
    expect(other).not.toBe(a);
    a.close();
    other.close();
  });

  it("maps QuotaExceededError to quota", () => {
    const error = toStorageError(new DOMException("full", "QuotaExceededError"));
    expect(error).toBeInstanceOf(StorageError);
    expect(error.code).toBe("quota");
  });
});
