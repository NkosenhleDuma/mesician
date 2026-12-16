import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, describe, expect, it } from "vitest";
import { LEGACY_DETECTOR_CONFIG, stabilisedDetectorConfig } from "@/lib/audio-detection/shared/config";
import { LEGACY_PRESET_ID, STABILISED_PRESET_ID } from "@/lib/audio-detection/shared/detector-settings";
import { openDetectorDb, resetDetectorDbCache } from "./db";
import { exportDetectorProfile, parseDetectorProfileFile } from "./detector-profiles";
import { createProfileRepository } from "./repository";

describe("detector profiles", () => {
  afterEach(() => {
    resetDetectorDbCache();
  });

  async function repo() {
    return createProfileRepository(openDetectorDb(new IDBFactory()));
  }

  it("lists built-ins before stored rows and refuses to overwrite an import", async () => {
    const profiles = await repo();
    const listed = await profiles.listDetectorProfiles();
    expect(listed.map((row) => row.id)).toEqual([LEGACY_PRESET_ID, STABILISED_PRESET_ID]);
    expect(listed[0]?.settings.decoder.constrained).toBe(false);
    expect(listed[1]?.settings.decoder.constrained).toBe(true);
    expect(listed[1]?.settings.solver.temporalMu).toBe(0.05);
    expect(listed[1]?.settings.solver.temporalEnabled).toBe(true);
    expect(listed[0]?.settings.solver.temporalEnabled).toBe(false);
    expect(listed[1]?.settings.decoder.residualCandidates).toBe(2);
    expect(listed[1]?.settings.tracker.perString).toBe(true);
    expect(listed[1]?.settings.tracker.offFrames).toBe(4);

    const copy = await profiles.duplicateDetectorProfile(LEGACY_PRESET_ID, "Lab");
    expect(copy.basedOnPreset).toBe(LEGACY_PRESET_ID);
    expect(copy.settings).toEqual(LEGACY_DETECTOR_CONFIG);

    const saved = await profiles.saveDetectorProfile(copy.id, stabilisedDetectorConfig());
    expect(saved.revision).toBe(copy.revision + 1);
    expect(saved.settings.decoder.constrained).toBe(true);

    const reset = await profiles.resetDetectorProfile(copy.id);
    expect(reset.settings.decoder.constrained).toBe(false);

    const json = exportDetectorProfile(saved);
    await expect(profiles.importDetectorProfile(json)).rejects.toThrow(/already uses this id/);

    await profiles.deleteDetectorProfile(copy.id);
    const imported = await profiles.importDetectorProfile(json);
    expect(imported.id).toBe(copy.id);
    expect(imported.settings.solver.temporalMu).toBe(0.05);
    await expect(profiles.deleteDetectorProfile(LEGACY_PRESET_ID)).rejects.toThrow(/cannot be deleted/);
  });

  it("turns continuity on for an older profile that stored mu without the flag", () => {
    const parsed = parseDetectorProfileFile(
      JSON.stringify({
        format: "mesician-detector-profile",
        schemaVersion: 1,
        profile: {
          id: "old-lab",
          name: "Old lab",
          schemaVersion: 1,
          revision: 2,
          settings: { solver: { temporalMu: 0.05 } },
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      }),
    );
    expect(parsed.settings.solver.temporalEnabled).toBe(true);
    expect(parsed.settings.solver.temporalMu).toBe(0.05);
    const held = parseDetectorProfileFile(
      JSON.stringify({
        format: "mesician-detector-profile",
        schemaVersion: 1,
        profile: {
          id: "held-lab",
          name: "Held",
          schemaVersion: 1,
          revision: 1,
          settings: { solver: { temporalMu: 0.05, temporalEnabled: false } },
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      }),
    );
    expect(held.settings.solver.temporalEnabled).toBe(false);
  });
});
