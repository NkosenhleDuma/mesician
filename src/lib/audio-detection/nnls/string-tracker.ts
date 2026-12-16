import type { DetectorEvent } from "@/lib/audio-detection/detector/detector";
import type { DecodeResult, SelectedPosition } from "@/lib/audio-detection/nnls/decoder";
import type { TrackerConfig } from "@/lib/audio-detection/shared/config";
import type { DetectorNote, Position, StringNumber } from "@/lib/audio-detection/shared/types";
import type { TrackerFrameInput } from "./tracker";

const ORDER: StringNumber[] = [6, 5, 4, 3, 2, 1];
const ONSET_MEMORY_MS = 2000;

type Phase = "idle" | "pending" | "active" | "releasing";

type Slot = {
  phase: Phase;
  fret: number | null;
  position: number | null;
  midi: number;
  activation: number;
  score: number;
  sustainShare?: number;
  pendingPosition: number | null;
  pendingFrames: number;
  lowFrames: number;
  noteId: string;
  startMs: number;
  lastEvidenceMs: number;
  localMin: number;
  provisional: boolean;
  /** Stays true through a silence or gate release. Ambiguous evidence clears it. */
  confirmed: boolean;
  attackBaseline?: number;
  attackOnsetMs?: number;
  attackUntilMs?: number;
};

export type TrackedString = {
  string: StringNumber;
  fret: number | null;
  phase: Phase;
  provisional: boolean;
  noteId?: string;
};

type ChordGroup = { firstStartMs: number; lastStartMs: number; noteIds: string[]; holdUntilMs: number };

function blankSlot(): Slot {
  return {
    phase: "idle",
    fret: null,
    position: null,
    midi: 0,
    activation: 0,
    score: 0,
    pendingPosition: null,
    pendingFrames: 0,
    lowFrames: 0,
    noteId: "",
    startMs: 0,
    lastEvidenceMs: 0,
    localMin: 0,
    provisional: false,
    confirmed: false,
  };
}

/**
 * One fret, or silence, per string. Confirmation counters reset on a dropped frame.
 * A discontinuity is emitted by the engine, not by this tracker.
 */
export class StringTracker {
  private cfg: TrackerConfig;
  private readonly now: () => number;
  private readonly idPrefix: string;
  private readonly slots = ORDER.map(() => blankSlot());
  private readonly onsets: Array<{ timeMs: number; flux: number }> = [];
  private noteCounter = 0;
  private chordCounter = 0;
  private previousMs: number | null = null;
  private chord: ChordGroup | null = null;
  private gapMisses = 0;

  constructor(cfg: TrackerConfig, opts: { now: () => number; idPrefix?: string }) {
    this.cfg = cfg;
    this.now = opts.now;
    this.idPrefix = opts.idPrefix ?? "n";
  }

  addOnset(timeMs: number, flux: number): void {
    this.onsets.push({ timeMs, flux });
    this.pruneOnsets(timeMs);
  }

  setConfig(cfg: TrackerConfig): void {
    this.cfg = cfg;
  }

  reset(): void {
    for (let index = 0; index < this.slots.length; index++) this.slots[index] = blankSlot();
    this.onsets.length = 0;
    this.noteCounter = 0;
    this.chordCounter = 0;
    this.previousMs = null;
    this.chord = null;
    this.gapMisses = 0;
  }

  snapshot(): TrackedString[] {
    return ORDER.map((string, index) => {
      const slot = this.slots[index];
      const row: TrackedString = {
        string,
        fret: slot.phase === "idle" ? null : slot.fret,
        phase: slot.phase,
        provisional: slot.provisional,
      };
      if (slot.noteId) row.noteId = slot.noteId;
      return row;
    });
  }

  step(frame: TrackerFrameInput, emit: (event: DetectorEvent) => void): void {
    if (frame.gapBefore) {
      this.gapMisses += 1;
      for (const slot of this.slots) {
        if (slot.phase === "pending") this.clearPending(slot);
        else slot.pendingFrames = 0;
      }
      if (this.gapMisses >= this.cfg.gapGraceFrames) {
        for (const slot of this.slots) {
          if (slot.phase === "active" || slot.phase === "releasing") {
            this.emitOff(slot, slot.lastEvidenceMs || frame.timeMs, "gap", emit);
            Object.assign(slot, blankSlot());
          }
        }
      }
      this.previousMs = frame.timeMs;
      this.closeChord(frame.timeMs, emit, false);
      return;
    }
    this.gapMisses = 0;

    const selected = new Map<StringNumber, SelectedPosition>();
    for (const row of frame.decode.selected) selected.set(row.string, row);
    this.releaseMovedPitches(selected, frame.timeMs, emit);

    for (let index = 0; index < ORDER.length; index++) {
      const string = ORDER[index];
      const slot = this.slots[index];
      const evidence = frame.decode.gated ? undefined : selected.get(string);
      this.advance(slot, evidence, frame.decode, frame.timeMs, emit);
    }
    this.previousMs = frame.timeMs;
    this.closeChord(frame.timeMs, emit, false);
    this.pruneOnsets(frame.timeMs);
  }

  finish(lastTimeMs: number, emit: (event: DetectorEvent) => void): void {
    for (const slot of this.slots) {
      if (slot.phase === "active" || slot.phase === "releasing") this.emitOff(slot, lastTimeMs, "stop", emit);
    }
    this.closeChord(lastTimeMs, emit, true);
    this.reset();
  }

  private releaseMovedPitches(
    selected: Map<StringNumber, SelectedPosition>,
    timeMs: number,
    emit: (event: DetectorEvent) => void,
  ): void {
    for (let index = 0; index < ORDER.length; index++) {
      const slot = this.slots[index];
      if (slot.phase !== "active" && slot.phase !== "releasing") continue;
      const here = selected.get(ORDER[index]);
      if (here && here.midi === slot.midi) continue;
      const moved = [...selected.values()].find((row) => row.midi === slot.midi && row.string !== ORDER[index]);
      if (!moved) continue;
      this.emitOff(slot, slot.lastEvidenceMs || timeMs, "reassign", emit);
      this.slots[index] = blankSlot();
    }
  }

  private advance(
    slot: Slot,
    evidence: SelectedPosition | undefined,
    decode: DecodeResult,
    timeMs: number,
    emit: (event: DetectorEvent) => void,
  ): void {
    if (decode.gated && (slot.phase === "active" || slot.phase === "releasing")) {
      slot.pendingFrames = 0;
      slot.pendingPosition = null;
      slot.phase = "releasing";
      slot.lowFrames += 1;
      if (slot.lowFrames >= this.cfg.offFrames) {
        this.emitOff(slot, slot.lastEvidenceMs || timeMs, "release", emit);
        Object.assign(slot, blankSlot());
      }
      return;
    }
    const same = evidence != null && slot.position === evidence.p && (slot.phase === "active" || slot.phase === "releasing");
    if (same && evidence && this.tryReattack(slot, evidence, timeMs, emit)) return;

    if (slot.phase === "active" || slot.phase === "releasing") {
      this.holdOrSwitch(slot, evidence, timeMs, emit);
      return;
    }

    const canVerify = evidence != null && evidence.state === "candidate" && evidence.marginKnown !== false && evidence.score >= this.cfg.enterScore;
    // A strong relative activation still reports the pitch when the fret comparison is unknown.
    const pitchOnly = evidence != null && !canVerify && evidence.rel >= this.cfg.enterScore * 0.6;
    if (!canVerify && !pitchOnly) {
      this.clearPending(slot);
      return;
    }
    if (!evidence) return;
    if (slot.pendingPosition === evidence.p) slot.pendingFrames += 1;
    else {
      slot.pendingPosition = evidence.p;
      slot.pendingFrames = 1;
    }
    this.remember(slot, evidence, timeMs, true);
    if (slot.pendingFrames < this.cfg.onFrames) return;
    if (canVerify) this.confirm(slot, evidence, timeMs, emit);
    else this.openUnverified(slot, evidence, timeMs, emit);
  }

  private holdOrSwitch(slot: Slot, evidence: SelectedPosition | undefined, timeMs: number, emit: (event: DetectorEvent) => void): void {
    if (evidence && evidence.state !== "candidate") {
      slot.pendingFrames = 0;
      slot.pendingPosition = null;
      slot.provisional = true;
      if (evidence.p === slot.position && evidence.score >= this.cfg.exitScore) {
        this.remember(slot, evidence, timeMs, false);
        slot.phase = "active";
        slot.lowFrames = 0;
        slot.provisional = true;
      }
      return;
    }

    const supported = evidence && evidence.p === slot.position && evidence.score >= this.cfg.exitScore;
    if (supported && evidence) {
      this.remember(slot, evidence, timeMs, false);
      slot.phase = "active";
      slot.lowFrames = 0;
      slot.pendingFrames = 0;
      slot.pendingPosition = null;
      slot.provisional = evidence.state !== "candidate";
      slot.localMin = Math.min(slot.localMin, evidence.activation);
      return;
    }

    if (evidence && evidence.p !== slot.position && evidence.state === "candidate") {
      const comparison = evidence.switchEvidence;
      const ahead =
        comparison?.known === true &&
        comparison.challengerActivation >= comparison.incumbentActivation * (1 + this.cfg.switchAdvantage);
      if (slot.pendingPosition === evidence.p && ahead) slot.pendingFrames += 1;
      else {
        slot.pendingPosition = evidence.p;
        slot.pendingFrames = ahead ? 1 : 0;
      }
      const onset = this.onsetIn((this.previousMs ?? timeMs) - this.cfg.onsetWindowMs, timeMs);
      const needed = onset != null ? this.cfg.onsetSwitchFrames : this.cfg.switchFrames;
      slot.provisional = true;
      if (ahead && slot.pendingFrames >= needed) {
        this.emitOff(slot, slot.lastEvidenceMs || timeMs, "release", emit);
        this.confirm(slot, evidence, timeMs, emit);
      }
      return;
    }

    slot.pendingFrames = 0;
    slot.pendingPosition = null;
    slot.phase = "releasing";
    slot.lowFrames += 1;
    if (slot.lowFrames >= this.cfg.offFrames) {
      this.emitOff(slot, slot.lastEvidenceMs || timeMs, "release", emit);
      const next = blankSlot();
      Object.assign(slot, next);
    }
  }

  private openUnverified(slot: Slot, evidence: SelectedPosition, timeMs: number, emit: (event: DetectorEvent) => void): void {
    this.remember(slot, evidence, timeMs, true);
    slot.phase = "active";
    slot.provisional = true;
    slot.confirmed = false;
    slot.lowFrames = 0;
    slot.pendingFrames = 0;
    slot.pendingPosition = null;
    slot.noteId = this.idPrefix + (++this.noteCounter);
    slot.localMin = evidence.activation;
    slot.startMs = this.onsetStart(timeMs);
    emit({ type: "note_on", note: this.makeNote(slot) });
  }

  private confirm(slot: Slot, evidence: SelectedPosition, timeMs: number, emit: (event: DetectorEvent) => void): void {
    this.remember(slot, evidence, timeMs, true);
    slot.phase = "active";
    slot.provisional = false;
    slot.confirmed = true;
    slot.lowFrames = 0;
    slot.pendingFrames = 0;
    slot.pendingPosition = null;
    slot.noteId = this.idPrefix + (++this.noteCounter);
    slot.localMin = evidence.activation;
    slot.startMs = this.onsetStart(timeMs);
    const note = this.makeNote(slot);
    emit({ type: "note_on", note });
    this.considerChord(note, timeMs, emit);
  }

  private tryReattack(slot: Slot, evidence: SelectedPosition, timeMs: number, emit: (event: DetectorEvent) => void): boolean {
    if (this.previousMs === null || !(slot.localMin > 0)) return false;
    const onset = this.onsetIn(this.previousMs, timeMs);
    if (onset !== null && onset > slot.startMs) {
      slot.attackOnsetMs = onset;
      slot.attackBaseline = slot.activation;
      slot.attackUntilMs = timeMs + this.cfg.onsetBackdateMs;
    }
    const armed = slot.attackOnsetMs;
    const baseline = slot.attackBaseline;
    if (armed === undefined || baseline === undefined || !(baseline > 0)) return false;
    if (timeMs > (slot.attackUntilMs ?? timeMs)) {
      slot.attackOnsetMs = undefined;
      slot.attackBaseline = undefined;
      return false;
    }
    if (evidence.activation < this.cfg.reattackRatio * baseline) return false;
    if (evidence.activation < this.cfg.reattackRatio * slot.localMin) return false;
    this.emitOff(slot, armed, "reattack", emit);
    slot.attackOnsetMs = undefined;
    slot.attackBaseline = undefined;
    this.remember(slot, evidence, timeMs, false);
    slot.noteId = this.idPrefix + (++this.noteCounter);
    slot.startMs = armed;
    slot.localMin = evidence.activation;
    slot.phase = "active";
    slot.provisional = false;
    slot.confirmed = true;
    slot.lowFrames = 0;
    const note = this.makeNote(slot);
    emit({ type: "note_on", note });
    this.considerChord(note, timeMs, emit);
    return true;
  }

  private remember(slot: Slot, evidence: SelectedPosition, timeMs: number, fresh: boolean): void {
    slot.position = evidence.p;
    slot.fret = evidence.fret;
    slot.midi = evidence.midi;
    slot.activation = evidence.activation;
    slot.score = evidence.score;
    slot.sustainShare = evidence.sustainShare;
    slot.lastEvidenceMs = timeMs;
    if (fresh) slot.provisional = false;
  }

  private clearPending(slot: Slot): void {
    slot.phase = "idle";
    slot.pendingPosition = null;
    slot.pendingFrames = 0;
    slot.fret = null;
    slot.position = null;
  }

  private makeNote(slot: Slot, endMs?: number, endReason?: DetectorNote["endReason"]): DetectorNote {
    const verified = slot.confirmed;
    const note: DetectorNote = {
      id: slot.noteId,
      pitchMidi: slot.midi,
      startMs: slot.startMs,
      source: "nnls",
      positionStatus: verified ? "verified" : "unverified",
      amplitude: slot.activation,
      matchScore: slot.score,
      scoreKind: "heuristic",
      emittedAtMs: this.now(),
      provisional: !verified,
    };
    if (slot.sustainShare !== undefined) note.sustainShare = slot.sustainShare;
    if (endMs !== undefined) note.endMs = endMs;
    if (endReason) note.endReason = endReason;
    if (verified && slot.fret != null) {
      const position: Position = { string: this.stringOf(slot), fret: slot.fret, pitchMidi: slot.midi };
      note.position = position;
    }
    return note;
  }

  private stringOf(slot: Slot): StringNumber {
    const index = this.slots.indexOf(slot);
    return ORDER[index] ?? 6;
  }

  private emitOff(slot: Slot, endMs: number, endReason: NonNullable<DetectorNote["endReason"]>, emit: (event: DetectorEvent) => void): void {
    if (!slot.noteId) return;
    emit({ type: "note_off", note: this.makeNote(slot, endMs, endReason) });
  }

  private onsetStart(timeMs: number): number {
    const earliest = timeMs - this.cfg.onsetBackdateMs;
    let best: number | null = null;
    for (const onset of this.onsets) {
      if (onset.timeMs < earliest || onset.timeMs > timeMs) continue;
      if (best === null || onset.timeMs > best) best = onset.timeMs;
    }
    return best ?? timeMs;
  }

  private onsetIn(previousMs: number, timeMs: number): number | null {
    let best: number | null = null;
    for (const onset of this.onsets) {
      if (onset.timeMs <= previousMs || onset.timeMs > timeMs) continue;
      if (best === null || onset.timeMs > best) best = onset.timeMs;
    }
    return best;
  }

  private considerChord(note: DetectorNote, timeMs: number, emit: (event: DetectorEvent) => void): void {
    const group = this.chord;
    if (!group || note.startMs - group.firstStartMs > this.cfg.strumWindowMs) {
      this.closeChord(timeMs, emit, true);
      this.chord = {
        firstStartMs: note.startMs,
        lastStartMs: note.startMs,
        noteIds: [note.id],
        holdUntilMs: note.startMs + this.cfg.strumWindowMs,
      };
      return;
    }
    group.noteIds.push(note.id);
    if (note.startMs > group.lastStartMs) group.lastStartMs = note.startMs;
  }

  private closeChord(timeMs: number, emit: (event: DetectorEvent) => void, replacing: boolean): void {
    const group = this.chord;
    if (!group) return;
    if (timeMs <= group.holdUntilMs && !replacing) return;
    this.chord = null;
    if (group.noteIds.length < 2) return;
    this.chordCounter += 1;
    emit({
      type: "chord",
      chord: {
        id: `c${this.chordCounter}`,
        noteIds: [...group.noteIds],
        startMs: group.firstStartMs,
        spreadMs: group.lastStartMs - group.firstStartMs,
        emittedAtMs: this.now(),
      },
    });
  }

  private pruneOnsets(timeMs: number): void {
    const cutoff = timeMs - ONSET_MEMORY_MS;
    while (this.onsets.length > 0 && this.onsets[0].timeMs < cutoff) this.onsets.shift();
  }
}
