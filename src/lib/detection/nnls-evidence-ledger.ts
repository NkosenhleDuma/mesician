import { featureFingerprint } from "@/lib/audio-detection/shared/fingerprint";
import { DEFAULT_DETECTOR_CONFIG } from "@/lib/audio-detection/shared/config";
import type { ProfileRepository } from "@/lib/audio-detection/profiles/repository";
import { NnlsDetector } from "@/lib/audio-detection/detector/nnls-detector";
import { DetectorError } from "@/lib/audio-detection/detector/detector";
import type { DetectorNote, PositionStatus } from "@/lib/audio-detection/shared/types";
import {
  cosineTail,
  displayedMatchScore,
  medianEnvelopesByPosition,
  sustainDisplayFactor,
} from "@/lib/audio-detection/nnls/sustain-display";
import { loadPitchDetectionConfig } from "@/config/pitchDetection.config";

export type NnlsDebugNote = {
  midi: number;
  score: number;
  positionStatus: PositionStatus;
  /** Set only when the position is verified. */
  string?: number;
  fret?: number;
};

export type EvidenceNote = {
  pitchMidi: number;
  mergedStartMs: number;
  mergedEndMs: number;
  maxAmplitude: number;
  confidenceEma: number;
  position?: { string: number; fret: number };
};

/** What practice and the note game already poll. */
export interface PitchEvidenceSource {
  snapshotActiveNotes(): EvidenceNote[];
  midisEvidenceAt(anchorCtxMs: number): Set<number>;
}

const RMS_RING = 24;

/**
 * Turns NNLS note events into the polled evidence API used by practice and note selection.
 * `confidenceEma` is the display score: spectral match score, nudged only when a sustain
 * envelope exists. Tracker gates stay inside the detector.
 */
export class NnlsEvidenceLedger implements PitchEvidenceSource {
  private detector: NnlsDetector | null = null;
  private readonly open = new Map<string, DetectorNote>();
  private readonly rmsRing: number[] = [];
  private lastTimeMs = 0;
  private envelopes = new Map<string, Float32Array>();
  private readonly offs: Array<() => void> = [];

  constructor(
    private readonly opts: {
      ctx: AudioContext;
      stream: MediaStream;
      repo: ProfileRepository;
    },
  ) {}

  async start(profileId: string | null): Promise<{ ok: true } | { ok: false; reason: string }> {
    this.dispose();
    if (!profileId) return { ok: false, reason: "Choose an NNLS profile in Settings." };
    const profile = await this.opts.repo.getProfile(profileId);
    if (!profile) return { ok: false, reason: "That NNLS profile is no longer on this device." };
    const fingerprint = await featureFingerprint(DEFAULT_DETECTOR_CONFIG.feature);
    const dictionary = await this.opts.repo.getDictionary(profileId, fingerprint);
    if (!dictionary) {
      return { ok: false, reason: "That profile has no dictionary for the current detector features." };
    }
    try {
      const plucks = await this.opts.repo.listPlucks(profileId);
      this.envelopes = medianEnvelopesByPosition(plucks);
    } catch {
      this.envelopes = new Map();
    }

    const detector = new NnlsDetector({
      ctx: this.opts.ctx,
      stream: this.opts.stream,
      channel: "mix",
      repo: this.opts.repo,
    });
    this.detector = detector;
    try {
      await detector.init();
      this.offs.push(detector.on("note_on", (note) => this.open.set(note.id, note)));
      this.offs.push(detector.on("note_update", (note) => this.open.set(note.id, note)));
      this.offs.push(detector.on("note_off", (note) => this.open.delete(note.id)));
      this.offs.push(
        detector.on("frame", (frame) => {
          this.lastTimeMs = frame.timeMs;
          this.rmsRing.push(frame.rms);
          if (this.rmsRing.length > RMS_RING) this.rmsRing.shift();
        }),
      );
      detector.subscribeFrames({ summaries: true, positionActivations: false });
      await detector.loadProfile(profileId);
      detector.start();
      return { ok: true };
    } catch (err) {
      this.dispose();
      if (err instanceof DetectorError && err.code === "no-dictionary") {
        return { ok: false, reason: "That profile has no dictionary for the current detector features." };
      }
      const message = err instanceof Error ? err.message : "NNLS did not start.";
      return { ok: false, reason: message };
    }
  }

  stop(): void {
    this.detector?.stop();
    this.open.clear();
    this.rmsRing.length = 0;
  }

  startLive(): void {
    this.detector?.start();
  }

  snapshotActiveNotes(): EvidenceNote[] {
    const now = this.lastTimeMs;
    const notes: EvidenceNote[] = [];
    for (const note of this.open.values()) {
      const row: EvidenceNote = {
        pitchMidi: Math.round(note.pitchMidi),
        mergedStartMs: note.startMs,
        mergedEndMs: now,
        maxAmplitude: note.amplitude ?? 0,
        confidenceEma: this.displayScore(note, now),
      };
      if (note.position) row.position = { string: note.position.string, fret: note.position.fret };
      notes.push(row);
    }
    notes.sort((a, b) => b.confidenceEma - a.confidenceEma || a.pitchMidi - b.pitchMidi);
    return notes;
  }

  /** Notes overlapping an onset, for the practice debug trace. */
  snapshotDebugNotes(anchorCtxMs: number): NnlsDebugNote[] {
    const hw = loadPitchDetectionConfig().bpPitchEvidenceWindowMs;
    const now = this.lastTimeMs;
    const notes: NnlsDebugNote[] = [];
    for (const note of this.open.values()) {
      const end = note.endMs ?? now;
      if (!(anchorCtxMs + hw >= note.startMs && anchorCtxMs - hw <= end)) continue;
      const row: NnlsDebugNote = {
        midi: Math.round(note.pitchMidi),
        score: this.displayScore(note, now),
        positionStatus: note.positionStatus,
      };
      if (note.positionStatus === "verified" && note.position) {
        row.string = note.position.string;
        row.fret = note.position.fret;
      }
      notes.push(row);
    }
    notes.sort((a, b) => b.score - a.score || a.midi - b.midi);
    return notes;
  }

  private displayScore(note: DetectorNote, now: number): number {
    const key = note.position ? `${note.position.string}:${note.position.fret}` : null;
    const envelope = key ? this.envelopes.get(key) : undefined;
    const similarity = envelope && envelope.length > 0 ? cosineTail(this.rmsRing, envelope) : null;
    const factor = sustainDisplayFactor({
      ageMs: now - note.startMs,
      sustainShare: note.sustainShare ?? null,
      envelopeSimilarity: similarity,
    });
    return displayedMatchScore(note.matchScore ?? 0, factor);
  }

  midisEvidenceAt(anchorCtxMs: number): Set<number> {
    const hw = loadPitchDetectionConfig().bpPitchEvidenceWindowMs;
    const midis = new Set<number>();
    for (const note of this.open.values()) {
      const end = note.endMs ?? this.lastTimeMs;
      if (anchorCtxMs + hw >= note.startMs && anchorCtxMs - hw <= end) {
        midis.add(Math.round(note.pitchMidi));
      }
    }
    return midis;
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.open.clear();
    this.rmsRing.length = 0;
    this.detector?.dispose();
    this.detector = null;
  }
}
