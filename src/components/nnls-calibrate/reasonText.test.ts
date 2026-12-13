import { describe, expect, it } from "vitest";
import { QUALITY_REASONS } from "@/lib/audio-detection/calibration/quality";
import { reasonText } from "./reasonText";

describe("reasonText", () => {
  it("has copy for every quality reason", () => {
    for (const code of QUALITY_REASONS) {
      const text = reasonText(code);
      expect(text.length).toBeGreaterThan(0);
      expect(text).not.toBe(code);
    }
  });
});
