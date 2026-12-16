import { describe, expect, it } from "vitest";
import type { DetectorEvent } from "@/lib/audio-detection/detector/detector";
import type { DecodeResult, SelectedPosition } from "@/lib/audio-detection/nnls/decoder";
import { DEFAULT_TRACKER_CONFIG, type TrackerConfig } from "@/lib/audio-detection/shared/config";
import type { StringNumber } from "@/lib/audio-detection/shared/types";
import { StringTracker } from "./string-tracker";

const CFG: TrackerConfig = {
  ...DEFAULT_TRACKER_CONFIG,
  perString: true,
  onFrames: 2,
  offFrames: 3,
  enterScore: 0.5,
  exitScore: 0.3,
  switchFrames: 3,
  switchAdvantage: 0.2,
  onsetSwitchFrames: 2,
  reattackRatio: 1.5,
};

function row(over: Partial<SelectedPosition> & Pick<SelectedPosition, "p" | "string" | "fret" | "midi">): SelectedPosition {
  return {
    key: `${over.string}:${over.fret}`,
    activation: 1,
    rel: 1,
    margin: 0.2,
    refitDelta: 0.1,
    score: 0.8,
    state: "candidate",
    alternatives: [],
    ...over,
  };
}

function decoded(selected: SelectedPosition[], over: Partial<DecodeResult> = {}): DecodeResult {
  return {
    positionActivations: new Float32Array(8),
    selected,
    inspection: [],
    pitches: [],
    relativeResidual: 0.1,
    gated: false,
    refitActivations: new Float32Array(8),
    selectionByString: [null, null, null, null, null, null, null],
    hypotheses: [],
    removals: [],
    searchIncomplete: false,
    refitCount: 1,
    candidates: [],
    rejections: [],
    stringEvidence: ["silent", "silent", "silent", "silent", "silent", "silent", "silent"],
    positionAt: () => {
      throw new Error("unused");
    },
    ...over,
  };
}

function run(cfg: TrackerConfig = CFG) {
  const events: DetectorEvent[] = [];
  const tracker = new StringTracker(cfg, { now: () => 0, idPrefix: "n" });
  let frame = 0;
  return {
    events,
    tracker,
    step(selected: SelectedPosition[], timeMs?: number, gap = false) {
      tracker.step(
        { frameIndex: frame, timeMs: timeMs ?? frame * 10, gapBefore: gap, decode: decoded(selected) },
        (event) => events.push(event),
      );
      frame += 1;
    },
  };
}

function ons(events: DetectorEvent[]) {
  return events.filter((event) => event.type === "note_on");
}

function compared(base: SelectedPosition, incumbentActivation: number): SelectedPosition {
  return {
    ...base,
    switchEvidence: {
      incumbentActivation,
      challengerActivation: base.activation,
      known: true,
    },
  };
}

describe("string tracker", () => {
  const openLow = row({ p: 0, string: 6 as StringNumber, fret: 0, midi: 40 });
  const second = row({ p: 1, string: 6 as StringNumber, fret: 2, midi: 42, activation: 1.1, score: 0.8 });
  const strong = row({ p: 1, string: 6 as StringNumber, fret: 2, midi: 42, activation: 1.4, score: 0.9 });

  it("ignores a challenger that stays inside the switch margin", () => {
    const session = run();
    session.step([openLow]);
    session.step([openLow]);
    session.step([compared(second, 1)]);
    session.step([compared(second, 1)]);
    expect(ons(session.events)).toHaveLength(1);
    expect(session.tracker.snapshot().find((item) => item.string === 6)?.fret).toBe(0);
  });

  it("switches after a challenger leads for the confirmation window", () => {
    const session = run();
    session.step([openLow]);
    session.step([openLow]);
    session.step([compared(strong, 1)]);
    session.step([compared(strong, 1)]);
    session.step([compared(strong, 1)]);
    const notes = ons(session.events);
    expect(notes).toHaveLength(2);
    expect(notes[1]?.type === "note_on" && notes[1].note.position?.fret).toBe(2);
  });

  it("holds a weak sustain above the release score", () => {
    const session = run();
    session.step([openLow]);
    session.step([openLow]);
    session.step([row({ ...openLow, score: 0.35, activation: 0.4 })]);
    session.step([row({ ...openLow, score: 0.35, activation: 0.4 })]);
    expect(session.events.some((event) => event.type === "note_off")).toBe(false);
    expect(session.tracker.snapshot().find((item) => item.string === 6)?.phase).toBe("active");
  });

  it("opens a new note on a same-fret re-attack", () => {
    const session = run();
    session.step([openLow]);
    session.step([openLow]);
    session.tracker.addOnset(25, 1);
    session.step([row({ ...openLow, activation: 0.2, score: 0.6 })], 30);
    session.step([row({ ...openLow, activation: 2, score: 0.9 })], 40);
    expect(ons(session.events)).toHaveLength(2);
    expect(session.events.some((event) => event.type === "note_off" && event.note.endReason === "reattack")).toBe(true);
  });

  it("keeps an ambiguous incumbent provisional and does not open another note", () => {
    const session = run();
    session.step([openLow]);
    session.step([openLow]);
    const ambiguous = row({ ...openLow, state: "ambiguous", score: 0.9 });
    session.step([ambiguous]);
    session.step([ambiguous]);
    expect(ons(session.events)).toHaveLength(1);
    const slot = session.tracker.snapshot().find((item) => item.string === 6);
    expect(slot?.phase).toBe("active");
    expect(slot?.provisional).toBe(true);
  });

  it("clears the old string when the same pitch moves, without confirming both", () => {
    const session = run();
    session.step([openLow]);
    session.step([openLow]);
    const moved = row({ p: 2, string: 5 as StringNumber, fret: 5, midi: 40, activation: 1, score: 0.9 });
    session.step([moved]);
    expect(session.events.some((event) => event.type === "note_off" && event.note.endReason === "reassign")).toBe(true);
    const live = ons(session.events).length - session.events.filter((event) => event.type === "note_off").length;
    expect(live).toBe(0);
    expect(session.tracker.snapshot().find((item) => item.string === 6)?.phase).toBe("idle");
  });

  it("does not treat one dropped frame as a release", () => {
    const session = run();
    session.step([openLow]);
    session.step([openLow]);
    session.step([], 30, true);
    expect(session.events.some((event) => event.type === "note_off")).toBe(false);
    expect(session.tracker.snapshot().find((item) => item.string === 6)?.phase).toBe("active");
  });

  it("ends a note after the gap grace without counting it as a musical release", () => {
    const session = run();
    session.step([openLow]);
    session.step([openLow]);
    session.step([], 30, true);
    session.step([], 40, true);
    const off = session.events.find((event) => event.type === "note_off");
    expect(off?.type === "note_off" && off.note.endReason).toBe("gap");
  });

  it("keeps an unknown margin unverified while still reporting the pitch", () => {
    const session = run();
    const unknown = row({ ...openLow, marginKnown: false });
    session.step([unknown]);
    session.step([unknown]);
    const opened = ons(session.events);
    expect(opened).toHaveLength(1);
    const note = opened[0]?.type === "note_on" ? opened[0].note : undefined;
    expect(note?.positionStatus).toBe("unverified");
    expect(note?.position).toBeUndefined();
    expect(note?.pitchMidi).toBe(openLow.midi);
  });

  it("does not switch when the incumbent was not refitted", () => {
    const session = run();
    session.step([openLow]);
    session.step([openLow]);
    session.step([strong]);
    session.step([strong]);
    session.step([strong]);
    expect(ons(session.events)).toHaveLength(1);
    expect(session.tracker.snapshot().find((item) => item.string === 6)?.fret).toBe(0);
  });

  it("keeps an ambiguous challenger from releasing or replacing the note", () => {
    const session = run();
    session.step([openLow]);
    session.step([openLow]);
    const ambiguous = row({ p: 1, string: 6 as StringNumber, fret: 2, midi: 42, state: "ambiguous", score: 0.9 });
    session.step([ambiguous]);
    session.step([ambiguous]);
    session.step([ambiguous]);
    expect(session.events.some((event) => event.type === "note_off")).toBe(false);
    const slot = session.tracker.snapshot().find((item) => item.string === 6);
    expect(slot?.fret).toBe(0);
    expect(slot?.provisional).toBe(true);
  });

  it("releases after a sustained gate", () => {
    const gated = run();
    gated.step([openLow], 0);
    gated.step([openLow], 10);
    for (const timeMs of [20, 30, 40]) {
      gated.tracker.step(
        { frameIndex: timeMs, timeMs, gapBefore: false, decode: decoded([openLow], { gated: true }) },
        (event) => gated.events.push(event),
      );
    }
    expect(gated.events.some((event) => event.type === "note_off" && event.note.endReason === "release")).toBe(true);
  });

  it("emits nothing when tracking is reset", () => {
    const session = run();
    session.step([openLow]);
    session.step([openLow]);
    const before = session.events.length;
    session.tracker.reset();
    expect(session.events).toHaveLength(before);
    expect(session.events.some((event) => event.type === "detector_discontinuity")).toBe(false);
  });

  it("releases after the low-evidence confirmation and times the end at the last supported frame", () => {
    const session = run();
    session.step([openLow], 0);
    session.step([openLow], 10);
    session.step([], 20);
    session.step([], 30);
    session.step([], 40);
    const off = session.events.find((event) => event.type === "note_off");
    expect(off?.type === "note_off" && off.note.endMs).toBe(10);
  });
});
