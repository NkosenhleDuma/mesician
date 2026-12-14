import type { AudioCaptureWorklet } from "@/lib/audio/audio-capture-worklet";
import { hzToMidi } from "@/lib/scoring/pitch";
import { detectPitchHz } from "@/lib/tuner/continuous-pitch";

import type { NoteOnEvent } from "./types";

export type MonoPitchFallbackOptions = {
  /** Default 50. */
  pollMs?: number;
  /** Default 2048. */
  windowSamples?: number;
  /** Default 0.01. Frames quieter than this are silence. */
  rmsGate?: number;
  /** Default 0.8. YIN confidence is `1 - cmndf`. */
  minConfidence?: number;
  /** Default 2. The same MIDI must hold for this many polls before a note-on. */
  stablePolls?: number;
  /**
   * Default 0.5. After a note, RMS must fall below this fraction of that note's peak,
   * or the pitch must change, before another note-on.
   */
  rearmDropRatio?: number;
};

function pcmRms(buf: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
  return Math.sqrt(sum / buf.length);
}

/**
 * Monophonic note-on detector for the note game while Basic Pitch is loading or unavailable.
 * One in-flight PCM read at a time. A sustained pitch emits once until it decays or changes.
 */
export class MonoPitchFallbackDetector {
  private timer: number | null = null;
  private inFlight = false;
  private armed = true;
  private candidateMidi: number | null = null;
  private candidateCount = 0;
  private peakRms = 0;

  private readonly pollMs: number;
  private readonly windowSamples: number;
  private readonly rmsGate: number;
  private readonly minConfidence: number;
  private readonly stablePolls: number;
  private readonly rearmDropRatio: number;

  running = false;
  lastRms = 0;
  /** Successful `pcmTail` replies since this detector was created. */
  pcmReplies = 0;
  /** MIDI of the note currently held, or null when armed for a new onset. */
  heldMidi: number | null = null;
  /** YIN confidence of `heldMidi`. Zero when nothing is held. */
  heldScore = 0;

  constructor(
    private readonly capture: AudioCaptureWorklet,
    private readonly onNote: (ev: NoteOnEvent) => void,
    opts?: MonoPitchFallbackOptions,
  ) {
    this.pollMs = opts?.pollMs ?? 50;
    this.windowSamples = opts?.windowSamples ?? 2048;
    this.rmsGate = opts?.rmsGate ?? 0.01;
    this.minConfidence = opts?.minConfidence ?? 0.8;
    this.stablePolls = opts?.stablePolls ?? 2;
    this.rearmDropRatio = opts?.rearmDropRatio ?? 0.5;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.timer = window.setInterval(() => {
      void this.poll();
    }, this.pollMs);
  }

  stop(): void {
    this.running = false;
    if (this.timer != null) {
      window.clearInterval(this.timer);
      this.timer = null;
    }
  }

  private async poll(): Promise<void> {
    if (!this.running || this.inFlight) return;
    this.inFlight = true;
    try {
      const tail = await this.capture.requestPcmTail(this.windowSamples, 400);
      if (!this.running) return;
      this.pcmReplies += 1;
      const rms = pcmRms(tail.pcm);
      this.lastRms = rms;
      this.consume(this.midiFrom(tail.pcm, tail.sampleRate, rms), rms);
    } catch {
      /* a timed-out or disconnected tail is non-fatal; the next poll retries */
    } finally {
      this.inFlight = false;
    }
  }

  private midiFrom(pcm: Float32Array, sampleRate: number, rms: number): { midi: number; confidence: number } | null {
    if (rms < this.rmsGate) return null;
    const pitch = detectPitchHz(pcm, sampleRate);
    if (!pitch || pitch.confidence < this.minConfidence) return null;
    const midi = Math.round(hzToMidi(pitch.hz));
    return Number.isFinite(midi) ? { midi, confidence: pitch.confidence } : null;
  }

  private consume(hit: { midi: number; confidence: number } | null, rms: number): void {
    if (!this.running) return;
    const midi = hit?.midi ?? null;

    if (!this.armed) {
      if (rms > this.peakRms) this.peakRms = rms;
      const dropped = this.peakRms > 0 && rms < this.rearmDropRatio * this.peakRms;
      const changed = midi != null && this.heldMidi != null && midi !== this.heldMidi;
      if (!dropped && !changed) return;
      this.armed = true;
      this.heldMidi = null;
      this.heldScore = 0;
      this.peakRms = 0;
      this.candidateMidi = null;
      this.candidateCount = 0;
    }

    if (midi == null) {
      this.candidateMidi = null;
      this.candidateCount = 0;
      return;
    }

    if (midi === this.candidateMidi) this.candidateCount += 1;
    else {
      this.candidateMidi = midi;
      this.candidateCount = 1;
    }

    if (this.candidateCount < this.stablePolls) return;

    this.onNote({ pitchMidi: midi, timeMs: Date.now(), velocity: 100 });
    this.armed = false;
    this.heldMidi = midi;
    this.heldScore = hit?.confidence ?? 0;
    this.peakRms = rms;
    this.candidateMidi = null;
    this.candidateCount = 0;
  }
}
