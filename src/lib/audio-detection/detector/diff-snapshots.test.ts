import { describe, expect, it } from "vitest";
import { diffSnapshots, type PitchSnapshot, type TrackedPitch } from "./diff-snapshots";

function snap(pitchMidi: number, start: number, end: number): PitchSnapshot {
  return { pitchMidi, mergedStartMs: start, mergedEndMs: end, maxAmplitude: 0.4, confidenceEma: 0.7 };
}

describe("diffSnapshots", () => {
  it("emits note_on for new pitches and note_off when they disappear", () => {
    let nextId = 0;
    const first = diffSnapshots(new Map(), [snap(64, 10, 20), snap(60, 12, 20)], () => `bp${++nextId}`, 5);
    expect(first.events.map((event) => (event.type === "note_on" ? event.note.pitchMidi : event.type))).toEqual([64, 60]);
    expect(first.events[0]).toMatchObject({
      type: "note_on",
      note: { id: "bp1", source: "basicpitch", positionStatus: "unsupported", startMs: 10, emittedAtMs: 5 },
    });

    const second = diffSnapshots(first.active, [snap(64, 10, 40)], () => `bp${++nextId}`, 9);
    expect(second.events).toHaveLength(1);
    expect(second.events[0]).toMatchObject({
      type: "note_off",
      note: { id: "bp2", pitchMidi: 60, endMs: 20, endReason: "release" },
    });
    const still = second.active.get(64) as TrackedPitch;
    expect(still.id).toBe("bp1");
    expect(still.endMs).toBe(40);
  });
});
