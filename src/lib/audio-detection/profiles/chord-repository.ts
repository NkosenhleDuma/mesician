import type { IDBPDatabase } from "idb";
import { openDetectorDb, toStorageError, type DetectorDB } from "./db";
import type { ChordAudioRecord, ChordDatasetRecord, ChordRunRecord, ChordTakeRecord, ChordTrialRecord } from "./schema";

export function createChordRepository(database: Promise<IDBPDatabase<DetectorDB>> = openDetectorDb()) {
  async function connection(): Promise<IDBPDatabase<DetectorDB>> {
    return database;
  }

  return {
    async saveDataset(dataset: ChordDatasetRecord): Promise<void> {
      try {
        const db = await connection();
        await db.put("chordDatasets", dataset);
      } catch (error) {
        throw toStorageError(error);
      }
    },

    async getDataset(id: string): Promise<ChordDatasetRecord | undefined> {
      try {
        const db = await connection();
        return db.get("chordDatasets", id);
      } catch (error) {
        throw toStorageError(error);
      }
    },

    async latestDataset(guitarProfileId: string, dictionaryFingerprint: string): Promise<ChordDatasetRecord | undefined> {
      try {
        const db = await connection();
        const rows = await db.getAllFromIndex("chordDatasets", "byGuitar", guitarProfileId);
        return rows
          .filter((row) => row.dictionaryFingerprint === dictionaryFingerprint)
          .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))[0];
      } catch (error) {
        throw toStorageError(error);
      }
    },

    async saveTake(dataset: ChordDatasetRecord, take: ChordTakeRecord, audio: ChordAudioRecord): Promise<ChordDatasetRecord> {
      try {
        const db = await connection();
        const tx = db.transaction(["chordDatasets", "chordTakes", "chordAudio"], "readwrite");
        await tx.objectStore("chordAudio").put(audio);
        await tx.objectStore("chordTakes").put(take);
        const next: ChordDatasetRecord = {
          ...dataset,
          takeIds: [...new Set([...dataset.takeIds, take.id])],
          updatedAt: new Date().toISOString(),
        };
        await tx.objectStore("chordDatasets").put(next);
        await tx.done;
        return next;
      } catch (error) {
        throw toStorageError(error);
      }
    },

    async deleteTake(takeId: string): Promise<void> {
      try {
        const db = await connection();
        const take = await db.get("chordTakes", takeId);
        if (!take) return;
        const dataset = await db.get("chordDatasets", take.datasetId);
        const tx = db.transaction(["chordDatasets", "chordTakes", "chordAudio"], "readwrite");
        await tx.objectStore("chordTakes").delete(takeId);
        await tx.objectStore("chordAudio").delete(take.pcmId);
        if (dataset) {
          await tx.objectStore("chordDatasets").put({
            ...dataset,
            takeIds: dataset.takeIds.filter((id) => id !== takeId),
            updatedAt: new Date().toISOString(),
          });
        }
        await tx.done;
      } catch (error) {
        throw toStorageError(error);
      }
    },

    async listTakes(datasetId: string): Promise<ChordTakeRecord[]> {
      try {
        const db = await connection();
        const rows = await db.getAllFromIndex("chordTakes", "byDataset", datasetId);
        return rows.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
      } catch (error) {
        throw toStorageError(error);
      }
    },

    async getAudio(id: string): Promise<ChordAudioRecord | undefined> {
      try {
        const db = await connection();
        return db.get("chordAudio", id);
      } catch (error) {
        throw toStorageError(error);
      }
    },

    async saveRun(run: ChordRunRecord): Promise<void> {
      try {
        const db = await connection();
        await db.put("chordRuns", run);
      } catch (error) {
        throw toStorageError(error);
      }
    },

    async getRun(id: string): Promise<ChordRunRecord | undefined> {
      try {
        const db = await connection();
        return db.get("chordRuns", id);
      } catch (error) {
        throw toStorageError(error);
      }
    },

    async latestRun(datasetId: string): Promise<ChordRunRecord | undefined> {
      try {
        const db = await connection();
        const rows = await db.getAllFromIndex("chordRuns", "byDataset", datasetId);
        return rows.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))[0];
      } catch (error) {
        throw toStorageError(error);
      }
    },

    async saveTrial(trial: ChordTrialRecord): Promise<void> {
      try {
        const db = await connection();
        await db.put("chordTrials", trial);
      } catch (error) {
        throw toStorageError(error);
      }
    },

    async listTrials(runId: string): Promise<ChordTrialRecord[]> {
      try {
        const db = await connection();
        const rows = await db.getAllFromIndex("chordTrials", "byRun", runId);
        return rows.sort((left, right) => left.index - right.index);
      } catch (error) {
        throw toStorageError(error);
      }
    },
  };
}

export type ChordRepository = ReturnType<typeof createChordRepository>;
