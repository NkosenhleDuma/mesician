import { describe, expect, it } from "vitest";
import {
  DEFAULT_CALIBRATION_CONFIG,
  DEFAULT_DECODER_CONFIG,
  DEFAULT_DETECTOR_CONFIG,
  DEFAULT_FEATURE_CONFIG,
  DEFAULT_SOLVER_CONFIG,
  DEFAULT_TRACKER_CONFIG,
  mergeDetectorConfig,
  parseCalibrationConfig,
  parseDecoderConfig,
  parseFeatureConfig,
  parseSolverConfig,
  parseTrackerConfig,
  effectiveTemporalMu,
} from "./config";

describe("detector config", () => {
  it("parses every default", () => {
    expect(parseFeatureConfig(DEFAULT_FEATURE_CONFIG)).toEqual(DEFAULT_FEATURE_CONFIG);
    expect(parseSolverConfig(DEFAULT_SOLVER_CONFIG)).toEqual(DEFAULT_SOLVER_CONFIG);
    expect(parseDecoderConfig(DEFAULT_DECODER_CONFIG)).toEqual(DEFAULT_DECODER_CONFIG);
    expect(parseTrackerConfig(DEFAULT_TRACKER_CONFIG)).toEqual(DEFAULT_TRACKER_CONFIG);
    expect(parseCalibrationConfig(DEFAULT_CALIBRATION_CONFIG)).toEqual(DEFAULT_CALIBRATION_CONFIG);
  });

  it("merges one field and leaves the rest", () => {
    const merged = mergeDetectorConfig(DEFAULT_DETECTOR_CONFIG, { solver: { alpha: 0.1 } });
    expect(merged.solver.alpha).toBe(0.1);
    expect(merged.solver.backend).toBe(DEFAULT_SOLVER_CONFIG.backend);
    expect(merged.solver.maxSweeps).toBe(DEFAULT_SOLVER_CONFIG.maxSweeps);
    expect(merged.feature).toEqual(DEFAULT_FEATURE_CONFIG);
    expect(merged.decoder).toEqual(DEFAULT_DECODER_CONFIG);
    expect(merged.tracker).toEqual(DEFAULT_TRACKER_CONFIG);
  });

  it("throws when exitScore is not below enterScore", () => {
    expect(() =>
      mergeDetectorConfig(DEFAULT_DETECTOR_CONFIG, { tracker: { exitScore: 0.5 } }),
    ).toThrow();
    expect(() => parseTrackerConfig({ ...DEFAULT_TRACKER_CONFIG, exitScore: 0.9, enterScore: 0.5 })).toThrow();
  });

  it("applies continuity only when the flag and the weight are both on", () => {
    expect(effectiveTemporalMu({ temporalMu: 0.05, temporalEnabled: false })).toBe(0);
    expect(effectiveTemporalMu({ temporalMu: 0.05, temporalEnabled: true })).toBe(0.05);
    expect(effectiveTemporalMu({ temporalMu: 0.05 })).toBe(0.05);
    expect(effectiveTemporalMu({ temporalMu: 0, temporalEnabled: true })).toBe(0);
  });

  it("throws when fMaxHz is above 11025", () => {
    expect(() => parseFeatureConfig({ ...DEFAULT_FEATURE_CONFIG, fMaxHz: 12000 })).toThrow();
  });
});
