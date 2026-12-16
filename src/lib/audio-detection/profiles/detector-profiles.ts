import type { IDBPDatabase } from "idb";
import { z } from "zod";
import {
  LEGACY_DETECTOR_CONFIG,
  mergeDetectorConfig,
  stabilisedDetectorConfig,
  type DeepPartial,
  type DetectorConfig,
} from "@/lib/audio-detection/shared/config";
import { LEGACY_PRESET_ID, STABILISED_PRESET_ID } from "@/lib/audio-detection/shared/detector-settings";
import { StorageError, toStorageError, type DetectorDB } from "./db";
import type { DetectorProfileRecord, OptimisationProvenance } from "./schema";

export type DetectorProfileView = DetectorProfileRecord & {
  builtin: boolean;
};

const EPOCH = "1970-01-01T00:00:00.000Z";

export function builtinDetectorProfiles(now = EPOCH): DetectorProfileView[] {
  return [
    {
      id: LEGACY_PRESET_ID,
      name: "Legacy",
      schemaVersion: 1,
      revision: 0,
      settings: LEGACY_DETECTOR_CONFIG,
      createdAt: now,
      updatedAt: now,
      builtin: true,
    },
    {
      id: STABILISED_PRESET_ID,
      name: "Stabilised",
      schemaVersion: 1,
      revision: 0,
      settings: stabilisedDetectorConfig(),
      createdAt: now,
      updatedAt: now,
      builtin: true,
    },
  ];
}

export function builtinSettings(id: string): DetectorConfig | undefined {
  if (id === LEGACY_PRESET_ID) return LEGACY_DETECTOR_CONFIG;
  if (id === STABILISED_PRESET_ID) return stabilisedDetectorConfig();
  return undefined;
}

export function isBuiltinDetectorId(id: string): boolean {
  return builtinSettings(id) !== undefined;
}

const DetectorProfileFileSchema = z.object({
  format: z.literal("mesician-detector-profile"),
  schemaVersion: z.literal(1),
  profile: z.object({
    id: z.string().min(1),
    name: z.string().min(1),
    schemaVersion: z.literal(1),
    revision: z.number().int().nonnegative(),
    settings: z.unknown(),
    createdAt: z.string(),
    updatedAt: z.string(),
    basedOnPreset: z.string().optional(),
    optimisation: z
      .object({
        parentDetectorId: z.string(),
        parentDetectorRevision: z.number(),
        guitarProfileId: z.string(),
        dictionaryFingerprint: z.string(),
        runId: z.string(),
        datasetId: z.string(),
        datasetRevision: z.number(),
        baselineSnapshot: z.unknown(),
        validationStatus: z.enum(["passed", "failed", "insufficient"]),
        reportId: z.string(),
        evidence: z.enum(["real", "unverified"]),
        stale: z.boolean().optional(),
      })
      .optional(),
  }),
});

function omittedTemporalFlag(input: unknown): boolean {
  if (!input || typeof input !== "object") return false;
  const solver = (input as { solver?: unknown }).solver;
  if (!solver || typeof solver !== "object") return false;
  return !Object.prototype.hasOwnProperty.call(solver, "temporalEnabled");
}

function parseSettings(input: unknown, base: DetectorConfig = LEGACY_DETECTOR_CONFIG): DetectorConfig {
  if (!input || typeof input !== "object") throw new Error("Detector settings are missing");
  const merged = mergeDetectorConfig(base, input as DeepPartial<DetectorConfig>);
  if (omittedTemporalFlag(input) && merged.solver.temporalMu > 0) {
    merged.solver = { ...merged.solver, temporalEnabled: true };
  }
  return merged;
}

export function exportDetectorProfile(profile: DetectorProfileRecord): string {
  return JSON.stringify({
    format: "mesician-detector-profile",
    schemaVersion: 1,
    profile: {
      id: profile.id,
      name: profile.name,
      schemaVersion: 1,
      revision: profile.revision,
      settings: profile.settings,
      createdAt: profile.createdAt,
      updatedAt: profile.updatedAt,
      ...(profile.basedOnPreset ? { basedOnPreset: profile.basedOnPreset } : {}),
      ...(profile.optimisation ? { optimisation: profile.optimisation } : {}),
    },
  });
}

export function parseDetectorProfileFile(json: string): DetectorProfileRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new Error("Detector profile file is not JSON");
  }
  const file = DetectorProfileFileSchema.safeParse(parsed);
  if (!file.success) throw new Error("Detector profile file failed validation");
  if (isBuiltinDetectorId(file.data.profile.id)) throw new Error("Imported ids cannot replace a built-in preset");
  const { optimisation: rawOptimisation, ...profile } = file.data.profile;
  const settings = parseSettings(profile.settings);
  const optimisation = rawOptimisation
    ? { ...rawOptimisation, baselineSnapshot: parseSettings(rawOptimisation.baselineSnapshot) }
    : undefined;
  return { ...profile, settings, ...(optimisation ? { optimisation } : {}) };
}

type Db = IDBPDatabase<DetectorDB>;

export function detectorProfileApi(database: () => Promise<Db>) {
  function hydrate(row: DetectorProfileRecord): DetectorProfileRecord {
    const optimisation = row.optimisation
      ? { ...row.optimisation, baselineSnapshot: parseSettings(row.optimisation.baselineSnapshot, row.settings) }
      : undefined;
    return { ...row, settings: parseSettings(row.settings), ...(optimisation ? { optimisation } : {}) };
  }

  async function rows(): Promise<DetectorProfileRecord[]> {
    const connection = await database();
    const stored = await connection.getAll("detectorProfiles");
    stored.sort((a, b) => a.name.localeCompare(b.name));
    return stored.map(hydrate);
  }

  return {
    async list(): Promise<DetectorProfileView[]> {
      try {
        const stored = await rows();
        return [...builtinDetectorProfiles(), ...stored.map((row) => ({ ...row, builtin: false }))];
      } catch (error) {
        throw toStorageError(error);
      }
    },

    async get(id: string): Promise<DetectorProfileView | undefined> {
      const builtin = builtinDetectorProfiles().find((profile) => profile.id === id);
      if (builtin) return builtin;
      try {
        const connection = await database();
        const row = await connection.get("detectorProfiles", id);
        return row ? { ...hydrate(row), builtin: false } : undefined;
      } catch (error) {
        throw toStorageError(error);
      }
    },

    async create(input: {
      name: string;
      settings: DetectorConfig;
      basedOnPreset?: string;
      id?: string;
      optimisation?: OptimisationProvenance;
    }): Promise<DetectorProfileRecord> {
      try {
        const now = new Date().toISOString();
        const settings = parseSettings(input.settings);
        const record: DetectorProfileRecord = {
          id: input.id ?? crypto.randomUUID(),
          name: input.name,
          schemaVersion: 1,
          revision: 1,
          settings,
          createdAt: now,
          updatedAt: now,
          ...(input.basedOnPreset ? { basedOnPreset: input.basedOnPreset } : {}),
          ...(input.optimisation
            ? { optimisation: { ...input.optimisation, baselineSnapshot: parseSettings(input.optimisation.baselineSnapshot, settings) } }
            : {}),
        };
        if (isBuiltinDetectorId(record.id)) throw new Error("Built-in preset ids are reserved");
        const connection = await database();
        const existing = await connection.get("detectorProfiles", record.id);
        if (existing) throw new Error(`A detector profile named ${existing.name} already uses this id`);
        await connection.put("detectorProfiles", record);
        return record;
      } catch (error) {
        if (error instanceof Error && error.name !== "StorageError" && !(error instanceof StorageError)) {
          if (error.message.startsWith("A detector profile") || error.message.startsWith("Built-in")) throw error;
        }
        throw toStorageError(error);
      }
    },

    async duplicate(id: string, newName?: string): Promise<DetectorProfileRecord> {
      const source = await this.get(id);
      if (!source) throw new StorageError("not-found", `Detector profile ${id} not found`);
      const name = newName?.trim() || `${source.name} copy`;
      return this.create({
        name,
        settings: source.settings,
        basedOnPreset: source.builtin ? source.id : source.basedOnPreset,
      });
    },

    async rename(id: string, name: string): Promise<void> {
      if (isBuiltinDetectorId(id)) throw new Error("Duplicate a built-in preset before renaming it");
      const trimmed = name.trim();
      if (!trimmed) throw new Error("Name is empty");
      try {
        const connection = await database();
        const row = await connection.get("detectorProfiles", id);
        if (!row) throw new StorageError("not-found", `Detector profile ${id} not found`);
        row.name = trimmed;
        row.updatedAt = new Date().toISOString();
        row.revision += 1;
        await connection.put("detectorProfiles", row);
      } catch (error) {
        if (error instanceof StorageError) throw error;
        throw toStorageError(error);
      }
    },

    async save(id: string, settings: DetectorConfig): Promise<DetectorProfileRecord> {
      if (isBuiltinDetectorId(id)) throw new Error("Duplicate a built-in preset before saving it");
      try {
        const connection = await database();
        const row = await connection.get("detectorProfiles", id);
        if (!row) throw new StorageError("not-found", `Detector profile ${id} not found`);
        const next = parseSettings(settings, row.settings);
        if (row.optimisation && JSON.stringify(next) !== JSON.stringify(parseSettings(row.settings))) {
          row.optimisation = { ...row.optimisation, validationStatus: "insufficient", stale: true };
        }
        row.settings = next;
        row.updatedAt = new Date().toISOString();
        row.revision += 1;
        await connection.put("detectorProfiles", row);
        return row;
      } catch (error) {
        if (error instanceof StorageError || (error instanceof Error && error.message.startsWith("Duplicate"))) throw error;
        throw toStorageError(error);
      }
    },

    async reset(id: string): Promise<DetectorProfileRecord> {
      if (isBuiltinDetectorId(id)) {
        const builtin = builtinDetectorProfiles().find((profile) => profile.id === id);
        if (!builtin) throw new StorageError("not-found", `Detector profile ${id} not found`);
        return builtin;
      }
      try {
        const connection = await database();
        const row = await connection.get("detectorProfiles", id);
        if (!row) throw new StorageError("not-found", `Detector profile ${id} not found`);
        const preset = row.basedOnPreset ? builtinSettings(row.basedOnPreset) : undefined;
        if (!preset) throw new Error("This profile is not based on a built-in preset");
        row.settings = preset;
        row.updatedAt = new Date().toISOString();
        row.revision += 1;
        await connection.put("detectorProfiles", row);
        return row;
      } catch (error) {
        if (error instanceof StorageError || (error instanceof Error && error.message.startsWith("This profile"))) throw error;
        throw toStorageError(error);
      }
    },

    async delete(id: string): Promise<void> {
      if (isBuiltinDetectorId(id)) throw new Error("Built-in presets cannot be deleted");
      try {
        const connection = await database();
        await connection.delete("detectorProfiles", id);
      } catch (error) {
        throw toStorageError(error);
      }
    },

    async importJson(json: string): Promise<DetectorProfileRecord> {
      const record = parseDetectorProfileFile(json);
      try {
        const connection = await database();
        const existing = await connection.get("detectorProfiles", record.id);
        if (existing) throw new Error(`A detector profile named ${existing.name} already uses this id`);
        await connection.put("detectorProfiles", record);
        return record;
      } catch (error) {
        if (error instanceof Error && error.message.startsWith("A detector profile")) throw error;
        throw toStorageError(error);
      }
    },
  };
}

export const SELECTED_DETECTOR_KEY = "mesician_nnls_detector_profile_id";
export const DETECTOR_BY_GUITAR_KEY = "mesician_nnls_detector_by_guitar";
export const EXPERIMENTS_MIGRATED_KEY = "mesician_nnls_experiments_migrated_v1";

export function readSelectedDetectorId(storage: Storage): string {
  return storage.getItem(SELECTED_DETECTOR_KEY) || LEGACY_PRESET_ID;
}

export function writeSelectedDetectorId(storage: Storage, id: string): void {
  storage.setItem(SELECTED_DETECTOR_KEY, id);
}

export function readDetectorForGuitar(storage: Storage, guitarId: string): string | undefined {
  try {
    const raw = storage.getItem(DETECTOR_BY_GUITAR_KEY);
    if (!raw) return undefined;
    const map = JSON.parse(raw) as Record<string, string>;
    return map[guitarId];
  } catch {
    return undefined;
  }
}

export function writeDetectorForGuitar(storage: Storage, guitarId: string, detectorId: string): void {
  let map: Record<string, string> = {};
  try {
    map = JSON.parse(storage.getItem(DETECTOR_BY_GUITAR_KEY) || "{}") as Record<string, string>;
  } catch {
    map = {};
  }
  map[guitarId] = detectorId;
  storage.setItem(DETECTOR_BY_GUITAR_KEY, JSON.stringify(map));
}
