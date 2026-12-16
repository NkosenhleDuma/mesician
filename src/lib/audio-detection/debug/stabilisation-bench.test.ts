import { describe, expect, it } from "vitest";
import { stabilisedDetectorConfig } from "@/lib/audio-detection/shared/config";
import { compareDetectorPresets } from "./stabilisation-bench";

describe("synthetic stabilisation bench", () => {
  it("keeps one fret per string and does not lose pitch or add sustain switches", async () => {
    const report = await compareDetectorPresets();
    expect(report.stabilised.overlaps).toBe(0);
    expect(report.legacy.pitchF1 - report.stabilised.pitchF1).toBeLessThanOrEqual(0.01);
    expect(report.stabilised.sustainSwitches).toBeLessThanOrEqual(report.legacy.sustainSwitches);
    expect(stabilisedDetectorConfig().feature.weighting).toBe(report.promoteWeighting ? "inverse-magnitude" : "identity");
    expect(report.ablations["constraints-off"]).toBeDefined();
  }, 180000);
});
