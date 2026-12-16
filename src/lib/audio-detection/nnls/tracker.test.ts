import { describe, expect, it } from "vitest";
import type { DetectorEvent, PitchHypothesis } from "@/lib/audio-detection/detector/detector";
import type { DecodeResult, PositionSnapshot, SelectedPosition } from "@/lib/audio-detection/nnls/decoder";
import { DEFAULT_TRACKER_CONFIG, type TrackerConfig } from "@/lib/audio-detection/shared/config";
import type { DetectorNote, StringNumber } from "@/lib/audio-detection/shared/types";
import { NoteTracker } from "./tracker";

type Row = {
  p: number;
  string: StringNumber;
  fret: number;
  midi: number;
  activation?: number;
  score?: number;
  state?: SelectedPosition["state"];
  alternatives?: number[];
  pitchScore?: number;
  /** False keeps the row available to `positionAt` without feeding the tracker. */
  selected?: boolean;
};

function snapshot(row: Row): PositionSnapshot {
  return {
    key: `${row.string}:${row.fret}`,
    string: row.string,
    fret: row.fret,
    midi: row.midi,
    activation: row.activation ?? 1,
    rel: 0.8,
    margin: 1,
    score: row.score ?? 0.8,
    state: row.state ?? "candidate",
  };
}

function frame(rows: Row[], opts?: { gated?: boolean }): DecodeResult {
  const active = rows.filter((row) => row.selected !== false);
  const byP = new Map(rows.map((row) => [row.p, snapshot(row)]));
  const selected: SelectedPosition[] = active.map((row) => ({
    p: row.p,
    key: `${row.string}:${row.fret}`,
    string: row.string,
    fret: row.fret,
    midi: row.midi,
    activation: row.activation ?? 1,
    rel: 0.8,
    margin: 1,
    refitDelta: null,
    score: row.score ?? 0.8,
    state: row.state ?? "candidate",
    alternatives: row.alternatives ?? [],
  }));
  const byMidi = new Map<number, PitchHypothesis>();
  for (const row of active) {
    const key = `${row.string}:${row.fret}`;
    const existing = byMidi.get(row.midi);
    const positions = existing ? existing.positions : [];
    if (!positions.includes(key)) positions.push(key);
    for (const alt of row.alternatives ?? []) {
      const other = rows.find((item) => item.p === alt);
      if (!other) continue;
      const altKey = `${other.string}:${other.fret}`;
      if (!positions.includes(altKey)) positions.push(altKey);
    }
    const candidates = active.filter(
      (item) => item.midi === row.midi && (item.state ?? "candidate") === "candidate" && !opts?.gated,
    );
    const pitchScore = Math.max(existing?.pitchScore ?? 0, row.pitchScore ?? row.score ?? 0.8);
    byMidi.set(row.midi, {
      midi: row.midi,
      pitchScore,
      positions,
      resolved: candidates.length === 1 ? `${candidates[0].string}:${candidates[0].fret}` : null,
    });
  }
  return {
    positionActivations: new Float32Array(rows.length),
    refitActivations: new Float32Array(rows.length),
    selectionByString: [null, null, null, null, null, null, null],
    hypotheses: [],
    removals: [],
    searchIncomplete: false,
    refitCount: 0,
    candidates: [],
    rejections: [],
    stringEvidence: ["silent", "silent", "silent", "silent", "silent", "silent", "silent"],
    selected,
    inspection: [],
    pitches: [...byMidi.values()],
    relativeResidual: 0,
    gated: opts?.gated ?? false,
    positionAt: (p) => {
      const row = byP.get(p);
      if (!row) throw new Error(`missing position ${p}`);
      return row;
    },
  };
}

function tracker(partial?: Partial<TrackerConfig>): { step: (time: number, rows: Row[], gap?: boolean) => void; events: DetectorEvent[]; finish: (time: number) => void; onset: (time: number) => void } {
  const events: DetectorEvent[] = [];
  const note = new NoteTracker({ ...DEFAULT_TRACKER_CONFIG, ...partial }, { now: () => 50 });
  return {
    events,
    onset: (time) => note.addOnset(time, 1),
    step: (time, rows, gap = false) => {
      note.step({ frameIndex: time, timeMs: time, gapBefore: gap, decode: frame(rows) }, (event) => events.push(event));
    },
    finish: (time) => note.finish(time, (event) => events.push(event)),
  };
}

function notes(events: DetectorEvent[], type: DetectorEvent["type"]): DetectorNote[] {
  return events.flatMap((event) => (event.type === type && event.type !== "chord" && event.type !== "detector_discontinuity" ? [event.note] : []));
}

const E4: Row = { p: 0, string: 1, fret: 0, midi: 64, score: 0.8, activation: 1 };
const B3: Row = { p: 1, string: 2, fret: 0, midi: 59, score: 0.8, activation: 1 };
const G3: Row = { p: 2, string: 3, fret: 0, midi: 55, score: 0.8, activation: 1 };

describe("note tracker", () => {
  it("confirms after onFrames and ignores a single blip", () => {
    const run = tracker();
    run.step(0, [E4]);
    run.step(10, [{ ...E4, score: 0 }]);
    expect(run.events).toHaveLength(0);

    const held = tracker();
    held.step(0, [E4]);
    held.step(10, [E4]);
    const on = notes(held.events, "note_on");
    expect(on).toHaveLength(1);
    expect(on[0]).toMatchObject({
      id: "n1",
      pitchMidi: 64,
      startMs: 0,
      source: "nnls",
      positionStatus: "verified",
      position: { string: 1, fret: 0, pitchMidi: 64 },
      scoreKind: "heuristic",
      emittedAtMs: 50,
    });
  });

  it("backdates startMs to the latest onset in the window", () => {
    const run = tracker();
    run.onset(50);
    run.step(100, [E4]);
    run.step(110, [E4]);
    expect(notes(run.events, "note_on")[0]?.startMs).toBe(50);
  });

  it("ends at the first frame below the exit score and can recover before that", () => {
    const run = tracker();
    run.step(0, [E4]);
    run.step(10, [E4]);
    run.step(20, [{ ...E4, score: 0.1 }]);
    run.step(30, [{ ...E4, score: 0.1 }]);
    run.step(40, [E4]);
    expect(notes(run.events, "note_off")).toHaveLength(0);
    run.step(50, [{ ...E4, score: 0.1 }]);
    run.step(60, [{ ...E4, score: 0.1 }]);
    run.step(70, [{ ...E4, score: 0.1 }]);
    expect(notes(run.events, "note_off")[0]).toMatchObject({ id: "n1", endMs: 50, endReason: "release" });
  });

  it("splits a re-attack into a note_off and a new note_on", () => {
    const run = tracker();
    run.step(0, [E4]);
    run.step(10, [E4]);
    run.step(20, [{ ...E4, activation: 0.4 }]);
    run.onset(25);
    run.step(30, [{ ...E4, activation: 0.8 }]);
    const offs = notes(run.events, "note_off");
    const ons = notes(run.events, "note_on");
    expect(offs.map((note) => note.endReason)).toEqual(["reattack"]);
    expect(offs[0]).toMatchObject({ id: "n1", endMs: 25 });
    expect(ons.map((note) => note.id)).toEqual(["n1", "n2"]);
    expect(ons[1]).toMatchObject({ startMs: 25, pitchMidi: 64 });
  });

  it("continues through a short gap and ends a gap that outlasts the grace window", () => {
    const healed = tracker();
    healed.step(0, [E4]);
    healed.step(10, [E4]);
    healed.step(100, [], true);
    healed.step(110, [E4]);
    expect(notes(healed.events, "note_off")).toHaveLength(0);

    const ended = tracker();
    ended.step(0, [E4]);
    ended.step(10, [E4]);
    ended.step(100, [], true);
    ended.step(110, []);
    ended.step(120, []);
    expect(notes(ended.events, "note_off")[0]).toMatchObject({ endMs: 10, endReason: "gap" });
  });

  it("finishes open notes with endReason stop", () => {
    const run = tracker();
    run.step(0, [E4]);
    run.step(10, [E4]);
    run.finish(80);
    expect(notes(run.events, "note_off")[0]).toMatchObject({ endMs: 80, endReason: "stop" });
  });

  it("resolves an unverified note in place and does not downgrade a verified one", () => {
    const resolved = tracker();
    const ambiguous: Row = { ...E4, state: "ambiguous", score: 0.2, pitchScore: 0.9, alternatives: [1] };
    const other: Row = { p: 1, string: 2, fret: 5, midi: 64, score: 0.2, state: "ambiguous", selected: false };
    resolved.step(0, [ambiguous, other]);
    resolved.step(10, [ambiguous, other]);
    resolved.step(20, [E4]);
    resolved.step(30, [E4]);
    const ons = notes(resolved.events, "note_on");
    const updates = notes(resolved.events, "note_update");
    expect(ons).toHaveLength(1);
    expect(ons[0]?.positionStatus).toBe("unverified");
    expect(ons[0]?.alternatives?.map((item) => `${item.string}:${item.fret}`).sort()).toEqual(["1:0", "2:5"]);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      id: ons[0]?.id,
      positionStatus: "verified",
      position: { string: 1, fret: 0, pitchMidi: 64 },
    });

    const held = tracker();
    held.step(0, [E4]);
    held.step(10, [E4]);
    held.step(20, [ambiguous, other]);
    held.step(30, [ambiguous, other]);
    expect(notes(held.events, "note_on")).toHaveLength(1);
    expect(notes(held.events, "note_on")[0]?.positionStatus).toBe("verified");
    expect(notes(held.events, "note_update")).toHaveLength(0);
    expect(notes(held.events, "note_off")).toHaveLength(0);
  });

  it("emits one chord for notes inside the strum window and none for notes 200 ms apart", () => {
    const chord = tracker();
    chord.step(0, [E4]);
    chord.step(10, [E4]);
    chord.step(40, [E4, B3]);
    chord.step(50, [E4, B3]);
    chord.step(80, [E4, B3, G3]);
    chord.step(90, [E4, B3, G3]);
    chord.step(130, [E4, B3, G3]);
    chord.step(250, [E4, B3, G3]);
    const chords = chord.events.filter((event) => event.type === "chord");
    expect(chords).toHaveLength(1);
    if (chords[0]?.type !== "chord") throw new Error("expected a chord");
    expect(chords[0].chord.noteIds).toHaveLength(3);
    expect(chords[0].chord.spreadMs).toBe(80);
    expect(chords[0].chord.id).toBe("c1");

    const apart = tracker();
    apart.step(0, [E4]);
    apart.step(10, [E4]);
    apart.step(200, [B3]);
    apart.step(210, [B3]);
    apart.step(400, []);
    expect(apart.events.filter((event) => event.type === "chord")).toHaveLength(0);
  });
});
