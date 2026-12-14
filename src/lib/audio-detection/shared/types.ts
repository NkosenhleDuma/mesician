/** 1 is the highest-pitched string. */
export type StringNumber = 1 | 2 | 3 | 4 | 5 | 6;

export type Position = { string: StringNumber; fret: number; pitchMidi: number };

export type PositionState = "candidate" | "confirmed" | "ambiguous" | "rejected";

export type PositionEvidence = Position & {
  /** Summed variant coefficients, in feature units. */
  activation: number;
  /** `activation / ||b||`. */
  relActivation: number;
  /** Heuristic in [0, 1]. This is not a probability. */
  matchScore: number;
  /** Relative margin versus the best competitor. */
  margin: number;
  state: PositionState;
  /** For example `"below-leakage"`, `"same-pitch-ambiguous"`, `"residual-high"`. */
  reason?: string;
};

export type ScoreKind = "heuristic" | "calibrated";

export type PositionStatus = "verified" | "unverified" | "unsupported";

export type DetectorSource = "basicpitch" | "nnls";

export interface DetectorNote {
  /** Stable for the lifetime of the note. */
  id: string;
  pitchMidi: number;
  /** AudioContext time in milliseconds, derived from sample indices. */
  startMs: number;
  endMs?: number;
  source: DetectorSource;
  /** Present only when `positionStatus` is `"verified"`. */
  position?: Position;
  alternatives?: PositionEvidence[];
  positionStatus: PositionStatus;
  amplitude?: number;
  matchScore?: number;
  scoreKind?: ScoreKind;
  /**
   * Sustain-column share at emission, `h_sustain / (h_attack + h_sustain)`.
   * Display only. The tracker gates on `matchScore`.
   */
  sustainShare?: number;
  /** Omitted until cents are estimated independently of the dictionary. */
  centsDeviation?: number;
  /** `performance.now()` at emission. */
  emittedAtMs: number;
  endReason?: "release" | "reattack" | "gap" | "stop" | "reassign";
  /** True while a held fret is no longer the measured selection. */
  provisional?: boolean;
}

export type ChordEvent = {
  id: string;
  noteIds: string[];
  startMs: number;
  spreadMs: number;
  emittedAtMs: number;
};

export type FrameTimings = { featureMs: number; solverMs: number; decodeMs: number };

export type SolverStatus = "ok" | "silent" | "budget" | "maxIter" | "invalid";

export type SolverBackendName = "wasm-simd" | "wasm-scalar" | "ts";

export interface AnalysisFrame {
  frameIndex: number;
  /** Analysis-rate (22050 Hz) sample index, inclusive. */
  startSample: number;
  /** Analysis-rate sample index, exclusive. */
  endSample: number;
  /** Source-rate sample index matching `endSample`. */
  sourceEndSample: number;
  /** AudioContext time in milliseconds of the analysis window end. */
  timeMs: number;
  /** Length `F`. Captured on demand. */
  observed?: Float32Array;
  /** Length `F`. Captured on demand. */
  reconstructed?: Float32Array;
  /** Length `K`, in dictionary column order. */
  activations: Float32Array;
  positions: PositionEvidence[];
  relativeResidual: number;
  objective: number;
  iterations: number;
  converged: boolean;
  solverStatus: SolverStatus;
  timings: FrameTimings;
  gapBefore: boolean;
}

export type InstrumentType = "acoustic" | "electric";

export type ProfileStatus = "draft" | "ready" | "incompatible";

export type ProfileString = { string: StringNumber; openMidi: number; maxFret: number };

export interface GuitarProfile {
  /** UUID v4. */
  id: string;
  name: string;
  schemaVersion: 1;
  instrumentType: InstrumentType;
  /** Always 6 entries, ordered string 6 → 1. */
  strings: ProfileString[];
  /** Default 440. */
  referenceA4Hz: number;
  input: {
    deviceId?: string;
    deviceLabel?: string;
    channel: 0 | 1 | "mix";
    description?: string;
  };
  setup: { pickup?: string; tone?: string; micPlacement?: string; notes?: string };
  /** Software gain applied in the worker. Default 1. */
  inputGain: number;
  /** Measured at the input check, ordered string 6 → 1. */
  openStringCents?: number[];
  featureFingerprint: string;
  dictionaryId?: string;
  status: ProfileStatus;
  /** ISO timestamp. */
  createdAt: string;
  /** ISO timestamp. */
  updatedAt: string;
}

export type TemplateVariant = "attack" | "sustain";

export type ColumnInfo = { string: StringNumber; fret: number; variant: TemplateVariant };

export type Intensity = "soft" | "normal" | "hard";
