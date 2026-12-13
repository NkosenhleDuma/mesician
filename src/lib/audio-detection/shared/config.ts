import { z } from "zod";

const nyquist = (cfg: { fMinHz: number; fMaxHz: number; analysisRate: number }) =>
  cfg.fMinHz < cfg.fMaxHz && cfg.fMaxHz < cfg.analysisRate / 2;

export const FeatureConfigSchema = z
  .object({
    analysisRate: z.literal(22050),
    fftSize: z.union([z.literal(2048), z.literal(4096), z.literal(8192)]),
    hop: z.number().int().min(128).max(4096),
    window: z.literal("hann-periodic"),
    fMinHz: z.number().min(20).max(500),
    fMaxHz: z.number().min(1000).max(11000),
    representation: z.enum(["magnitude", "power"]),
    highpassHz: z.number().min(0).max(80),
    noiseSubtract: z.boolean(),
    noiseSubtractFactor: z.number().min(0).max(4),
    weighting: z.enum(["identity", "inverse-noise"]),
    preprocVersion: z.literal(1),
  })
  .refine(nyquist, { message: "fMinHz < fMaxHz < analysisRate/2" });

export type FeatureConfig = z.infer<typeof FeatureConfigSchema>;

export const DEFAULT_FEATURE_CONFIG: FeatureConfig = {
  analysisRate: 22050,
  fftSize: 4096,
  hop: 512,
  window: "hann-periodic",
  fMinHz: 40,
  fMaxHz: 8000,
  representation: "magnitude",
  highpassHz: 30,
  noiseSubtract: false,
  noiseSubtractFactor: 1.0,
  weighting: "identity",
  preprocVersion: 1,
};

export const SolverConfigSchema = z.object({
  backend: z.enum(["auto", "wasm-simd", "wasm-scalar", "ts"]),
  lambdaMode: z.enum(["relative", "absolute"]),
  alpha: z.number().min(0).max(1),
  lambdaAbs: z.number().min(0),
  maxSweeps: z.number().int().min(1).max(500),
  tol: z.number().min(1e-8).max(1e-1),
  timeBudgetMs: z.number().min(0.5).max(100),
  silenceGateFactor: z.number().min(0).max(20),
});

export type SolverConfig = z.infer<typeof SolverConfigSchema>;

export const DEFAULT_SOLVER_CONFIG: SolverConfig = {
  backend: "auto",
  lambdaMode: "relative",
  alpha: 0.02,
  lambdaAbs: 0,
  maxSweeps: 30,
  tol: 1e-3,
  timeBudgetMs: 8,
  silenceGateFactor: 3,
};

export const DecoderConfigSchema = z.object({
  relMin: z.number(),
  absMinFactor: z.number(),
  stringMargin: z.number(),
  residualMax: z.number(),
  ambiguityDelta: z.number(),
  maxPositions: z.number().int().min(1).max(6),
  relRef: z.number(),
  marginRef: z.number(),
  inspectionRel: z.number(),
});

export type DecoderConfig = z.infer<typeof DecoderConfigSchema>;

export const DEFAULT_DECODER_CONFIG: DecoderConfig = {
  relMin: 0.05,
  absMinFactor: 2,
  stringMargin: 0.15,
  residualMax: 0.6,
  ambiguityDelta: 0.02,
  maxPositions: 6,
  relRef: 0.3,
  marginRef: 0.5,
  inspectionRel: 0.02,
};

export const TrackerConfigSchema = z
  .object({
    onFrames: z.number().int(),
    offFrames: z.number().int(),
    enterScore: z.number(),
    exitScore: z.number(),
    strumWindowMs: z.number(),
    reattackRatio: z.number(),
    onsetBackdateMs: z.number(),
    gapGraceFrames: z.number().int(),
  })
  .refine((cfg) => cfg.exitScore < cfg.enterScore, {
    message: "exitScore must be < enterScore",
  });

export type TrackerConfig = z.infer<typeof TrackerConfigSchema>;

export const DEFAULT_TRACKER_CONFIG: TrackerConfig = {
  onFrames: 2,
  offFrames: 3,
  enterScore: 0.5,
  exitScore: 0.3,
  strumWindowMs: 120,
  reattackRatio: 1.5,
  onsetBackdateMs: 120,
  gapGraceFrames: 2,
};

export const CalibrationConfigSchema = z.object({
  pluckPreMs: z.number(),
  pluckPostMs: z.number(),
  maxPeak: z.number(),
  minSnrDb: z.number(),
  minSustainMs: z.number(),
  secondOnsetWindowMs: z.number(),
  secondOnsetFluxRatio: z.number(),
  centsTolerance: z.number(),
  minYinConfidence: z.number(),
  minHarmonicPurity: z.number(),
  attackFrames: z.number().int(),
  sustainStartMs: z.number(),
  sustainEndMs: z.number(),
  maxSustainFrames: z.number().int(),
  aggregate: z.enum(["median", "trimmed-mean"]),
  storeAudio: z.boolean(),
});

export type CalibrationConfig = z.infer<typeof CalibrationConfigSchema>;

export const DEFAULT_CALIBRATION_CONFIG: CalibrationConfig = {
  pluckPreMs: 50,
  pluckPostMs: 1200,
  maxPeak: 0.98,
  minSnrDb: 20,
  minSustainMs: 300,
  secondOnsetWindowMs: 600,
  secondOnsetFluxRatio: 0.5,
  centsTolerance: 35,
  minYinConfidence: 0.8,
  minHarmonicPurity: 0.5,
  attackFrames: 4,
  sustainStartMs: 250,
  sustainEndMs: 900,
  maxSustainFrames: 24,
  aggregate: "median",
  storeAudio: true,
};

export type DetectorConfig = {
  feature: FeatureConfig;
  solver: SolverConfig;
  decoder: DecoderConfig;
  tracker: TrackerConfig;
};

export const DEFAULT_DETECTOR_CONFIG: DetectorConfig = {
  feature: DEFAULT_FEATURE_CONFIG,
  solver: DEFAULT_SOLVER_CONFIG,
  decoder: DEFAULT_DECODER_CONFIG,
  tracker: DEFAULT_TRACKER_CONFIG,
};

export type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K];
};

export function parseFeatureConfig(input: unknown): FeatureConfig {
  return FeatureConfigSchema.parse(input);
}

export function parseSolverConfig(input: unknown): SolverConfig {
  return SolverConfigSchema.parse(input);
}

export function parseDecoderConfig(input: unknown): DecoderConfig {
  return DecoderConfigSchema.parse(input);
}

export function parseTrackerConfig(input: unknown): TrackerConfig {
  return TrackerConfigSchema.parse(input);
}

export function parseCalibrationConfig(input: unknown): CalibrationConfig {
  return CalibrationConfigSchema.parse(input);
}

export function mergeDetectorConfig(
  base: DetectorConfig,
  partial: DeepPartial<DetectorConfig>,
): DetectorConfig {
  return {
    feature: parseFeatureConfig({ ...base.feature, ...partial.feature }),
    solver: parseSolverConfig({ ...base.solver, ...partial.solver }),
    decoder: parseDecoderConfig({ ...base.decoder, ...partial.decoder }),
    tracker: parseTrackerConfig({ ...base.tracker, ...partial.tracker }),
  };
}
