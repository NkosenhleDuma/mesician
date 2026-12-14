import { describe, expect, it } from "vitest";
import type { DetectorEvent } from "@/lib/audio-detection/detector/detector";
import type { DetectorNote } from "@/lib/audio-detection/shared/types";
import { chordLabelFromMidis } from "@/lib/chart/chord-label";
import {
  clampDisplayScore,
  DEFAULT_DISPLAY_SCORE,
  readDisplayScore,
  writeDisplayScore,
} from "./display-score";
import { normalizeDetectorRouting, readDetectorRouting, writeDetectorRouting } from "./detector-routing";
import { formatChordEvent, openDetectorNotes, possibleChordFromMidis } from "./sounding";

function memory(): Storage {
  const values = new Map<string, string>();
  return {
    get length() {
      return values.size;
    },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => values.delete(key),
    setItem: (key, value) => values.set(key, value),
  };
}

function note(id: string, midi: number): DetectorNote {
  return {
    id,
    pitchMidi: midi,
    startMs: 0,
    source: "nnls",
    positionStatus: "verified",
    position: { string: 6, fret: 0, pitchMidi: midi },
    emittedAtMs: 0,
    matchScore: 0.8,
  };
}

describe("display score storage", () => {
  it("snaps to the slider step and falls back when the stored value is junk", () => {
    expect(clampDisplayScore(0.52)).toBe(0.5);
    expect(clampDisplayScore(Number.NaN)).toBe(DEFAULT_DISPLAY_SCORE);
    const storage = memory();
    expect(readDisplayScore(storage)).toBe(DEFAULT_DISPLAY_SCORE);
    expect(writeDisplayScore(0.73, storage)).toBe(0.75);
    expect(readDisplayScore(storage)).toBe(0.75);
  });
});

describe("detector routing", () => {
  it("keeps the activity defaults and a chosen profile", () => {
    const storage = memory();
    expect(readDetectorRouting(storage)).toEqual({
      practice: "basic-pitch",
      noteSelection: "basic-pitch",
      nnlsProfileId: null,
    });
    writeDetectorRouting(
      { practice: "nnls", noteSelection: "yin", nnlsProfileId: "profile-1" },
      storage,
    );
    expect(readDetectorRouting(storage).practice).toBe("nnls");
    expect(normalizeDetectorRouting({ practice: "nope", noteSelection: "yin" }).practice).toBe("basic-pitch");
  });
});

describe("sounding notes and chords", () => {
  it("names an open chord from the note-on events and drops a released note", () => {
    const events: DetectorEvent[] = [
      { type: "note_on", note: note("a", 64) },
      { type: "note_on", note: { ...note("b", 67), position: { string: 5, fret: 2, pitchMidi: 67 } } },
      { type: "note_on", note: { ...note("c", 71), position: { string: 4, fret: 2, pitchMidi: 71 } } },
      {
        type: "chord",
        chord: { id: "c1", noteIds: ["a", "b", "c"], startMs: 10, spreadMs: 20, emittedAtMs: 30 },
      },
      { type: "note_off", note: { ...note("c", 71), endMs: 40, endReason: "release" } },
    ];
    const names = new Map(
      events.flatMap((event) => (event.type === "chord" || event.type === "detector_discontinuity" ? [] : [[event.note.id, event.note] as const])),
    );
    const chord = events.find((event) => event.type === "chord");
    if (!chord || chord.type !== "chord") throw new Error("missing chord");
    expect(formatChordEvent(chord.chord, names)).toBe("chord Em · E4 G4 B4");
    expect(chordLabelFromMidis([64, 67, 71])).toBe("Em");
    expect(possibleChordFromMidis([64, 67, 71]).primary).toBe("Em");
    expect(possibleChordFromMidis([64, 67, 71]).others).toEqual([]);
    expect(openDetectorNotes(events).map((item) => item.id).sort()).toEqual(["a", "b"]);
    expect(possibleChordFromMidis([64])).toEqual({ primary: null, others: [] });
  });
});
