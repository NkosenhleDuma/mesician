import type { DetectorEvent } from "@/lib/audio-detection/detector/detector";
import type { DecodeResult, SelectedPosition } from "@/lib/audio-detection/nnls/decoder";
import type { TrackerConfig } from "@/lib/audio-detection/shared/config";
import type { DetectorNote, Position, PositionEvidence, PositionState } from "@/lib/audio-detection/shared/types";
import { positionKey } from "@/lib/audio-detection/shared/tuning";

export interface TrackerFrameInput {
  frameIndex: number;
  timeMs: number;
  gapBefore: boolean;
  decode: DecodeResult;
}

type Phase = "candidate" | "confirmed" | "releasing";

type Feed = {
  score: number;
  activation: number;
  midi: number;
  verified: boolean;
  position?: Position;
  alternatives?: PositionEvidence[];
  resolveTo?: Position;
  sustainShare?: number;
};

type Entity = {
  key: string;
  phase: Phase;
  midi: number;
  verified: boolean;
  position?: Position;
  alternatives?: PositionEvidence[];
  count: number;
  lowCount: number;
  firstCandidateMs: number;
  firstBelowMs: number;
  startMs: number;
  activation: number;
  matchScore: number;
  sustainShare?: number;
  noteId: string;
  localMin: number;
  /** Pre-onset activation, kept until the new pluck has entered the analysis window. */
  attackBaseline?: number;
  attackOnsetMs?: number;
  attackUntilMs?: number;
  gapPending: boolean;
  gapMisses: number;
  lastObservedMs: number;
  resolveCount: number;
  resolveTo?: Position;
};

type ChordGroup = { firstStartMs: number; lastStartMs: number; noteIds: string[]; holdUntilMs: number };

const ONSET_MEMORY_MS = 2000;

/**
 * Hysteresis, onset backdating, re-attack, gaps, pitch-only resolution, and chords.
 * Ids come from a counter. `now` supplies `emittedAtMs`.
 */
export class NoteTracker {
  private cfg: TrackerConfig;
  private readonly now: () => number;
  private readonly idPrefix: string;
  private readonly entities = new Map<string, Entity>();
  private readonly onsets: Array<{ timeMs: number; flux: number }> = [];
  private noteCounter = 0;
  private chordCounter = 0;
  private previousMs: number | null = null;
  private chord: ChordGroup | null = null;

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
    this.entities.clear();
    this.onsets.length = 0;
    this.noteCounter = 0;
    this.chordCounter = 0;
    this.previousMs = null;
    this.chord = null;
  }

  step(frame: TrackerFrameInput, emit: (event: DetectorEvent) => void): void {
    if (frame.gapBefore) {
      this.freezeForGap(frame.timeMs);
      this.previousMs = frame.timeMs;
      this.closeChord(frame.timeMs, emit, false);
      return;
    }

    const feeds = this.collectFeeds(frame.decode);
    const consumed = new Set<string>();
    for (const entity of [...this.entities.values()]) {
      this.advance(entity, feeds.get(entity.key), frame.timeMs, emit, consumed);
    }
    for (const [key, feed] of feeds) {
      if (consumed.has(key) || this.entities.has(key)) continue;
      if (feed.score >= this.cfg.enterScore) this.spawn(key, feed, frame.timeMs, emit);
    }
    this.previousMs = frame.timeMs;
    this.closeChord(frame.timeMs, emit, false);
    this.pruneOnsets(frame.timeMs);
  }

  finish(lastTimeMs: number, emit: (event: DetectorEvent) => void): void {
    for (const entity of [...this.entities.values()]) {
      if (entity.phase === "candidate") continue;
      this.emitOff(entity, lastTimeMs, "stop", emit);
    }
    this.entities.clear();
    this.closeChord(lastTimeMs, emit, true);
    this.previousMs = null;
  }

  private freezeForGap(timeMs: number): void {
    for (const [key, entity] of [...this.entities]) {
      if (entity.phase === "candidate") {
        this.entities.delete(key);
        continue;
      }
      if (!entity.gapPending) entity.lastObservedMs = this.previousMs ?? timeMs;
      entity.gapPending = true;
      entity.gapMisses = 0;
    }
  }

  private collectFeeds(decode: DecodeResult): Map<string, Feed> {
    const feeds = new Map<string, Feed>();
    const put = (key: string, feed: Feed): void => {
      const prev = feeds.get(key);
      if (!prev || feed.score >= prev.score) feeds.set(key, feed);
    };

    for (const sel of decode.selected) {
      const pos = decode.positionAt(sel.p);
      const position: Position = { string: pos.string, fret: pos.fret, pitchMidi: pos.midi };
      const key = positionKey(position);
      const sustainShare = pos.sustainShare;
      const tagged = (feed: Omit<Feed, "sustainShare">): Feed =>
        sustainShare === undefined ? feed : { ...feed, sustainShare };
      const pitchKey = `m:${pos.midi}`;
      const pitchScore = decode.pitches.find((pitch) => pitch.midi === pos.midi)?.pitchScore ?? sel.score;
      const existing = this.entities.get(key);
      const held = existing !== undefined && existing.phase !== "candidate";

      if (held && decode.gated) {
        put(key, tagged({
          score: pitchScore,
          activation: pos.activation,
          midi: pos.midi,
          verified: true,
          position: existing?.position ?? position,
        }));
        continue;
      }

      if (!decode.gated && sel.state === "candidate") {
        const verified = this.verifiedSelections(decode, pos.midi);
        const pitchEntity = this.entities.get(pitchKey);
        if (!held && pitchEntity && pitchEntity.phase === "confirmed" && verified.length === 1 && verified[0].p === sel.p) {
          put(pitchKey, tagged({
            score: sel.score,
            activation: pos.activation,
            midi: pos.midi,
            verified: false,
            alternatives: pitchEntity.alternatives,
            resolveTo: position,
          }));
        } else {
          put(key, tagged({
            score: sel.score,
            activation: pos.activation,
            midi: pos.midi,
            verified: true,
            position,
          }));
        }
      } else if (!decode.gated && sel.state === "ambiguous" && held) {
        put(key, tagged({
          score: sel.score,
          activation: pos.activation,
          midi: pos.midi,
          verified: true,
          position: existing?.position ?? position,
        }));
      } else {
        put(pitchKey, tagged({
          score: pitchScore,
          activation: pos.activation,
          midi: pos.midi,
          verified: false,
          alternatives: this.pitchAlternatives(decode, sel),
        }));
      }
    }
    for (const [key, feed] of [...feeds]) {
      if (!key.startsWith("m:") || feed.resolveTo) continue;
      let covered = false;
      for (const [otherKey, other] of feeds) {
        if (otherKey.startsWith("m:") || other.midi !== feed.midi || !other.verified) continue;
        covered = true;
      }
      if (covered) feeds.delete(key);
    }
    return feeds;
  }

  private verifiedSelections(decode: DecodeResult, midi: number): SelectedPosition[] {
    if (decode.gated) return [];
    const out: SelectedPosition[] = [];
    for (const sel of decode.selected) {
      if (sel.state !== "candidate") continue;
      if (decode.positionAt(sel.p).midi === midi) out.push(sel);
    }
    return out;
  }

  private pitchAlternatives(decode: DecodeResult, sel: SelectedPosition): PositionEvidence[] {
    const list = [this.evidence(decode, sel.p, "ambiguous", sel.reason)];
    for (const q of sel.alternatives) {
      if (q === sel.p) continue;
      list.push(this.evidence(decode, q, "ambiguous", sel.reason));
    }
    return list;
  }

  private evidence(decode: DecodeResult, p: number, state: PositionState, reason?: string): PositionEvidence {
    const pos = decode.positionAt(p);
    const row: PositionEvidence = {
      string: pos.string,
      fret: pos.fret,
      pitchMidi: pos.midi,
      activation: pos.activation,
      relActivation: pos.rel,
      matchScore: pos.score,
      margin: pos.margin,
      state,
    };
    if (reason) row.reason = reason;
    return row;
  }

  private spawn(key: string, feed: Feed, timeMs: number, emit: (event: DetectorEvent) => void): void {
    const entity: Entity = {
      key,
      phase: "candidate",
      midi: feed.midi,
      verified: feed.verified,
      position: feed.position ? { ...feed.position } : undefined,
      alternatives: feed.alternatives,
      count: 1,
      lowCount: 0,
      firstCandidateMs: timeMs,
      firstBelowMs: timeMs,
      startMs: timeMs,
      activation: feed.activation,
      matchScore: feed.score,
      sustainShare: feed.sustainShare,
      noteId: "",
      localMin: feed.activation,
      gapPending: false,
      gapMisses: 0,
      lastObservedMs: timeMs,
      resolveCount: 0,
    };
    this.entities.set(key, entity);
    if (entity.count >= this.cfg.onFrames) this.confirm(entity, timeMs, emit);
  }

  private advance(
    entity: Entity,
    feed: Feed | undefined,
    timeMs: number,
    emit: (event: DetectorEvent) => void,
    consumed: Set<string>,
  ): void {
    if (!this.entities.has(entity.key)) return;

    if (entity.gapPending) {
      const score = feed?.score ?? 0;
      if (score >= this.cfg.exitScore && feed) {
        entity.gapPending = false;
        entity.gapMisses = 0;
      } else {
        entity.gapMisses += 1;
        if (entity.gapMisses >= this.cfg.gapGraceFrames) {
          this.emitOff(entity, entity.lastObservedMs, "gap", emit);
          this.entities.delete(entity.key);
        }
        return;
      }
    }

    const score = feed?.score ?? 0;
    if (entity.phase === "candidate") {
      if (!feed || score < this.cfg.enterScore) {
        this.entities.delete(entity.key);
        return;
      }
      this.applyFeed(entity, feed);
      entity.count += 1;
      if (entity.count >= this.cfg.onFrames) this.confirm(entity, timeMs, emit);
      return;
    }

    if (feed?.resolveTo && entity.phase === "confirmed" && !entity.verified) {
      entity.resolveCount += 1;
      entity.resolveTo = feed.resolveTo;
    } else {
      entity.resolveCount = 0;
      entity.resolveTo = undefined;
    }

    if (feed && entity.phase === "confirmed" && this.tryReattack(entity, feed, timeMs, emit)) return;

    if (feed) {
      if (entity.phase === "confirmed" || score >= this.cfg.exitScore) {
        entity.localMin = Math.min(entity.localMin, feed.activation);
      }
      this.applyFeed(entity, feed);
    }

    if (score < this.cfg.exitScore) {
      if (entity.phase === "confirmed") {
        entity.phase = "releasing";
        entity.firstBelowMs = timeMs;
        entity.lowCount = 1;
      } else {
        entity.lowCount += 1;
      }
      if (entity.lowCount >= this.cfg.offFrames) {
        this.emitOff(entity, entity.firstBelowMs, "release", emit);
        this.entities.delete(entity.key);
        return;
      }
    } else {
      entity.phase = "confirmed";
      entity.lowCount = 0;
    }

    if (
      entity.phase === "confirmed" &&
      entity.resolveTo &&
      entity.resolveCount >= this.cfg.onFrames
    ) {
      this.rekey(entity, emit, consumed);
    }
  }

  private tryReattack(entity: Entity, feed: Feed, timeMs: number, emit: (event: DetectorEvent) => void): boolean {
    if (this.previousMs === null || !(entity.localMin > 0)) return false;
    const onset = this.onsetIn(this.previousMs, timeMs);
    if (onset !== null && onset > entity.startMs) {
      entity.attackOnsetMs = onset;
      entity.attackBaseline = entity.activation;
      entity.attackUntilMs = timeMs + this.cfg.onsetBackdateMs;
    }
    const armed = entity.attackOnsetMs;
    const baseline = entity.attackBaseline;
    if (armed === undefined || baseline === undefined || !(baseline > 0)) return false;
    if (timeMs > (entity.attackUntilMs ?? timeMs)) {
      entity.attackOnsetMs = undefined;
      entity.attackBaseline = undefined;
      return false;
    }
    if (feed.activation < this.cfg.reattackRatio * baseline) return false;
    if (feed.activation < this.cfg.reattackRatio * entity.localMin) return false;
    entity.attackOnsetMs = undefined;
    entity.attackBaseline = undefined;
    this.emitOff(entity, armed, "reattack", emit);
    entity.noteId = this.idPrefix + (++this.noteCounter);
    entity.activation = feed.activation;
    entity.localMin = feed.activation;
    entity.matchScore = feed.score;
    if (feed.sustainShare !== undefined) entity.sustainShare = feed.sustainShare;
    entity.startMs = armed;
    entity.phase = "confirmed";
    entity.lowCount = 0;
    entity.verified = feed.verified || entity.verified;
    if (feed.position) entity.position = { ...feed.position };
    const note = this.makeNote(entity);
    emit({ type: "note_on", note });
    this.considerChord(note, timeMs, emit, Math.max(0, timeMs - entity.startMs));
    return true;
  }

  private confirm(entity: Entity, timeMs: number, emit: (event: DetectorEvent) => void): void {
    entity.phase = "confirmed";
    entity.noteId = this.idPrefix + (++this.noteCounter);
    entity.localMin = entity.activation;
    entity.lowCount = 0;
    entity.resolveCount = 0;
    entity.startMs = this.onsetStart(entity.firstCandidateMs);
    const note = this.makeNote(entity);
    emit({ type: "note_on", note });
    this.considerChord(note, timeMs, emit, Math.max(0, entity.firstCandidateMs - entity.startMs));
  }

  private rekey(entity: Entity, emit: (event: DetectorEvent) => void, consumed: Set<string>): void {
    const position = entity.resolveTo;
    if (!position) return;
    const nextKey = positionKey(position);
    consumed.add(entity.key);
    this.entities.delete(entity.key);
    entity.key = nextKey;
    entity.verified = true;
    entity.position = { ...position };
    entity.alternatives = undefined;
    entity.resolveCount = 0;
    entity.resolveTo = undefined;
    this.entities.set(nextKey, entity);
    emit({ type: "note_update", note: this.makeNote(entity) });
  }

  private applyFeed(entity: Entity, feed: Feed): void {
    entity.midi = feed.midi;
    entity.activation = feed.activation;
    entity.matchScore = feed.score;
    if (feed.sustainShare !== undefined) entity.sustainShare = feed.sustainShare;
    if (feed.verified) {
      entity.verified = true;
      if (feed.position) entity.position = { ...feed.position };
    }
    if (!entity.verified && feed.alternatives) entity.alternatives = feed.alternatives;
  }

  private makeNote(entity: Entity, endMs?: number, endReason?: DetectorNote["endReason"]): DetectorNote {
    const note: DetectorNote = {
      id: entity.noteId,
      pitchMidi: entity.midi,
      startMs: entity.startMs,
      source: "nnls",
      positionStatus: entity.verified ? "verified" : "unverified",
      amplitude: entity.activation,
      matchScore: entity.matchScore,
      scoreKind: "heuristic",
      emittedAtMs: this.now(),
    };
    if (entity.sustainShare !== undefined) note.sustainShare = entity.sustainShare;
    if (endMs !== undefined) note.endMs = endMs;
    if (endReason) note.endReason = endReason;
    if (entity.verified && entity.position) note.position = { ...entity.position };
    else if (entity.alternatives) note.alternatives = entity.alternatives.map((item) => ({ ...item }));
    return note;
  }

  private emitOff(
    entity: Entity,
    endMs: number,
    endReason: NonNullable<DetectorNote["endReason"]>,
    emit: (event: DetectorEvent) => void,
  ): void {
    emit({ type: "note_off", note: this.makeNote(entity, endMs, endReason) });
  }

  private onsetStart(firstCandidateMs: number): number {
    const earliest = firstCandidateMs - this.cfg.onsetBackdateMs;
    let best: number | null = null;
    for (const onset of this.onsets) {
      if (onset.timeMs < earliest || onset.timeMs > firstCandidateMs) continue;
      if (best === null || onset.timeMs > best) best = onset.timeMs;
    }
    return best ?? firstCandidateMs;
  }

  private onsetIn(previousMs: number, timeMs: number): number | null {
    let best: number | null = null;
    for (const onset of this.onsets) {
      if (onset.timeMs <= previousMs || onset.timeMs > timeMs) continue;
      if (best === null || onset.timeMs > best) best = onset.timeMs;
    }
    return best;
  }

  private considerChord(note: DetectorNote, timeMs: number, emit: (event: DetectorEvent) => void, backdateMs: number): void {
    const group = this.chord;
    if (!group || note.startMs - group.firstStartMs > this.cfg.strumWindowMs) {
      this.closeChord(timeMs, emit, true);
      this.chord = {
        firstStartMs: note.startMs,
        lastStartMs: note.startMs,
        noteIds: [note.id],
        holdUntilMs: note.startMs + this.cfg.strumWindowMs + backdateMs + this.cfg.onsetBackdateMs,
      };
      return;
    }
    group.noteIds.push(note.id);
    if (note.startMs > group.lastStartMs) group.lastStartMs = note.startMs;
  }

  private closeChord(timeMs: number, emit: (event: DetectorEvent) => void, replacing: boolean): void {
    const group = this.chord;
    if (!group) return;
    const ready = timeMs > group.holdUntilMs;
    if (!ready && !replacing) return;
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
