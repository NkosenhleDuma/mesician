import { describe, expect, it } from "vitest";
import { DEFAULT_DETECTOR_CONFIG } from "@/lib/audio-detection/shared/config";
import {
  exportExperiments,
  importExperiments,
  loadExperiments,
  saveExperiments,
  upsertExperiment,
  type Experiment,
} from "./experiments";

class MemoryStorage implements Storage {
  private readonly map = new Map<string, string>();
  get length(): number {
    return this.map.size;
  }
  clear(): void {
    this.map.clear();
  }
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null;
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
}

describe("experiments", () => {
  it("saves, loads, exports, and imports named configs", () => {
    const storage = new MemoryStorage();
    const experiment: Experiment = {
      name: "tighter gate",
      config: { ...DEFAULT_DETECTOR_CONFIG, decoder: { ...DEFAULT_DETECTOR_CONFIG.decoder, relMin: 0.2 } },
      savedAt: "2026-01-01T00:00:00.000Z",
    };
    saveExperiments(storage, upsertExperiment([], experiment));
    expect(loadExperiments(storage).map((item) => item.name)).toEqual(["tighter gate"]);
    const imported = importExperiments(exportExperiments([experiment]));
    expect(imported[0]?.config.decoder.relMin).toBe(0.2);
    expect(imported[0]?.savedAt).toBe(experiment.savedAt);
  });

  it("rejects a file that is not an array", () => {
    expect(() => importExperiments("{}")).toThrow(/array/);
  });
});
