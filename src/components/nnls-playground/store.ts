"use client";

import { useReducer, useRef, useState, type MutableRefObject } from "react";
import type { BasicPitchAdapter } from "@/lib/audio-detection/detector/basic-pitch-adapter";
import { isNoteEvent, type DetectorEvent, type DetectorStatusInfo, type FrameSummary } from "@/lib/audio-detection/detector/detector";
import type { NnlsDetector } from "@/lib/audio-detection/detector/nnls-detector";
import type { CellKey } from "@/lib/audio-detection/profiles/schema";
import {
  DEFAULT_DETECTOR_CONFIG,
  type DetectorConfig,
  type SolverConfig,
} from "@/lib/audio-detection/shared/config";
import { LEGACY_PRESET_ID } from "@/lib/audio-detection/shared/detector-settings";
import type { SolverBackendName } from "@/lib/audio-detection/shared/types";

export const LIVE_RING_CAPACITY = 600;
export const EVENT_LOG_CAPACITY = 2000;

export class FrameRing {
  capacity: number;
  P: number;
  version = 0;
  private summaries: Array<FrameSummary | undefined>;
  private activations: Float32Array;
  private frameIndices: Int32Array;
  private write = 0;
  private filled = 0;

  constructor(capacity: number, P: number) {
    if (!Number.isInteger(capacity) || capacity < 1) throw new Error("capacity must be a positive integer");
    this.capacity = capacity;
    this.P = Math.max(0, P);
    this.summaries = new Array(capacity);
    this.activations = new Float32Array(capacity * this.P);
    this.frameIndices = new Int32Array(capacity);
    this.frameIndices.fill(-1);
  }

  /** Replace P and drop every frame. The ring object keeps its identity. */
  resize(P: number): void {
    this.P = Math.max(0, P);
    this.activations = new Float32Array(this.capacity * this.P);
    this.summaries = new Array(this.capacity);
    this.frameIndices = new Int32Array(this.capacity);
    this.frameIndices.fill(-1);
    this.write = 0;
    this.filled = 0;
    this.version += 1;
  }

  push(summary: FrameSummary, positionActivations?: Float32Array): void {
    const slot = this.write;
    this.summaries[slot] = summary;
    this.frameIndices[slot] = summary.frameIndex;
    const start = slot * this.P;
    if (this.P > 0) {
      this.activations.fill(0, start, start + this.P);
      if (positionActivations) {
        const n = Math.min(this.P, positionActivations.length);
        this.activations.set(positionActivations.subarray(0, n), start);
      }
    }
    this.write = (this.write + 1) % this.capacity;
    if (this.filled < this.capacity) this.filled += 1;
    this.version += 1;
  }

  get(frameIndex: number): FrameSummary | undefined {
    const slot = this.slotFor(frameIndex);
    return slot === undefined ? undefined : this.summaries[slot];
  }

  latest(): FrameSummary | undefined {
    if (this.filled === 0) return undefined;
    const slot = (this.write + this.capacity - 1) % this.capacity;
    return this.summaries[slot];
  }

  /** View into the internal buffer. Valid until that slot is overwritten. */
  activationsAt(frameIndex: number): Float32Array | undefined {
    const slot = this.slotFor(frameIndex);
    if (slot === undefined || this.P === 0) return slot === undefined ? undefined : this.activations.subarray(0, 0);
    const start = slot * this.P;
    return this.activations.subarray(start, start + this.P);
  }

  /** Occupied activation rows, oldest first. A copy, for scale estimates. */
  activationSnapshot(): Float32Array {
    const out = new Float32Array(this.filled * this.P);
    if (this.filled === 0 || this.P === 0) return out;
    const oldest = this.filled < this.capacity ? 0 : this.write;
    for (let n = 0; n < this.filled; n++) {
      const slot = (oldest + n) % this.capacity;
      out.set(this.activations.subarray(slot * this.P, (slot + 1) * this.P), n * this.P);
    }
    return out;
  }

  /** Summaries still in the ring, oldest first. */
  frames(): FrameSummary[] {
    const out: FrameSummary[] = [];
    if (this.filled === 0) return out;
    const oldest = this.filled < this.capacity ? 0 : this.write;
    for (let n = 0; n < this.filled; n++) {
      const summary = this.summaries[(oldest + n) % this.capacity];
      if (summary) out.push(summary);
    }
    return out;
  }

  range(): { first: number; last: number } {
    if (this.filled === 0) return { first: 0, last: -1 };
    const oldest = this.filled < this.capacity ? 0 : this.write;
    const newest = (oldest + this.filled - 1) % this.capacity;
    return { first: this.frameIndices[oldest], last: this.frameIndices[newest] };
  }

  private slotFor(frameIndex: number): number | undefined {
    if (this.filled === 0) return undefined;
    const oldest = this.filled < this.capacity ? 0 : this.write;
    for (let n = 0; n < this.filled; n++) {
      const slot = (oldest + n) % this.capacity;
      if (this.frameIndices[slot] === frameIndex) return slot;
    }
    return undefined;
  }
}

export class EventLog {
  version = 0;
  private readonly items: DetectorEvent[] = [];

  constructor(private readonly capacity = EVENT_LOG_CAPACITY) {}

  push(event: DetectorEvent): void {
    this.items.push(event);
    if (this.items.length > this.capacity) {
      this.items.splice(0, this.items.length - this.capacity);
    }
    this.version += 1;
  }

  list(): readonly DetectorEvent[] {
    return this.items;
  }

  clear(): void {
    this.items.length = 0;
    this.version += 1;
  }
}

export type PitchMark = { id: string; midi: number; startMs: number; endMs?: number };

/** Live Basic Pitch notes for the comparison lane. */
export class PitchLog {
  version = 0;
  private readonly items: PitchMark[] = [];

  pushOn(id: string, midi: number, startMs: number): void {
    this.items.push({ id, midi, startMs });
    this.version += 1;
  }

  pushOff(id: string, endMs: number): void {
    for (let i = this.items.length - 1; i >= 0; i--) {
      const item = this.items[i];
      if (item.id === id && item.endMs === undefined) {
        item.endMs = endMs;
        this.version += 1;
        return;
      }
    }
  }

  list(): readonly PitchMark[] {
    return this.items;
  }

  clear(): void {
    this.items.length = 0;
    this.version += 1;
  }
}

export type ActiveNote = {
  id: string;
  key: CellKey;
  midi: number;
  startMs: number;
  endMs?: number;
};

/** Verified notes whose interval covers `timeMs`. Events are in emission order. */
export function activeNotesAt(events: readonly DetectorEvent[], timeMs: number): ActiveNote[] {
  const open = new Map<string, ActiveNote>();
  for (const event of events) {
    if (!isNoteEvent(event)) continue;
    if (event.type === "note_off") {
      const end = event.note.endMs ?? event.note.startMs;
      if (end <= timeMs) open.delete(event.note.id);
      continue;
    }
    if (event.note.startMs > timeMs) continue;
    const position = event.note.position;
    if (event.note.positionStatus !== "verified" || !position) {
      open.delete(event.note.id);
      continue;
    }
    open.set(event.note.id, {
      id: event.note.id,
      key: `${position.string}:${position.fret}`,
      midi: event.note.pitchMidi,
      startMs: event.note.startMs,
      endMs: event.note.endMs,
    });
  }
  return [...open.values()];
}

export function frameIndexAtTime(summaries: readonly FrameSummary[], timeMs: number): number {
  if (summaries.length === 0) return 0;
  let lo = 0;
  let hi = summaries.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (summaries[mid].timeMs < timeMs) lo = mid + 1;
    else hi = mid;
  }
  return summaries[lo].frameIndex;
}

export type TraceView = {
  id?: string;
  name: string;
  source: "live" | "offline" | "validation";
  summaries: FrameSummary[];
  /** Length `frames * P`. */
  positionActivations: Float32Array;
  /** Length `frames * K`. */
  activations: Float32Array;
  events: DetectorEvent[];
  liveEvents: DetectorEvent[];
  pcm: Int16Array;
  sourceSampleRate: number;
  frames: number;
  K: number;
  P: number;
  durationMs: number;
  config: DetectorConfig;
  backend: SolverBackendName;
  profileId?: string;
  dictionaryId?: string;
  guitarProfileId?: string;
  detectorProfileId?: string;
  detectorRevision?: number;
  traceKey: string;
  createdAt?: string;
  /** M4 annotation slot. */
  annotations?: unknown;
};

export type RunState = "idle" | "starting" | "live" | "recording" | "analyzing" | "replay" | "offline" | "error";

export type PlaygroundTab =
  | "heatmap"
  | "detections"
  | "spectrum"
  | "timeline"
  | "settings"
  | "telemetry"
  | "groundTruth";

export type PlaygroundState = {
  profileId?: string;
  status?: DetectorStatusInfo;
  runState: RunState;
  mode: "live" | "trace";
  traceId?: string;
  selectedFrame?: number;
  selectedCell?: CellKey;
  heatmap: { scale: "absolute" | "relative" | "score"; layer: "raw" | "filtered"; source: "raw" | "refit" | "tracked" };
  /** When false, setting edits stay in the draft until Apply. */
  autoApply: boolean;
  backend: SolverConfig["backend"];
  compareBasicPitch: boolean;
  captureSpectra: boolean;
  config: DetectorConfig;
  savedConfig: DetectorConfig;
  detectorProfileId: string;
  detectorDirty: boolean;
  configEpoch: number;
  configRevision: number;
  appliedRevision: number;
  error?: string;
  progress?: { done: number; total: number };
  tab: PlaygroundTab;
  compareOpen: boolean;
  profilesOpen: boolean;
  tracesOpen: boolean;
  diagnosticsOpen: boolean;
  /** Inclusive frame range selected on the waveform. */
  selection?: { from: number; to: number };
};

export type PlaygroundAction =
  | { type: "patch"; patch: Partial<PlaygroundState> }
  | { type: "setProfile"; profileId?: string }
  | { type: "setStatus"; status?: DetectorStatusInfo }
  | { type: "setRunState"; runState: RunState }
  | { type: "setMode"; mode: "live" | "trace" }
  | { type: "setTraceId"; traceId?: string }
  | { type: "setSelectedFrame"; selectedFrame?: number }
  | { type: "setSelectedCell"; selectedCell?: CellKey }
  | { type: "setHeatmap"; heatmap: Partial<PlaygroundState["heatmap"]> }
  | { type: "setBackend"; backend: SolverConfig["backend"] }
  | { type: "setCompareBasicPitch"; compareBasicPitch: boolean }
  | { type: "setCaptureSpectra"; captureSpectra: boolean }
  | { type: "setConfig"; config: DetectorConfig; dirty?: boolean }
  | { type: "setDetectorProfile"; id: string; config: DetectorConfig }
  | { type: "setError"; error?: string }
  | { type: "setProgress"; progress?: { done: number; total: number } }
  | { type: "setTab"; tab: PlaygroundTab }
  | { type: "setSelection"; selection?: { from: number; to: number } };

function cloneConfig(config: DetectorConfig): DetectorConfig {
  return {
    feature: { ...config.feature },
    solver: { ...config.solver },
    decoder: { ...config.decoder },
    tracker: { ...config.tracker },
  };
}

export function initialPlaygroundState(): PlaygroundState {
  const config = cloneConfig(DEFAULT_DETECTOR_CONFIG);
  return {
    runState: "idle",
    mode: "live",
    heatmap: { scale: "absolute", layer: "raw", source: "raw" },
    autoApply: true,
    backend: DEFAULT_DETECTOR_CONFIG.solver.backend,
    compareBasicPitch: false,
    captureSpectra: true,
    config,
    savedConfig: cloneConfig(config),
    detectorProfileId: LEGACY_PRESET_ID,
    detectorDirty: false,
    configEpoch: 0,
    configRevision: 0,
    appliedRevision: 0,
    tab: "heatmap",
    compareOpen: false,
    profilesOpen: false,
    tracesOpen: false,
    diagnosticsOpen: false,
  };
}

export function playgroundReducer(state: PlaygroundState, action: PlaygroundAction): PlaygroundState {
  switch (action.type) {
    case "patch":
      return { ...state, ...action.patch };
    case "setProfile":
      return { ...state, profileId: action.profileId };
    case "setStatus":
      return { ...state, status: action.status };
    case "setRunState":
      return { ...state, runState: action.runState, error: action.runState === "error" ? state.error : undefined };
    case "setMode":
      return { ...state, mode: action.mode };
    case "setTraceId":
      return { ...state, traceId: action.traceId };
    case "setSelectedFrame":
      return { ...state, selectedFrame: action.selectedFrame };
    case "setSelectedCell":
      return { ...state, selectedCell: action.selectedCell };
    case "setHeatmap":
      return { ...state, heatmap: { ...state.heatmap, ...action.heatmap } };
    case "setBackend":
      return {
        ...state,
        backend: action.backend,
        config: { ...state.config, solver: { ...state.config.solver, backend: action.backend } },
        detectorDirty: action.backend !== state.savedConfig.solver.backend || state.detectorDirty,
      };
    case "setCompareBasicPitch":
      return { ...state, compareBasicPitch: action.compareBasicPitch };
    case "setCaptureSpectra":
      return { ...state, captureSpectra: action.captureSpectra };
    case "setConfig":
      return {
        ...state,
        config: action.config,
        backend: action.config.solver.backend,
        detectorDirty: action.dirty ?? state.detectorDirty,
      };
    case "setDetectorProfile":
      return {
        ...state,
        detectorProfileId: action.id,
        config: action.config,
        savedConfig: cloneConfig(action.config),
        backend: action.config.solver.backend,
        detectorDirty: false,
        configEpoch: state.configEpoch + 1,
      };
    case "setError":
      return { ...state, error: action.error, runState: action.error ? "error" : state.runState };
    case "setProgress":
      return { ...state, progress: action.progress };
    case "setTab":
      return { ...state, tab: action.tab };
    case "setSelection":
      return { ...state, selection: action.selection };
    default:
      return state;
  }
}

export function usePlaygroundStore(): {
  state: PlaygroundState;
  dispatch: (action: PlaygroundAction) => void;
  ring: FrameRing;
  events: EventLog;
  pitches: PitchLog;
  trace: TraceView | null;
  traceRef: MutableRefObject<TraceView | null>;
  setTrace: (trace: TraceView | null) => void;
  detector: NnlsDetector | null;
  detectorRef: MutableRefObject<NnlsDetector | null>;
  setDetector: (detector: NnlsDetector | null) => void;
  basicPitch: BasicPitchAdapter | null;
  basicPitchRef: MutableRefObject<BasicPitchAdapter | null>;
  setBasicPitch: (adapter: BasicPitchAdapter | null) => void;
} {
  const [state, dispatch] = useReducer(playgroundReducer, undefined, initialPlaygroundState);
  const ringRef = useRef<FrameRing | null>(null);
  if (!ringRef.current) ringRef.current = new FrameRing(LIVE_RING_CAPACITY, 1);
  const eventsRef = useRef<EventLog | null>(null);
  if (!eventsRef.current) eventsRef.current = new EventLog();
  const pitchesRef = useRef<PitchLog | null>(null);
  if (!pitchesRef.current) pitchesRef.current = new PitchLog();
  const traceRef = useRef<TraceView | null>(null);
  const [trace, setTraceState] = useState<TraceView | null>(null);
  const detectorRef = useRef<NnlsDetector | null>(null);
  const [detector, setDetectorState] = useState<NnlsDetector | null>(null);
  const basicPitchRef = useRef<BasicPitchAdapter | null>(null);
  const [basicPitch, setBasicPitchState] = useState<BasicPitchAdapter | null>(null);

  const setTrace = (next: TraceView | null) => {
    traceRef.current = next;
    setTraceState(next);
  };
  const setDetector = (next: NnlsDetector | null) => {
    detectorRef.current = next;
    setDetectorState(next);
  };
  const setBasicPitch = (next: BasicPitchAdapter | null) => {
    basicPitchRef.current = next;
    setBasicPitchState(next);
  };

  return {
    state,
    dispatch,
    ring: ringRef.current,
    events: eventsRef.current,
    pitches: pitchesRef.current,
    trace,
    traceRef,
    setTrace,
    detector,
    detectorRef,
    setDetector,
    basicPitch,
    basicPitchRef,
    setBasicPitch,
  };
}
