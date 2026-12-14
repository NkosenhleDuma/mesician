import { readLastProfileId } from "@/lib/audio-detection/calibration/session-keys";

export const DETECTOR_ROUTING_KEY = "mesician_detector_routing_v1";

export type PracticeEngine = "basic-pitch" | "nnls";
export type NoteSelectionEngine = "yin" | "basic-pitch" | "nnls";

export type DetectorRouting = {
  practice: PracticeEngine;
  noteSelection: NoteSelectionEngine;
  /** Profile used when an activity is set to NNLS. Null uses the last calibrated profile. */
  nnlsProfileId: string | null;
};

export const DEFAULT_DETECTOR_ROUTING: DetectorRouting = {
  practice: "basic-pitch",
  noteSelection: "basic-pitch",
  nnlsProfileId: null,
};

const PRACTICE = new Set<PracticeEngine>(["basic-pitch", "nnls"]);
const NOTE_SELECTION = new Set<NoteSelectionEngine>(["yin", "basic-pitch", "nnls"]);

function browserStorage(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function normalizeDetectorRouting(value: unknown): DetectorRouting {
  const raw = value && typeof value === "object" ? (value as Partial<DetectorRouting>) : {};
  const practice = PRACTICE.has(raw.practice as PracticeEngine) ? (raw.practice as PracticeEngine) : DEFAULT_DETECTOR_ROUTING.practice;
  const noteSelection = NOTE_SELECTION.has(raw.noteSelection as NoteSelectionEngine)
    ? (raw.noteSelection as NoteSelectionEngine)
    : DEFAULT_DETECTOR_ROUTING.noteSelection;
  const nnlsProfileId = typeof raw.nnlsProfileId === "string" && raw.nnlsProfileId.length > 0 ? raw.nnlsProfileId : null;
  return { practice, noteSelection, nnlsProfileId };
}

export function readDetectorRouting(storage: Storage | null = browserStorage()): DetectorRouting {
  const raw = storage?.getItem(DETECTOR_ROUTING_KEY);
  if (!raw) return { ...DEFAULT_DETECTOR_ROUTING };
  try {
    return normalizeDetectorRouting(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_DETECTOR_ROUTING };
  }
}

export function writeDetectorRouting(next: DetectorRouting, storage: Storage | null = browserStorage()): DetectorRouting {
  const normalized = normalizeDetectorRouting(next);
  storage?.setItem(DETECTOR_ROUTING_KEY, JSON.stringify(normalized));
  return normalized;
}

/** Explicit settings choice, otherwise the last profile the playground or calibrator saved. */
export function resolveNnlsProfileId(routing: DetectorRouting = readDetectorRouting()): string | null {
  return routing.nnlsProfileId ?? readLastProfileId();
}
