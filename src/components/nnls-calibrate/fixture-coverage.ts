import type { CellCoverage, CellState, SlotState } from "@/lib/audio-detection/profiles/status";
import type { Intensity, StringNumber } from "@/lib/audio-detection/shared/types";
import type { Slot } from "@/lib/audio-detection/calibration/wizard-state";

const NONE: Record<Intensity, SlotState> = { soft: "none", normal: "none", hard: "none" };

function slots(partial: Partial<Record<Intensity, SlotState>>): Record<Intensity, SlotState> {
  return { ...NONE, ...partial };
}

/** Every cell state, with enough frets to scroll at a 740 px landscape width. */
export function fixtureCoverage(): { coverage: Map<string, CellCoverage>; current: Slot } {
  const coverage = new Map<string, CellCoverage>();
  for (let string = 1; string <= 6; string++) {
    for (let fret = 0; fret <= 21; fret++) {
      const key = `${string}:${fret}`;
      let state: CellState = "empty";
      let cellSlots = slots({});
      if (string === 6 && fret === 1) {
        state = "partial";
        cellSlots = slots({ soft: "accepted" });
      } else if (string === 6 && fret === 2) {
        state = "complete";
        cellSlots = slots({ soft: "accepted", normal: "accepted", hard: "accepted" });
      } else if (string === 6 && fret === 3) {
        state = "flagged";
        cellSlots = slots({ soft: "flagged-pending" });
      } else if (string === 6 && fret === 4) {
        state = "skipped";
      } else if (string === 4 && fret === 7) {
        state = "partial";
        cellSlots = slots({ soft: "accepted", normal: "accepted" });
      }
      coverage.set(key, {
        key,
        string: string as StringNumber,
        fret,
        slots: cellSlots,
        state,
      });
    }
  }
  return { coverage, current: { key: "5:3", intensity: "soft" } };
}
