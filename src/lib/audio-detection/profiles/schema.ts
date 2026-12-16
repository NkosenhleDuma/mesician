import { z } from "zod";
import type { DetectorEvent, FrameSummary } from "@/lib/audio-detection/detector/detector";
import type { SplitScore } from "@/lib/audio-detection/debug/chord-metrics";
import { FeatureConfigSchema, type DetectorConfig } from "@/lib/audio-detection/shared/config";
import type { ColumnInfo, GuitarProfile, Intensity, StringNumber } from "@/lib/audio-detection/shared/types";

/** `positionKey(string, fret)`, for example `"6:3"`. */
export type CellKey = string;

export interface ProfileRecord extends GuitarProfile {
  /** Length F. Raw (unweighted) feature units, median of silence frames. */
  noiseFloor?: Float32Array;
  /** Analysis-rate RMS of the silence capture. */
  noiseRms?: number;
  /** Fingerprint the noise floor was measured with. */
  noiseFeatureFingerprint?: string;
  skippedCells: CellKey[];
  /** Default `DEFAULT_CALIBRATION_CONFIG.storeAudio`. */
  storeAudio: boolean;
}

export interface PluckQuality {
  peak: number;
  clippedSource: boolean;
  sustainRms: number;
  snrDb: number;
  sustainMs: number;
  yinHz: number | null;
  centsErr: number | null;
  yinConf: number;
  harmonicPurity: number;
  secondOnset: boolean;
}

export type PluckVerdict = "accept" | "flag" | "reject";

export interface PluckRecord {
  id: string;
  profileId: string;
  string: StringNumber;
  fret: number;
  intensity: Intensity;
  /** True for auto-accepted and user-accepted flagged plucks. */
  accepted: boolean;
  flagged: boolean;
  flagReasons: string[];
  quality: PluckQuality;
  F: number;
  featureFingerprint: string;
  /** `attackCount * F` raw features. No noise subtraction and no weighting. */
  attackFrames: Float32Array;
  attackCount: number;
  sustainFrames: Float32Array;
  sustainCount: number;
  /** Length F. Mean of the sustain frames. Absent on profiles captured before this gauge. */
  sustainSpectrum?: Float32Array;
  /** RMS per hop from the onset through the end of usable sustain. Not a waveform. */
  sustainEnvelope?: Float32Array;
  audioId?: string;
  needsRecapture?: boolean;
  createdAt: string;
}

export interface AudioRecord {
  id: string;
  profileId: string;
  /** `"noise"` for the stored silence capture. */
  pluckId: string;
  /** Post-resample, post-highpass analysis signal. */
  sampleRate: 22050;
  /** Includes pre-roll. */
  pcm: Int16Array;
  /** Index of the onset within `pcm`. */
  onsetIndex: number;
  /** End of usable sustain within `pcm`. */
  sustainEndIndex: number;
}

export interface CompiledDictionary {
  id: string;
  profileId: string;
  featureFingerprint: string;
  builderVersion: 1;
  createdAt: string;
  F: number;
  K: number;
  binLo: number;
  binHi: number;
  /** `F * K` column-major. Each column is unit L2 in weighted space. */
  columns: Float32Array;
  /** Length K. Norm before the final normalisation. */
  columnNorms: Float32Array;
  /** Column index → position and variant. */
  columnMap: ColumnInfo[];
  /** Positions present, ordered string 6 → 1, fret ascending. */
  positionKeys: CellKey[];
  /** Length `2P`: `[attackCol, sustainCol]` per position. `-1` if that variant is missing. */
  positionColumns: Int32Array;
  /** Length F. Null means identity. */
  weights: Float32Array | null;
  /** Length F, raw units, copied from the profile at build time. */
  noiseFloor: Float32Array | null;
  noiseRms: number;
  /** L2 norm of the weighted noise feature vector. The solver silence gate uses this. */
  noiseNorm: number;
  /**
   * Length P. 99th percentile of position activation on noise frames.
   * The decoder multiplies by `decoder.absMinFactor` at runtime.
   */
  leakageThresholds: Float32Array;
  /** `[colA, colB, cosine]` for cosine > 0.98 between different positions. */
  correlatedPairs: Array<[number, number, number]>;
  missingPositions: CellKey[];
  flaggedPositions: CellKey[];
  sourcePluckIds: string[];
}

export interface SessionRecord {
  id: string;
  profileId: string;
  createdAt: string;
  skipped: boolean;
  persisted: boolean;
  noiseFloor?: Float32Array;
  noiseRms?: number;
  gainRatio?: number;
  /** String 6 → 1. */
  openStringCents?: number[];
  /** String 6 → 1. */
  similarity?: number[];
  warnings: string[];
}

export interface DetectorProfileRecord {
  id: string;
  name: string;
  schemaVersion: 1;
  revision: number;
  settings: DetectorConfig;
  createdAt: string;
  updatedAt: string;
  basedOnPreset?: string;
  /** Set when this row was saved from a chord-calibration run. Absent on hand-edited presets. */
  optimisation?: OptimisationProvenance;
}

export interface TraceRecord {
  id: string;
  name: string;
  createdAt: string;
  source: "live" | "offline" | "validation";
  profileId?: string;
  /** Guitar profile that produced the dictionary. Same value as `profileId` when both are set. */
  guitarProfileId?: string;
  detectorProfileId?: string;
  detectorRevision?: number;
  dictionaryId?: string;
  sourceSampleRate: number;
  /** Mono at the source rate. Optional. Bounded to 5 minutes by the writer. */
  pcm?: Int16Array;
  durationMs: number;
  config: DetectorConfig;
  backend: "wasm-simd" | "wasm-scalar" | "ts";
  frames: number;
  K: number;
  /** Length `frames * K`. */
  activations?: Float32Array;
  summaries?: FrameSummary[];
  events: DetectorEvent[];
  /** Events as emitted live, kept for comparison with the offline re-analysis. */
  liveEvents?: DetectorEvent[];
  /** M4 annotation. */
  annotations?: unknown;
  labelsSource?: "manual" | "auto-validation";
}

const finiteNumber = z.number().finite();

export const ProfileFileSchema = z.object({
  format: z.literal("mesician-profile"),
  schemaVersion: z.literal(1),
  appVersion: z.string(),
  exportedAt: z.string(),
  featureFingerprint: z.string(),
  featureConfig: FeatureConfigSchema,
  profile: z.object({
    id: z.string().min(1),
    name: z.string(),
    schemaVersion: z.literal(1),
    instrumentType: z.enum(["acoustic", "electric"]),
    strings: z.array(
      z.object({
        string: z.number(),
        openMidi: z.number(),
        maxFret: z.number(),
      }),
    ),
    referenceA4Hz: finiteNumber,
    input: z.object({
      deviceId: z.string().optional(),
      deviceLabel: z.string().optional(),
      channel: z.union([z.literal(0), z.literal(1), z.literal("mix")]),
      description: z.string().optional(),
    }),
    setup: z.object({
      pickup: z.string().optional(),
      tone: z.string().optional(),
      micPlacement: z.string().optional(),
      notes: z.string().optional(),
    }),
    inputGain: finiteNumber,
    openStringCents: z.array(finiteNumber).length(6).optional(),
    featureFingerprint: z.string(),
    dictionaryId: z.string().optional(),
    status: z.enum(["draft", "ready", "incompatible"]),
    createdAt: z.string(),
    updatedAt: z.string(),
    noiseFloor_b64: z.string().nullable(),
    noiseRms: finiteNumber.optional(),
    noiseFeatureFingerprint: z.string().optional(),
    skippedCells: z.array(z.string()),
    storeAudio: z.boolean(),
  }),
  dictionary: z
    .object({
      id: z.string().min(1),
      profileId: z.string().min(1),
      featureFingerprint: z.string(),
      builderVersion: z.literal(1),
      createdAt: z.string(),
      F: z.number().int().positive(),
      K: z.number().int().nonnegative(),
      binLo: z.number().int(),
      binHi: z.number().int(),
      columns_b64: z.string(),
      columnNorms_b64: z.string(),
      columnMap: z.array(
        z.object({
          string: z.number(),
          fret: z.number(),
          variant: z.enum(["attack", "sustain"]),
        }),
      ),
      positionKeys: z.array(z.string()),
      positionColumns_b64: z.string(),
      weights_b64: z.string().nullable(),
      noiseFloor_b64: z.string().nullable(),
      noiseRms: finiteNumber,
      noiseNorm: finiteNumber,
      leakageThresholds_b64: z.string(),
      correlatedPairs: z.array(z.tuple([finiteNumber, finiteNumber, finiteNumber])),
      missingPositions: z.array(z.string()),
      flaggedPositions: z.array(z.string()),
      sourcePluckIds: z.array(z.string()),
    })
    .nullable(),
  plucks: z
    .array(
      z.object({
        id: z.string().min(1),
        profileId: z.string(),
        string: z.number(),
        fret: z.number(),
        intensity: z.enum(["soft", "normal", "hard"]),
        accepted: z.boolean(),
        flagged: z.boolean(),
        flagReasons: z.array(z.string()),
        quality: z.object({
          peak: finiteNumber,
          clippedSource: z.boolean(),
          sustainRms: finiteNumber,
          snrDb: finiteNumber,
          sustainMs: finiteNumber,
          yinHz: finiteNumber.nullable(),
          centsErr: finiteNumber.nullable(),
          yinConf: finiteNumber,
          harmonicPurity: finiteNumber,
          secondOnset: z.boolean(),
        }),
        F: z.number().int().positive(),
        featureFingerprint: z.string(),
        attackFrames_b64: z.string(),
        attackCount: z.number().int().nonnegative(),
        sustainFrames_b64: z.string(),
        sustainCount: z.number().int().nonnegative(),
        sustainSpectrum_b64: z.string().optional(),
        sustainEnvelope_b64: z.string().optional(),
        audioId: z.string().optional(),
        needsRecapture: z.boolean().optional(),
        createdAt: z.string(),
      }),
    )
    .optional(),
  audio: z
    .array(
      z.object({
        id: z.string().min(1),
        profileId: z.string(),
        pluckId: z.string(),
        sampleRate: z.literal(22050),
        pcm_b64: z.string(),
        onsetIndex: z.number().int().nonnegative(),
        sustainEndIndex: z.number().int().nonnegative(),
      }),
    )
    .optional(),
});

export type ProfileFileJson = z.infer<typeof ProfileFileSchema>;

export type ChordSplit = "development" | "repeat_validation" | "unseen_validation" | "regression";

export type ChordExerciseRole = "optimisation" | "unseen" | "regression";

export type ChordQuality = "confirmed" | "suspect" | "rejected";

export type ChordCapture = "microphone";

export interface ChordFret {
  string: StringNumber;
  fret: number;
}

export interface ChordRelativeEvent extends ChordFret {
  startOffsetMs: number;
  durationMs: number;
}

export interface ChordExercise {
  id: string;
  name: string;
  role: ChordExerciseRole;
  category: string;
  direction: "down" | "up" | "pluck";
  intensity: "soft" | "normal";
  positions: ChordFret[];
  silentStrings: StringNumber[];
  kind: "chord" | "events";
  attacksExpected: number;
  relativeEvents?: ChordRelativeEvent[];
}

export interface ChordOmittedShape {
  id: string;
  name: string;
  reason: string;
  replacement: ChordExercise;
}

export interface ChordDatasetRecord {
  id: string;
  revision: number;
  guitarProfileId: string;
  dictionaryId: string;
  dictionaryFingerprint: string;
  exercises: ChordExercise[];
  omitted: ChordOmittedShape[];
  takeIds: string[];
  schemaVersion: 1;
  status: "recording" | "ready" | "optimising" | "complete";
  createdAt: string;
  updatedAt: string;
}

export interface ChordAudioRecord {
  id: string;
  datasetId: string;
  sampleRate: 22050;
  pcm: Int16Array;
}

export interface ChordTakeRecord {
  id: string;
  datasetId: string;
  exerciseId: string;
  role: ChordExerciseRole;
  pass: 1 | 2 | null;
  split: ChordSplit;
  pcmId: string;
  pcmHash: string;
  sampleRate: 22050;
  expectedPositions: ChordFret[];
  expectedSilentStrings: StringNumber[];
  kind: "chord" | "events";
  attacksExpected: number;
  relativeEvents?: ChordRelativeEvent[];
  onsetSample: number;
  stableStartSample: number;
  stableEndSample: number;
  quality: ChordQuality;
  qualityFlags: string[];
  capture: ChordCapture;
  createdAt: string;
}

export interface ChordRuntimeSample {
  label: "desktop" | "low-power";
  userAgent: string;
  p95Ms: number;
  acquisitionMs: number | null;
  at: string;
}

export interface ChordSplitPair {
  baseline: SplitScore;
  candidate: SplitScore;
}

export interface ChordGateReport {
  status: "passed" | "failed" | "insufficient";
  evidence: "real" | "unverified";
  reasons: string[];
  warnings: string[];
  pass2: ChordSplitPair;
  unseen: ChordSplitPair;
  combined: ChordSplitPair;
  regression: ChordSplitPair | null;
  objective: { baseline: number; candidate: number };
  runtimeSamples: ChordRuntimeSample[];
}

export interface OptimisationProvenance {
  parentDetectorId: string;
  parentDetectorRevision: number;
  guitarProfileId: string;
  dictionaryFingerprint: string;
  runId: string;
  datasetId: string;
  datasetRevision: number;
  baselineSnapshot: DetectorConfig;
  validationStatus: "passed" | "failed" | "insufficient";
  reportId: string;
  evidence: "real" | "unverified";
  stale?: boolean;
}

export interface ChordEvaluationSpec {
  version: number;
  stableDelayMs: number;
  eventWindowMs: number;
  weights: { positionF1: number; exactVoicing: number; wrongString: number; stability: number };
  stabilityPerSecond: number;
  gates: {
    positionF1Gain: number;
    exactVoicingGain: number;
    nonInferior: number;
    switchTolerance: number;
    p95Ms: number;
    acquisitionMs: number;
  };
}

export interface ChordRunRecord {
  id: string;
  datasetId: string;
  datasetRevision: number;
  guitarProfileId: string;
  dictionaryFingerprint: string;
  sourceDetectorId: string;
  sourceDetectorRevision: number;
  seed: number;
  registryVersion: number;
  budget: number;
  baselineSettings: DetectorConfig;
  evaluation: ChordEvaluationSpec;
  status: "running" | "paused" | "frozen" | "validated";
  finalistFrozen: boolean;
  finalistSettings?: DetectorConfig;
  finalistTrialId?: string;
  completedTrialIds: string[];
  validation?: ChordGateReport;
  createdAt: string;
  updatedAt: string;
}

export interface ChordTrialRecord {
  id: string;
  runId: string;
  index: number;
  phase: "baseline" | "coarse" | "refine";
  settings: DetectorConfig;
  settingsFingerprint: string;
  developmentScore: number;
  feasible: boolean;
  metrics: SplitScore;
}
