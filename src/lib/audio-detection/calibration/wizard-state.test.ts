import { describe, expect, it } from "vitest";
import type { CellCoverage, CellState, SlotState } from "@/lib/audio-detection/profiles/status";
import type { Intensity, StringNumber } from "@/lib/audio-detection/shared/types";
import { defaultProfileStrings } from "@/lib/audio-detection/shared/tuning";
import {
  cellOrder,
  initialWizardState,
  nextOpenSlot,
  progress,
  wizardReducer,
  type Slot,
  type WizardState,
} from "./wizard-state";

function cell(
  string: StringNumber,
  fret: number,
  slots: Partial<Record<Intensity, SlotState>>,
  state: CellState,
): CellCoverage {
  const key = `${string}:${fret}`;
  return {
    key,
    string,
    fret,
    slots: { soft: "none", normal: "none", hard: "none", ...slots },
    state,
  };
}

function coverageOf(cells: CellCoverage[]): Map<string, CellCoverage> {
  return new Map(cells.map((entry) => [entry.key, entry]));
}

function gridState(coverage: Map<string, CellCoverage>, current?: Slot): WizardState {
  return {
    ...initialWizardState(),
    step: "grid",
    profileId: "p1",
    order: ["6:0", "6:1", "5:0"],
    coverage,
    current,
    phase: "arming",
  };
}

describe("cellOrder", () => {
  it("walks string 6 → 1 and fret 0 → maxFret", () => {
    const strings = defaultProfileStrings([40, 45, 50, 55, 59, 64], 1);
    strings[0] = { ...strings[0], maxFret: 2 };
    expect(cellOrder({ strings }).slice(0, 5)).toEqual(["6:0", "6:1", "6:2", "5:0", "5:1"]);
  });
});

describe("nextOpenSlot", () => {
  const order = ["6:0", "6:1", "5:0"];
  const intensities: Intensity[] = ["soft", "normal", "hard"];

  it("finishes a cell's intensities before the next cell", () => {
    const coverage = coverageOf([
      cell(6, 0, { soft: "accepted" }, "partial"),
      cell(6, 1, {}, "empty"),
      cell(5, 0, {}, "empty"),
    ]);
    expect(nextOpenSlot(order, intensities, coverage)).toEqual({ key: "6:0", intensity: "normal" });
    expect(nextOpenSlot(order, intensities, coverage, { key: "6:0", intensity: "normal" })).toEqual({
      key: "6:0",
      intensity: "normal",
    });
  });

  it("wraps once and skips filled slots", () => {
    const coverage = coverageOf([
      cell(6, 0, {}, "empty"),
      cell(6, 1, {}, "empty"),
      cell(5, 0, { soft: "accepted", normal: "accepted", hard: "accepted" }, "complete"),
    ]);
    expect(nextOpenSlot(order, intensities, coverage, { key: "5:0", intensity: "hard" })).toEqual({
      key: "6:0",
      intensity: "soft",
    });
  });

  it("skips skipped cells", () => {
    const coverage = coverageOf([
      cell(6, 0, {}, "skipped"),
      cell(6, 1, { soft: "accepted" }, "partial"),
      cell(5, 0, {}, "empty"),
    ]);
    expect(nextOpenSlot(order, intensities, coverage)).toEqual({ key: "6:1", intensity: "normal" });
  });

  it("returns undefined when every slot is done", () => {
    const coverage = coverageOf([
      cell(6, 0, { soft: "accepted", normal: "accepted", hard: "accepted" }, "complete"),
      cell(6, 1, {}, "skipped"),
      cell(5, 0, { soft: "accepted", normal: "accepted", hard: "accepted" }, "complete"),
    ]);
    expect(nextOpenSlot(order, intensities, coverage)).toBeUndefined();
  });
});

describe("wizardReducer", () => {
  const open = coverageOf([
    cell(6, 0, {}, "empty"),
    cell(6, 1, {}, "empty"),
    cell(5, 0, {}, "empty"),
  ]);

  it("accepts, then advances on feedback", () => {
    const armed = wizardReducer(gridState(open, { key: "6:0", intensity: "soft" }), { type: "ARMED" });
    expect(armed.phase).toBe("listening");
    const accepted = coverageOf([
      cell(6, 0, { soft: "accepted" }, "partial"),
      cell(6, 1, {}, "empty"),
      cell(5, 0, {}, "empty"),
    ]);
    const feedback = wizardReducer(armed, {
      type: "PLUCK_RESULT",
      verdict: "accept",
      reasons: [],
      pluckId: "a",
      coverage: accepted,
    });
    expect(feedback.phase).toBe("feedback");
    expect(feedback.rejectStreak).toBe(0);
    const next = wizardReducer(feedback, { type: "FEEDBACK_DONE" });
    expect(next.phase).toBe("arming");
    expect(next.current).toEqual({ key: "6:0", intensity: "normal" });
    expect(next.step).toBe("grid");
  });

  it("rejects in place and counts the streak without skipping", () => {
    let state = gridState(open, { key: "6:0", intensity: "soft" });
    for (let i = 1; i <= 3; i++) {
      state = wizardReducer(state, { type: "PLUCK_RESULT", verdict: "reject", reasons: ["double-pluck"], coverage: open });
      expect(state.phase).toBe("feedback");
      expect(state.rejectStreak).toBe(i);
      state = wizardReducer(state, { type: "FEEDBACK_DONE" });
      expect(state.current).toEqual({ key: "6:0", intensity: "soft" });
      expect(state.phase).toBe("arming");
      expect(state.step).toBe("grid");
    }
  });

  it("keeps a flagged pluck armed on the same slot", () => {
    const flagged = coverageOf([
      cell(6, 0, { soft: "flagged-pending" }, "flagged"),
      cell(6, 1, {}, "empty"),
      cell(5, 0, {}, "empty"),
    ]);
    const state = wizardReducer(gridState(open, { key: "6:0", intensity: "soft" }), {
      type: "PLUCK_RESULT",
      verdict: "flag",
      reasons: ["impure"],
      pluckId: "f",
      coverage: flagged,
    });
    expect(state.phase).toBe("listening");
    expect(state.current).toEqual({ key: "6:0", intensity: "soft" });
    expect(state.last?.pluckId).toBe("f");
    expect(state.rejectStreak).toBe(0);
    const accepted = coverageOf([
      cell(6, 0, { soft: "accepted" }, "partial"),
      cell(6, 1, {}, "empty"),
      cell(5, 0, {}, "empty"),
    ]);
    const advanced = wizardReducer(state, { type: "ACCEPT_FLAGGED", coverage: accepted });
    expect(advanced.current).toEqual({ key: "6:0", intensity: "normal" });
    expect(advanced.phase).toBe("arming");
  });

  it("moves to the summary when the last open slot is accepted", () => {
    const lastOpen = coverageOf([
      cell(6, 0, { soft: "accepted", normal: "accepted", hard: "accepted" }, "complete"),
      cell(6, 1, { soft: "accepted", normal: "accepted", hard: "accepted" }, "complete"),
      cell(5, 0, { soft: "accepted", normal: "accepted" }, "partial"),
    ]);
    const listening = wizardReducer(gridState(lastOpen, { key: "5:0", intensity: "hard" }), { type: "ARMED" });
    const done = coverageOf([
      cell(6, 0, { soft: "accepted", normal: "accepted", hard: "accepted" }, "complete"),
      cell(6, 1, { soft: "accepted", normal: "accepted", hard: "accepted" }, "complete"),
      cell(5, 0, { soft: "accepted", normal: "accepted", hard: "accepted" }, "complete"),
    ]);
    const feedback = wizardReducer(listening, {
      type: "PLUCK_RESULT",
      verdict: "accept",
      reasons: [],
      coverage: done,
    });
    const summary = wizardReducer(feedback, { type: "FEEDBACK_DONE" });
    expect(summary.step).toBe("summary");
    expect(summary.current).toBeUndefined();
  });

  it("selects soft on a complete cell", () => {
    const coverage = coverageOf([
      cell(6, 0, { soft: "accepted", normal: "accepted", hard: "accepted" }, "complete"),
      cell(6, 1, {}, "empty"),
      cell(5, 0, {}, "empty"),
    ]);
    const selected = wizardReducer(gridState(coverage, { key: "6:1", intensity: "soft" }), {
      type: "SELECT_CELL",
      key: "6:0",
    });
    expect(selected.current).toEqual({ key: "6:0", intensity: "soft" });
    expect(selected.phase).toBe("arming");
    expect(selected.rejectStreak).toBe(0);
  });

  it("tracks active time only while the grid is not paused", () => {
    let state = gridState(open, { key: "6:0", intensity: "soft" });
    state = wizardReducer(state, { type: "TICK", deltaMs: 1000 });
    expect(state.activeMs).toBe(1000);
    state = wizardReducer(state, { type: "PAUSE" });
    state = wizardReducer(state, { type: "TICK", deltaMs: 1000 });
    expect(state.activeMs).toBe(1000);
    expect(state.phase).toBe("paused");
    state = wizardReducer(state, { type: "RESUME" });
    expect(state.phase).toBe("arming");
    expect(state.current).toEqual({ key: "6:0", intensity: "soft" });
    state = wizardReducer(state, { type: "TICK", deltaMs: 1000 });
    expect(state.activeMs).toBe(2000);
  });

  it("resumes on the next slot after an accepted pluck", () => {
    const accepted = coverageOf([
      cell(6, 0, { soft: "accepted" }, "partial"),
      cell(6, 1, {}, "empty"),
      cell(5, 0, {}, "empty"),
    ]);
    const paused = wizardReducer(
      {
        ...gridState(accepted, { key: "6:0", intensity: "soft" }),
        phase: "feedback",
        last: { pluckId: "a", slot: { key: "6:0", intensity: "soft" }, verdict: "accept", reasons: [] },
      },
      { type: "PAUSE" },
    );
    const resumed = wizardReducer(paused, { type: "RESUME" });
    expect(resumed.current).toEqual({ key: "6:0", intensity: "normal" });
    expect(resumed.phase).toBe("arming");
  });

  it("stays on a finished cell when resume has nowhere else to go", () => {
    const done = coverageOf([
      cell(6, 0, { soft: "accepted", normal: "accepted", hard: "accepted" }, "complete"),
      cell(6, 1, { soft: "accepted", normal: "accepted", hard: "accepted" }, "complete"),
      cell(5, 0, { soft: "accepted", normal: "accepted", hard: "accepted" }, "complete"),
    ]);
    const paused = wizardReducer(gridState(done, { key: "6:1", intensity: "hard" }), { type: "PAUSE" });
    const resumed = wizardReducer(paused, { type: "RESUME" });
    expect(resumed.step).toBe("grid");
    expect(resumed.phase).toBe("arming");
    expect(resumed.current).toEqual({ key: "6:1", intensity: "hard" });
  });

  it("returns from the summary to the current cell even when that cell is complete", () => {
    const done = coverageOf([
      cell(6, 0, { soft: "accepted", normal: "accepted", hard: "accepted" }, "complete"),
      cell(6, 1, { soft: "accepted", normal: "accepted", hard: "accepted" }, "complete"),
      cell(5, 0, { soft: "accepted", normal: "accepted", hard: "accepted" }, "complete"),
    ]);
    const summary = wizardReducer(gridState(done, { key: "5:0", intensity: "normal" }), { type: "GO_SUMMARY" });
    const grid = wizardReducer(summary, { type: "BACK_TO_GRID" });
    expect(grid.step).toBe("grid");
    expect(grid.phase).toBe("arming");
    expect(grid.current).toEqual({ key: "5:0", intensity: "normal" });
  });

  it("returns to the grid when every cell is flagged", () => {
    const flagged = coverageOf([
      cell(6, 0, { soft: "flagged-pending", normal: "flagged-pending", hard: "flagged-pending" }, "flagged"),
      cell(6, 1, { soft: "flagged-pending", normal: "flagged-pending", hard: "flagged-pending" }, "flagged"),
      cell(5, 0, { soft: "flagged-pending", normal: "flagged-pending", hard: "flagged-pending" }, "flagged"),
    ]);
    const grid = wizardReducer(
      { ...gridState(flagged), step: "summary", phase: "idle", current: undefined },
      { type: "BACK_TO_GRID" },
    );
    expect(grid.step).toBe("grid");
    expect(grid.phase).toBe("arming");
    expect(grid.current).toEqual({ key: "6:0", intensity: "soft" });
  });

  it("returns to the first cell when the summary has no current slot", () => {
    const done = coverageOf([
      cell(6, 0, { soft: "accepted", normal: "accepted", hard: "accepted" }, "complete"),
      cell(6, 1, { soft: "flagged-pending", normal: "accepted", hard: "accepted" }, "flagged"),
      cell(5, 0, { soft: "accepted", normal: "accepted", hard: "accepted" }, "complete"),
    ]);
    const grid = wizardReducer(
      { ...gridState(done), step: "summary", phase: "idle", current: undefined },
      { type: "BACK_TO_GRID" },
    );
    expect(grid.step).toBe("grid");
    expect(grid.current).toEqual({ key: "6:0", intensity: "soft" });
  });

  it("leaves a skipped current cell and opens the next one", () => {
    const coverage = coverageOf([
      cell(6, 0, {}, "skipped"),
      cell(6, 1, { soft: "flagged-pending" }, "flagged"),
      cell(5, 0, {}, "empty"),
    ]);
    const grid = wizardReducer(
      { ...gridState(coverage, { key: "6:0", intensity: "soft" }), step: "summary", phase: "idle" },
      { type: "BACK_TO_GRID" },
    );
    expect(grid.step).toBe("grid");
    expect(grid.current).toEqual({ key: "6:1", intensity: "soft" });
  });

  it("opens the first cell when every cell is skipped", () => {
    const coverage = coverageOf([
      cell(6, 0, {}, "skipped"),
      cell(6, 1, {}, "skipped"),
      cell(5, 0, {}, "skipped"),
    ]);
    const grid = wizardReducer(
      { ...gridState(coverage), step: "summary", phase: "idle", current: undefined },
      { type: "BACK_TO_GRID" },
    );
    expect(grid.step).toBe("grid");
    expect(grid.current).toEqual({ key: "6:0", intensity: "soft" });
  });

  it("stays on the summary when the profile has no cells", () => {
    const grid = wizardReducer(
      { ...initialWizardState(), step: "summary", order: [], coverage: new Map() },
      { type: "BACK_TO_GRID" },
    );
    expect(grid.step).toBe("summary");
    expect(grid.current).toBeUndefined();
  });

  it("hydrates onto the grid when noise exists and onto the input check when it does not", () => {
    const withNoise = wizardReducer(initialWizardState(), {
      type: "HYDRATE",
      profileId: "p1",
      order: ["6:0", "6:1", "5:0"],
      coverage: open,
      hasNoise: true,
    });
    expect(withNoise.step).toBe("grid");
    expect(withNoise.current).toEqual({ key: "6:0", intensity: "soft" });
    expect(withNoise.activeMs).toBe(0);
    const without = wizardReducer(initialWizardState(), {
      type: "HYDRATE",
      profileId: "p1",
      order: ["6:0"],
      coverage: open,
      hasNoise: false,
    });
    expect(without.step).toBe("input-check");
  });
});

describe("progress", () => {
  it("counts accepted slots and complete cells", () => {
    const coverage = coverageOf([
      cell(6, 0, { soft: "accepted", normal: "accepted", hard: "accepted" }, "complete"),
      cell(6, 1, { soft: "accepted" }, "partial"),
    ]);
    expect(progress(coverage)).toEqual({ slotsDone: 4, slotsTotal: 6, cellsComplete: 1, cellsTotal: 2 });
  });
});
