import { describe, expect, it } from "vitest";
import { DEFAULT_FEATURE_CONFIG, type FeatureConfig } from "./config";
import { canonicalFeatureJson, featureBinRange, featureFingerprint, fnv1a32 } from "./fingerprint";

function reversedKeys(cfg: FeatureConfig): FeatureConfig {
  return Object.fromEntries(Object.entries(cfg).reverse()) as FeatureConfig;
}

describe("feature fingerprint", () => {
  it("uses the default bin range", () => {
    expect(featureBinRange(DEFAULT_FEATURE_CONFIG)).toEqual({ binLo: 8, binHi: 1486, F: 1479 });
  });

  it("is stable, ignores hop and key order, and changes when features change", async () => {
    const base = await featureFingerprint(DEFAULT_FEATURE_CONFIG);
    expect(base.startsWith("f1-")).toBe(true);
    expect(await featureFingerprint({ ...DEFAULT_FEATURE_CONFIG })).toBe(base);
    expect(canonicalFeatureJson(reversedKeys(DEFAULT_FEATURE_CONFIG))).toBe(
      canonicalFeatureJson(DEFAULT_FEATURE_CONFIG),
    );
    expect(await featureFingerprint(reversedKeys(DEFAULT_FEATURE_CONFIG))).toBe(base);
    expect(await featureFingerprint({ ...DEFAULT_FEATURE_CONFIG, hop: 1024 })).toBe(base);

    const changed: Array<Partial<FeatureConfig>> = [
      { representation: "power" },
      { fftSize: 2048 },
      { fMinHz: 50 },
      { weighting: "inverse-noise" },
      { highpassHz: 40 },
    ];
    for (const patch of changed) {
      expect(await featureFingerprint({ ...DEFAULT_FEATURE_CONFIG, ...patch })).not.toBe(base);
    }
  });

  it("hashes the empty string with FNV-1a 32-bit", () => {
    expect(fnv1a32("")).toBe("811c9dc5");
    expect(fnv1a32("a")).not.toBe(fnv1a32(""));
  });
});
