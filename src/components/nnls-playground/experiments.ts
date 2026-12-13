import {
  DEFAULT_DETECTOR_CONFIG,
  mergeDetectorConfig,
  type DeepPartial,
  type DetectorConfig,
} from "@/lib/audio-detection/shared/config";

export const EXPERIMENTS_KEY = "mesician_nnls_experiments_v1";

export type Experiment = {
  name: string;
  config: DetectorConfig;
  savedAt: string;
};

export function loadExperiments(storage: Storage): Experiment[] {
  const raw = storage.getItem(EXPERIMENTS_KEY);
  if (!raw) return [];
  try {
    return importExperiments(raw);
  } catch {
    return [];
  }
}

export function saveExperiments(storage: Storage, experiments: readonly Experiment[]): void {
  storage.setItem(EXPERIMENTS_KEY, exportExperiments(experiments));
}

export function upsertExperiment(experiments: readonly Experiment[], experiment: Experiment): Experiment[] {
  const next = experiments.filter((item) => item.name !== experiment.name);
  next.push(experiment);
  next.sort((a, b) => a.name.localeCompare(b.name));
  return next;
}

export function exportExperiments(experiments: readonly Experiment[]): string {
  return JSON.stringify(experiments);
}

export function importExperiments(json: string): Experiment[] {
  const parsed = JSON.parse(json) as unknown;
  if (!Array.isArray(parsed)) throw new Error("Experiments file must be an array");
  return parsed.map((row, index) => {
    if (!row || typeof row !== "object") throw new Error(`Invalid experiment at ${index}`);
    const record = row as { name?: unknown; config?: unknown; savedAt?: unknown };
    if (typeof record.name !== "string" || record.name.length === 0) {
      throw new Error(`Missing experiment name at ${index}`);
    }
    return {
      name: record.name,
      config: mergeDetectorConfig(DEFAULT_DETECTOR_CONFIG, (record.config ?? {}) as DeepPartial<DetectorConfig>),
      savedAt: typeof record.savedAt === "string" ? record.savedAt : new Date(0).toISOString(),
    };
  });
}
