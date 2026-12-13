import type { Intensity, ProfileStatus, StringNumber } from "@/lib/audio-detection/shared/types";
import { positionKey, positionsForProfile } from "@/lib/audio-detection/shared/tuning";
import type { CellKey, CompiledDictionary, PluckRecord, ProfileRecord } from "./schema";

export type SlotState = "none" | "accepted" | "flagged-pending";
export type CellState = "empty" | "partial" | "complete" | "flagged" | "skipped";

export type CellCoverage = {
  key: CellKey;
  string: StringNumber;
  fret: number;
  slots: Record<Intensity, SlotState>;
  state: CellState;
};

const INTENSITIES: readonly Intensity[] = ["soft", "normal", "hard"];

function emptySlots(): Record<Intensity, SlotState> {
  return { soft: "none", normal: "none", hard: "none" };
}

/** A pluck fills a slot only when it was accepted and does not need recapture. */
function slotState(plucks: PluckRecord[]): SlotState {
  const usable = plucks.filter((pluck) => !pluck.needsRecapture);
  if (usable.some((pluck) => pluck.accepted)) return "accepted";
  if (usable.some((pluck) => pluck.flagged && !pluck.accepted)) return "flagged-pending";
  return "none";
}

function cellState(skipped: boolean, slots: Record<Intensity, SlotState>): CellState {
  if (skipped) return "skipped";
  const values = INTENSITIES.map((intensity) => slots[intensity]);
  if (values.every((state) => state === "accepted")) return "complete";
  if (values.some((state) => state === "flagged-pending")) return "flagged";
  if (values.some((state) => state === "accepted")) return "partial";
  return "empty";
}

/** Coverage for one cell. `plucks` should already be limited to that string and fret. */
export function cellCoverage(
  skipped: boolean,
  string: StringNumber,
  fret: number,
  plucks: PluckRecord[],
): CellCoverage {
  const slots = emptySlots();
  for (const intensity of INTENSITIES) {
    slots[intensity] = slotState(plucks.filter((pluck) => pluck.intensity === intensity));
  }
  return {
    key: positionKey({ string, fret }),
    string,
    fret,
    slots,
    state: cellState(skipped, slots),
  };
}

export function computeCoverage(profile: ProfileRecord, plucks: PluckRecord[]): Map<CellKey, CellCoverage> {
  const skipped = new Set(profile.skippedCells);
  const coverage = new Map<CellKey, CellCoverage>();
  for (const position of positionsForProfile(profile)) {
    const atCell = plucks.filter((pluck) => pluck.string === position.string && pluck.fret === position.fret);
    const cell = cellCoverage(skipped.has(positionKey(position)), position.string, position.fret, atCell);
    coverage.set(cell.key, cell);
  }
  return coverage;
}

/**
 * `ready` requires every cell to be `complete` and a dictionary for `currentFingerprint`.
 * Skipped cells are not complete, so they keep the profile in `draft`.
 */
export function deriveProfileStatus(
  profile: ProfileRecord,
  coverage: Map<CellKey, CellCoverage>,
  dict: CompiledDictionary | undefined,
  currentFingerprint: string,
): ProfileStatus {
  if (profile.featureFingerprint !== currentFingerprint) return "incompatible";
  if (dict && dict.featureFingerprint !== currentFingerprint) return "incompatible";
  const cells = [...coverage.values()];
  const complete = cells.length > 0 && cells.every((cell) => cell.state === "complete");
  if (complete && dict && dict.featureFingerprint === currentFingerprint) return "ready";
  return "draft";
}
