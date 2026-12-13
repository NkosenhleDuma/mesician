import { AudioCaptureWorklet, ensureAudioCaptureWorklet } from "@/lib/audio/audio-capture-worklet";
import { BasicPitchDetector } from "@/lib/detection/basic-pitch-detector";
import type { DetectorNote } from "@/lib/audio-detection/shared/types";
import type { DetectorEventMap, DetectorEventName, PitchDetectorEngine } from "./detector";
import { diffSnapshots, type TrackedPitch } from "./diff-snapshots";
import { TypedEmitter } from "./emitter";

/** Pitch-only comparison path. Does not change Basic Pitch itself. */
export class BasicPitchAdapter implements PitchDetectorEngine {
  readonly kind = "basicpitch";
  private readonly emitter = new TypedEmitter<DetectorEventMap>();
  private readonly pollMs: number;
  private capture: AudioCaptureWorklet | null = null;
  private detector: BasicPitchDetector | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private active = new Map<number, TrackedPitch>();
  private nextId = 1;
  private running = false;

  constructor(private readonly opts: { ctx: AudioContext; stream: MediaStream; pollMs?: number }) {
    this.pollMs = opts.pollMs ?? 50;
  }

  async init(): Promise<void> {
    await ensureAudioCaptureWorklet(this.opts.ctx);
    const capture = new AudioCaptureWorklet(this.opts.ctx);
    await capture.connect(this.opts.stream);
    const detector = new BasicPitchDetector(this.opts.ctx);
    detector.attachCapture(capture);
    await detector.init();
    this.capture = capture;
    this.detector = detector;
  }

  start(): void {
    if (this.running || !this.detector) return;
    this.running = true;
    this.detector.start();
    this.timer = setInterval(() => this.poll(), this.pollMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.running = false;
    this.emitStops();
    this.detector?.stop();
    this.capture?.disconnect();
  }

  dispose(): void {
    this.stop();
    this.detector?.dispose();
    this.detector = null;
    this.capture = null;
    this.emitter.clear();
  }

  setConfig(partial: Record<string, unknown>): void {
    void partial;
  }

  on<E extends DetectorEventName>(event: E, cb: (payload: DetectorEventMap[E]) => void): () => void {
    return this.emitter.on(event, cb);
  }

  private poll(): void {
    if (!this.running || !this.detector) return;
    const now = performance.now();
    const diff = diffSnapshots(this.active, this.detector.snapshotActiveNotes(), () => `bp${this.nextId++}`, now);
    this.active = diff.active;
    for (const event of diff.events) {
      if (event.type === "note_on" || event.type === "note_off") this.emitter.emit(event.type, event.note);
    }
  }

  private emitStops(): void {
    const now = performance.now();
    for (const tracked of this.active.values()) {
      const note: DetectorNote = {
        id: tracked.id,
        pitchMidi: tracked.pitchMidi,
        startMs: tracked.startMs,
        endMs: tracked.endMs,
        source: "basicpitch",
        positionStatus: "unsupported",
        amplitude: tracked.amplitude,
        matchScore: tracked.matchScore,
        scoreKind: "heuristic",
        emittedAtMs: now,
        endReason: "stop",
      };
      this.emitter.emit("note_off", note);
    }
    this.active.clear();
  }
}
