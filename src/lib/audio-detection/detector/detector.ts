import type { CellKey } from "@/lib/audio-detection/profiles/schema";
import type {
  ChordEvent,
  DetectorNote,
  FrameTimings,
  PositionState,
  ProfileStatus,
  SolverBackendName,
  SolverStatus,
} from "@/lib/audio-detection/shared/types";

export type DetectorEvent =
  | { type: "note_on"; note: DetectorNote }
  | { type: "note_update"; note: DetectorNote }
  | { type: "note_off"; note: DetectorNote }
  | { type: "chord"; chord: ChordEvent }
  | { type: "detector_discontinuity"; timeMs: number; reason: "config" | "profile" | "hop" };

export function isNoteEvent(event: DetectorEvent): event is Extract<DetectorEvent, { note: DetectorNote }> {
  return event.type === "note_on" || event.type === "note_update" || event.type === "note_off";
}

export type PitchHypothesis = {
  midi: number;
  pitchScore: number;
  positions: CellKey[];
  resolved: CellKey | null;
};

export type CompactPosition = {
  key: CellKey;
  activation: number;
  rel: number;
  score: number;
  margin: number;
  state: PositionState;
  reason?: string;
  /** `h_sustain / (h_attack + h_sustain)`. Omitted on older summaries. */
  sustainShare?: number;
  /** Set when this position was part of a decoder refit. */
  refitDelta?: number | null;
  /** Normalised cost(alternative) − cost(selected). Absent when unknown. */
  costMargin?: number | null;
  removalFitGain?: number | null;
};

/** Compact per-frame record. `AnalysisFrame` remains the detailed superset used later for traces. */
export interface FrameSummary {
  frameIndex: number;
  timeMs: number;
  gapBefore: boolean;
  rms: number;
  solverStatus: SolverStatus;
  iterations: number;
  converged: boolean;
  kkt: number;
  objective: number;
  relativeResidual: number;
  gated: boolean;
  gateReason?: "residual" | "solver" | "session";
  /** `rel >= inspectionRel`, every state, activation descending. */
  positions: CompactPosition[];
  pitches: PitchHypothesis[];
  /** Tracker time is included in `decodeMs`. */
  timings: FrameTimings;
  refitActivations?: Float32Array;
  searchIncomplete?: boolean;
  refitCount?: number;
  tracked?: Array<{
    string: number;
    fret: number | null;
    phase: "idle" | "pending" | "active" | "releasing";
    provisional: boolean;
    noteId?: string;
  }>;
  objectiveParts?: { residual: number; lambda: number; temporal: number };
  /** How onset evidence relaxed continuity. `global` is the broadband fallback. */
  onsetMu?: "none" | "position" | "global";
  /** Index is the string number. Index 0 is unused. */
  stringEvidence?: Array<"silent" | "unresolved" | "selected">;
}

export type DetectorStatusInfo = {
  state: "idle" | "loading" | "ready" | "running" | "error";
  profileId?: string;
  profileStatus?: ProfileStatus;
  strict: boolean;
  strictBlockers: string[];
  backend?: SolverBackendName;
  unrefreshed?: boolean;
};

export type DetectorEventMap = {
  note_on: DetectorNote;
  note_update: DetectorNote;
  note_off: DetectorNote;
  chord: ChordEvent;
  detector_discontinuity: { timeMs: number; reason: "config" | "profile" | "hop" };
  frame: FrameSummary;
  status: DetectorStatusInfo;
  error: { stage: string; message: string };
};

export type DetectorEventName = keyof DetectorEventMap;

export interface PitchDetectorEngine {
  readonly kind: "basicpitch" | "nnls";
  init(): Promise<void>;
  start(): void;
  stop(): void;
  dispose(): void;
  setConfig(partial: Record<string, unknown>): void;
  on<E extends DetectorEventName>(event: E, cb: (payload: DetectorEventMap[E]) => void): () => void;
}

export class DetectorError extends Error {
  readonly code: string;

  constructor(code: string, message = code) {
    super(message);
    this.name = "DetectorError";
    this.code = code;
  }
}
