import type { CellCoverage } from "@/lib/audio-detection/profiles/status";
import type { CellKey } from "@/lib/audio-detection/profiles/schema";
import type { PluckVerdict } from "@/lib/audio-detection/profiles/schema";
import { positionKey, positionsForProfile } from "@/lib/audio-detection/shared/tuning";
import type { GuitarProfile, Intensity } from "@/lib/audio-detection/shared/types";

export type WizardStep = "setup" | "input-check" | "grid" | "summary";
export type LoopPhase = "idle" | "arming" | "listening" | "feedback" | "paused";

export interface Slot {
  key: CellKey;
  intensity: Intensity;
}

export interface WizardState {
  step: WizardStep;
  profileId?: string;
  /** String 6 → 1, fret 0 → that string's maxFret. */
  order: CellKey[];
  intensities: Intensity[];
  coverage: Map<CellKey, CellCoverage>;
  current?: Slot;
  phase: LoopPhase;
  last?: {
    pluckId?: string;
    slot: Slot;
    verdict: PluckVerdict;
    reasons: string[];
    /** Present after a pluck, including rejects. Explains the sustain gauge. */
    gauge?: { sustainMs: number; sustainRms: number; envelope: number[] };
  };
  /** Consecutive rejects on the current slot. Never skips by itself. */
  rejectStreak: number;
  startedAtMs?: number;
  /** Unpaused time spent on the grid, in milliseconds. */
  activeMs: number;
}

export type WizardEvent =
  | { type: "SETUP_DONE"; profileId: string; order: CellKey[]; coverage: Map<CellKey, CellCoverage> }
  | { type: "HYDRATE"; profileId: string; order: CellKey[]; coverage: Map<CellKey, CellCoverage>; hasNoise: boolean }
  | { type: "INPUT_CHECK_DONE" }
  | { type: "ARMED" }
  | {
      type: "PLUCK_RESULT";
      verdict: PluckVerdict;
      reasons: string[];
      pluckId?: string;
      coverage: Map<CellKey, CellCoverage>;
      gauge?: { sustainMs: number; sustainRms: number; envelope: number[] };
    }
  | { type: "FEEDBACK_DONE" }
  | { type: "ACCEPT_FLAGGED"; coverage: Map<CellKey, CellCoverage> }
  | { type: "RETAKE_LAST"; coverage: Map<CellKey, CellCoverage> }
  | { type: "SKIP_CELL"; coverage: Map<CellKey, CellCoverage> }
  | { type: "SELECT_CELL"; key: CellKey; coverage?: Map<CellKey, CellCoverage> }
  | { type: "REPLACE_COVERAGE"; coverage: Map<CellKey, CellCoverage> }
  | { type: "PAUSE" }
  | { type: "RESUME" }
  | { type: "TICK"; deltaMs: number }
  | { type: "GO_SUMMARY" }
  | { type: "BACK_TO_GRID" }
  | { type: "BACK_TO_INPUT_CHECK" };

export const FEEDBACK_MS = { accept: 700, reject: 1400, flag: 0 } as const;

const DEFAULT_INTENSITIES: Intensity[] = ["soft", "normal", "hard"];

export function initialWizardState(): WizardState {
  return {
    step: "setup",
    order: [],
    intensities: [...DEFAULT_INTENSITIES],
    coverage: new Map(),
    phase: "idle",
    rejectStreak: 0,
    activeMs: 0,
  };
}

/** Cell keys in capture order: string 6 → 1, fret 0 → maxFret. */
export function cellOrder(profile: Pick<GuitarProfile, "strings">): CellKey[] {
  return positionsForProfile(profile).map(positionKey);
}

/**
 * First open slot at or after `from`, wrapping once.
 * Skipped cells and slots that are not `none` are passed over.
 */
export function nextOpenSlot(
  order: CellKey[],
  intensities: Intensity[],
  coverage: Map<CellKey, CellCoverage>,
  from?: Slot,
): Slot | undefined {
  const slots: Slot[] = [];
  for (const key of order) {
    for (const intensity of intensities) slots.push({ key, intensity });
  }
  if (slots.length === 0) return undefined;
  let start = 0;
  if (from) {
    const index = slots.findIndex((slot) => slot.key === from.key && slot.intensity === from.intensity);
    if (index >= 0) start = index;
  }
  for (let offset = 0; offset < slots.length; offset++) {
    const slot = slots[(start + offset) % slots.length];
    const cell = coverage.get(slot.key);
    if (!cell || cell.state === "skipped") continue;
    if (cell.slots[slot.intensity] === "none") return slot;
  }
  return undefined;
}

export function progress(coverage: Map<CellKey, CellCoverage>): {
  slotsDone: number;
  slotsTotal: number;
  cellsComplete: number;
  cellsTotal: number;
} {
  let slotsDone = 0;
  let slotsTotal = 0;
  let cellsComplete = 0;
  for (const cell of coverage.values()) {
    if (cell.state === "complete") cellsComplete += 1;
    for (const intensity of DEFAULT_INTENSITIES) {
      slotsTotal += 1;
      if (cell.slots[intensity] === "accepted") slotsDone += 1;
    }
  }
  return { slotsDone, slotsTotal, cellsComplete, cellsTotal: coverage.size };
}

function advance(state: WizardState, coverage: Map<CellKey, CellCoverage>): WizardState {
  const from = state.current;
  const next = nextOpenSlot(state.order, state.intensities, coverage, from);
  if (!next) {
    return { ...state, coverage, step: "summary", phase: "idle", current: undefined, rejectStreak: 0 };
  }
  const moved = !from || next.key !== from.key || next.intensity !== from.intensity;
  return {
    ...state,
    coverage,
    step: "grid",
    current: next,
    phase: "arming",
    rejectStreak: moved ? 0 : state.rejectStreak,
    startedAtMs: state.startedAtMs ?? Date.now(),
  };
}

function intensityFor(state: WizardState, key: CellKey): Intensity {
  const cell = state.coverage.get(key);
  const open = cell
    ? state.intensities.find((intensity) => cell.slots[intensity] === "none" || cell.slots[intensity] === "flagged-pending")
    : undefined;
  return open ?? state.intensities[0] ?? "soft";
}

/** A cell to show when leaving the summary. Prefers the cell the player was on. */
function slotForGrid(state: WizardState): Slot | undefined {
  const current = state.current;
  const currentCell = current ? state.coverage.get(current.key) : undefined;
  if (current && currentCell && currentCell.state !== "skipped") return current;
  for (const key of state.order) {
    const cell = state.coverage.get(key);
    if (cell && cell.state !== "skipped") return { key, intensity: intensityFor(state, key) };
  }
  const first = state.order[0];
  if (!first) return undefined;
  return { key: first, intensity: intensityFor(state, first) };
}

export function wizardReducer(state: WizardState, event: WizardEvent): WizardState {
  switch (event.type) {
    case "SETUP_DONE":
      return {
        ...initialWizardState(),
        intensities: state.intensities,
        step: "input-check",
        profileId: event.profileId,
        order: event.order,
        coverage: event.coverage,
        phase: "idle",
      };
    case "HYDRATE": {
      const base: WizardState = {
        ...initialWizardState(),
        intensities: state.intensities,
        profileId: event.profileId,
        order: event.order,
        coverage: event.coverage,
      };
      if (!event.hasNoise) return { ...base, step: "input-check", phase: "idle" };
      const current = nextOpenSlot(event.order, state.intensities, event.coverage);
      if (!current) return { ...base, step: "summary", phase: "idle" };
      return { ...base, step: "grid", current, phase: "arming", startedAtMs: Date.now() };
    }
    case "INPUT_CHECK_DONE": {
      const current = nextOpenSlot(state.order, state.intensities, state.coverage);
      if (!current) return { ...state, step: "summary", phase: "idle", current: undefined };
      return {
        ...state,
        step: "grid",
        current,
        phase: "arming",
        startedAtMs: state.startedAtMs ?? Date.now(),
      };
    }
    case "ARMED":
      if (state.phase !== "arming") return state;
      return { ...state, phase: "listening" };
    case "PLUCK_RESULT": {
      if (!state.current) return state;
      const last = {
        pluckId: event.pluckId,
        slot: state.current,
        verdict: event.verdict,
        reasons: event.reasons,
        ...(event.gauge ? { gauge: event.gauge } : {}),
      };
      if (event.verdict === "accept") {
        return { ...state, coverage: event.coverage, last, phase: "feedback", rejectStreak: 0 };
      }
      if (event.verdict === "reject") {
        return {
          ...state,
          coverage: event.coverage,
          last,
          phase: "feedback",
          rejectStreak: state.rejectStreak + 1,
        };
      }
      return { ...state, coverage: event.coverage, last, phase: "listening" };
    }
    case "FEEDBACK_DONE":
      if (state.last?.verdict === "reject") return { ...state, phase: "arming" };
      return advance(state, state.coverage);
    case "ACCEPT_FLAGGED":
      return advance({ ...state, rejectStreak: 0 }, event.coverage);
    case "RETAKE_LAST": {
      const slot = state.last?.slot ?? state.current;
      if (!slot) return { ...state, coverage: event.coverage };
      return {
        ...state,
        coverage: event.coverage,
        current: slot,
        step: "grid",
        phase: "arming",
        rejectStreak: 0,
        last: undefined,
        startedAtMs: state.startedAtMs ?? Date.now(),
      };
    }
    case "SKIP_CELL":
      return advance({ ...state, rejectStreak: 0 }, event.coverage);
    case "REPLACE_COVERAGE":
      return { ...state, coverage: event.coverage };
    case "SELECT_CELL": {
      const coverage = event.coverage ?? state.coverage;
      const cell = coverage.get(event.key);
      if (!cell) return state;
      const open = state.intensities.find((intensity) => cell.slots[intensity] === "none");
      return {
        ...state,
        coverage,
        step: "grid",
        current: { key: event.key, intensity: open ?? "soft" },
        phase: "arming",
        rejectStreak: 0,
        startedAtMs: state.startedAtMs ?? Date.now(),
      };
    }
    case "PAUSE":
      if (state.step !== "grid") return state;
      if (state.phase === "paused" || state.phase === "idle") return state;
      return { ...state, phase: "paused" };
    case "RESUME": {
      if (state.step !== "grid") return { ...state, phase: "arming" };
      if (!state.current) {
        const next = nextOpenSlot(state.order, state.intensities, state.coverage);
        if (!next) return { ...state, step: "summary", phase: "idle" };
        return { ...state, current: next, phase: "arming", startedAtMs: state.startedAtMs ?? Date.now() };
      }
      const cell = state.coverage.get(state.current.key);
      if (cell?.slots[state.current.intensity] === "accepted") {
        const next = nextOpenSlot(state.order, state.intensities, state.coverage, state.current);
        if (!next) return { ...state, phase: "arming" };
        return advance(state, state.coverage);
      }
      return { ...state, phase: "arming" };
    }
    case "TICK":
      if (state.phase === "paused" || state.phase === "idle" || state.step !== "grid") return state;
      if (!(event.deltaMs > 0)) return state;
      return {
        ...state,
        activeMs: state.activeMs + event.deltaMs,
        startedAtMs: state.startedAtMs ?? Date.now(),
      };
    case "GO_SUMMARY":
      return { ...state, step: "summary", phase: "idle" };
    case "BACK_TO_GRID": {
      const current = slotForGrid(state);
      if (!current) return { ...state, step: "summary", phase: "idle", current: undefined };
      return {
        ...state,
        step: "grid",
        current,
        phase: "arming",
        startedAtMs: state.startedAtMs ?? Date.now(),
      };
    }
    case "BACK_TO_INPUT_CHECK":
      return { ...state, step: "input-check", phase: "idle" };
    default:
      return state;
  }
}
