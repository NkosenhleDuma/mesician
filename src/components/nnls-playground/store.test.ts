import { describe, expect, it } from "vitest";
import type { DetectorEvent, FrameSummary } from "@/lib/audio-detection/detector/detector";
import { activeNotesAt, FrameRing } from "./store";

function summary(frameIndex: number): FrameSummary {
  return {
    frameIndex,
    timeMs: frameIndex * 10,
    gapBefore: false,
    rms: 0.1,
    solverStatus: "ok",
    iterations: 3,
    converged: true,
    kkt: 0,
    objective: 1,
    relativeResidual: 0.1,
    gated: false,
    positions: [],
    pitches: [],
    timings: { featureMs: 1, solverMs: 2, decodeMs: 0.5 },
  };
}

describe("FrameRing", () => {
  it("keeps a fixed capacity and wraps the oldest frame out", () => {
    const ring = new FrameRing(3, 2);
    ring.push(summary(0), new Float32Array([1, 2]));
    ring.push(summary(1), new Float32Array([3, 4]));
    ring.push(summary(2), new Float32Array([5, 6]));
    expect(ring.get(0)?.frameIndex).toBe(0);
    expect(ring.latest()?.frameIndex).toBe(2);
    expect(ring.range()).toEqual({ first: 0, last: 2 });
    expect(ring.version).toBe(3);

    ring.push(summary(3), new Float32Array([7, 8]));
    expect(ring.get(0)).toBeUndefined();
    expect(ring.get(1)?.frameIndex).toBe(1);
    expect(ring.get(3)?.frameIndex).toBe(3);
    expect(ring.latest()?.frameIndex).toBe(3);
    expect(ring.range()).toEqual({ first: 1, last: 3 });
  });

  it("returns a view into the activation buffer", () => {
    const ring = new FrameRing(2, 2);
    ring.push(summary(4), new Float32Array([7, 8]));
    const view = ring.activationsAt(4);
    expect(view && Array.from(view)).toEqual([7, 8]);
    if (!view) throw new Error("missing activations");
    view[0] = 9;
    expect(ring.activationsAt(4)?.[0]).toBe(9);
    expect(ring.activationsAt(99)).toBeUndefined();
  });

  it("zeros activations when a push omits them", () => {
    const ring = new FrameRing(1, 2);
    ring.push(summary(0), new Float32Array([4, 5]));
    ring.push(summary(1));
    expect(Array.from(ring.activationsAt(1) ?? [])).toEqual([0, 0]);
  });
});

describe("activeNotesAt", () => {
  it("keeps verified notes that cover the time and drops them after note_off", () => {
    const events: DetectorEvent[] = [
      {
        type: "note_on",
        note: {
          id: "n1",
          pitchMidi: 40,
          startMs: 10,
          source: "nnls",
          positionStatus: "verified",
          position: { string: 6, fret: 0, pitchMidi: 40 },
          emittedAtMs: 1,
        },
      },
      {
        type: "note_off",
        note: {
          id: "n1",
          pitchMidi: 40,
          startMs: 10,
          endMs: 50,
          source: "nnls",
          positionStatus: "verified",
          position: { string: 6, fret: 0, pitchMidi: 40 },
          emittedAtMs: 2,
        },
      },
    ];
    expect(activeNotesAt(events, 20).map((note) => note.key)).toEqual(["6:0"]);
    expect(activeNotesAt(events, 50)).toEqual([]);
  });
});
