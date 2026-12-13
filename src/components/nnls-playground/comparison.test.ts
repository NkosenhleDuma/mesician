import { describe, expect, it } from "vitest";
import type { DetectorEvent } from "@/lib/audio-detection/detector/detector";
import { diffActivations, diffEvents } from "./comparison";

function note(id: string, pitch: number, startMs: number, verified: boolean): DetectorEvent {
  return {
    type: "note_on",
    note: {
      id,
      pitchMidi: pitch,
      startMs,
      source: "nnls",
      positionStatus: verified ? "verified" : "unverified",
      position: verified ? { string: 6, fret: 0, pitchMidi: pitch } : undefined,
      emittedAtMs: startMs,
    },
  };
}

describe("comparison diffs", () => {
  it("reports the per-frame max absolute activation difference", () => {
    const a = new Float32Array([1, 0, 0, 2]);
    const b = new Float32Array([1, 0.5, 0, 0]);
    const diff = diffActivations(a, b, 2, 2);
    expect(Array.from(diff.perFrame)).toEqual([0.5, 2]);
    expect(diff.max).toBe(2);
    expect(diff.p99).toBe(2);
  });

  it("matches events by pitch, position, and a 50 ms window", () => {
    const a = [note("a1", 40, 100, true), note("a2", 45, 400, false)];
    const b = [note("b1", 40, 120, true), note("b3", 52, 400, true)];
    const diff = diffEvents(a, b);
    expect(diff.onlyA).toHaveLength(1);
    expect(diff.onlyB).toHaveLength(1);
    expect(diff.deltasMs).toEqual([20]);
    expect(diff.deltaP50).toBe(20);
  });

  it("does not match a verified note to an unverified one", () => {
    const diff = diffEvents([note("a", 40, 0, true)], [note("b", 40, 10, false)]);
    expect(diff.onlyA).toHaveLength(1);
    expect(diff.onlyB).toHaveLength(1);
    expect(diff.deltasMs).toEqual([]);
  });
});
