import { describe, expect, it } from "vitest";
import type { DetectorEvent } from "@/lib/audio-detection/detector/detector";
import type { DetectorNote } from "@/lib/audio-detection/shared/types";
import { falseSwitches, frameDiagnostics, sameStringOverlaps, scoreNotes } from "./metrics";

function note(over: Partial<DetectorNote> & Pick<DetectorNote, "id" | "pitchMidi" | "startMs">): DetectorNote {
  return {
    source: "nnls",
    positionStatus: "verified",
    emittedAtMs: 0,
    ...over,
  };
}

describe("detector metrics", () => {
  it("scores pitch and position separately and counts an overlapping verified pair", () => {
    const events: DetectorEvent[] = [
      {
        type: "note_on",
        note: note({
          id: "a",
          pitchMidi: 40,
          startMs: 100,
          endMs: 400,
          positionStatus: "verified",
          position: { string: 6, fret: 0, pitchMidi: 40 },
        }),
      },
      {
        type: "note_on",
        note: note({
          id: "b",
          pitchMidi: 40,
          startMs: 120,
          endMs: 400,
          positionStatus: "verified",
          position: { string: 6, fret: 2, pitchMidi: 40 },
        }),
      },
    ];
    const score = scoreNotes([{ midi: 40, string: 6, fret: 0, startMs: 100, endMs: 400 }], events);
    expect(score.pitchHits).toBe(1);
    expect(score.positionHits).toBe(1);
    expect(sameStringOverlaps(events)).toBe(1);
    const switches = falseSwitches(events, [{ midi: 40, string: 6, fret: 0, startMs: 80, endMs: 500 }]);
    expect(switches.switches).toBe(1);
  });

  it("counts raw conflicts, budget hits, and tracked switches", () => {
    const stats = frameDiagnostics([
      {
        frameIndex: 0,
        timeMs: 0,
        gapBefore: false,
        rms: 0.1,
        solverStatus: "ok",
        iterations: 1,
        converged: true,
        kkt: 0,
        objective: 1,
        relativeResidual: 0.1,
        gated: false,
        positions: [
          { key: "6:0", activation: 1, rel: 1, score: 1, margin: 0, state: "candidate" },
          { key: "6:1", activation: 0.4, rel: 0.4, score: 0.2, margin: 0, state: "ambiguous" },
        ],
        pitches: [],
        timings: { featureMs: 1, solverMs: 1, decodeMs: 1 },
        searchIncomplete: true,
        tracked: [{ string: 6, fret: 0, phase: "active", provisional: false }],
      },
      {
        frameIndex: 1,
        timeMs: 20,
        gapBefore: false,
        rms: 0.1,
        solverStatus: "ok",
        iterations: 1,
        converged: true,
        kkt: 0,
        objective: 1,
        relativeResidual: 0.1,
        gated: false,
        positions: [],
        pitches: [],
        timings: { featureMs: 1, solverMs: 1, decodeMs: 1 },
        tracked: [{ string: 6, fret: 2, phase: "active", provisional: true }],
      },
    ]);
    expect(stats.conflictsBefore).toBe(1);
    expect(stats.conflictsAfter).toBe(0);
    expect(stats.budgetHits).toBe(1);
    expect(stats.switches).toBe(1);
    expect(stats.coverage).toBeCloseTo(0.5);
  });
});
