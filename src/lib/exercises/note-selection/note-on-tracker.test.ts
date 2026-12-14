import { describe, expect, it } from "vitest";
import { NoteOnTracker } from "./note-on-tracker";

describe("NoteOnTracker", () => {
  it("drops a pitch that was already sounding until it leaves", () => {
    const tracker = new NoteOnTracker();
    tracker.poll([{ pitchMidi: 64, mergedStartMs: 10 }], 0);
    tracker.suppressUntilRelease([64]);

    expect(tracker.poll([{ pitchMidi: 64, mergedStartMs: 200 }], 50)).toEqual([]);
    expect(tracker.poll([], 100)).toEqual([]);
    expect(tracker.poll([{ pitchMidi: 64, mergedStartMs: 300 }], 150)).toEqual([
      { pitchMidi: 64, timeMs: 150, velocity: 100 },
    ]);
  });

  it("still emits a different pitch that starts during the window", () => {
    const tracker = new NoteOnTracker();
    tracker.poll([{ pitchMidi: 64, mergedStartMs: 10 }], 0);
    tracker.suppressUntilRelease([64]);

    expect(tracker.poll(
      [
        { pitchMidi: 64, mergedStartMs: 10 },
        { pitchMidi: 67, mergedStartMs: 80 },
      ],
      90,
    )).toEqual([{ pitchMidi: 67, timeMs: 90, velocity: 100 }]);
  });
});
