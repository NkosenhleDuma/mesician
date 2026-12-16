import type { BuildReport, TemplateBuildInput } from "@/lib/audio-detection/calibration/template-builder";
import type { ChordClipScore, ChordLabel, EvaluationSpec } from "@/lib/audio-detection/debug/chord-metrics";
import type { DetectorEvent, FrameSummary } from "@/lib/audio-detection/detector/detector";
import type { BenchResult } from "@/lib/audio-detection/nnls/benchmark";
import type { CellKey, CompiledDictionary, PluckQuality, PluckVerdict } from "@/lib/audio-detection/profiles/schema";
import type { CalibrationConfig, DeepPartial, DetectorConfig, FeatureConfig } from "@/lib/audio-detection/shared/config";
import type { GuitarProfile, Intensity, Position, SolverBackendName } from "@/lib/audio-detection/shared/types";
import type { WorkerInbound, WorkerOutbound } from "./protocol";

const DEFAULT_INIT_TIMEOUT_MS = 15_000;

function arrayBufferOf(view: ArrayBufferView): ArrayBuffer {
  const buffer = view.buffer;
  if (!(buffer instanceof ArrayBuffer)) throw new Error("Expected an ArrayBuffer");
  return buffer;
}

type OutType = WorkerOutbound["type"];
type Handler = (msg: WorkerOutbound) => void;

export type OfflineAnalysisResult = {
  frames: number;
  durationMs: number;
  events: DetectorEvent[];
  summaries: FrameSummary[];
};

type OfflineJob = {
  requestId: number;
  resolve: (result: OfflineAnalysisResult) => void;
  reject: (err: Error) => void;
  onProgress?: (done: number, total: number) => void;
  events: DetectorEvent[];
  summaries: FrameSummary[];
};

type EngineJob = {
  requestId: number;
  resolve: (result: { P: number; K: number; positionKeys: CellKey[] }) => void;
  reject: (err: Error) => void;
};

type DictionaryJob = {
  requestId: number;
  resolve: (result: { K: number; backend: SolverBackendName }) => void;
  reject: (err: Error) => void;
};

type BenchmarkJob = {
  requestId: number;
  resolve: (results: BenchResult[]) => void;
  reject: (err: Error) => void;
};

export type NoiseResult = {
  spectrum: Float32Array;
  rms: number;
  frames: Float32Array;
  n: number;
  pcm: Int16Array;
};

type NoiseJob = {
  requestId: number;
  resolve: (result: NoiseResult) => void;
  reject: (err: Error) => void;
};

export type CalibrationPluckResult = {
  position: Position;
  intensity: Intensity;
  verdict: PluckVerdict;
  reasons: string[];
  quality: PluckQuality;
  pcm: Int16Array;
  onsetIndex: number;
  sustainEndIndex: number;
  attack: Float32Array;
  attackCount: number;
  sustain: Float32Array;
  sustainCount: number;
  sustainSpectrum: Float32Array;
  sustainEnvelope: Float32Array;
  featureFingerprint: string;
};

type CalibrationJob = {
  requestId: number;
  resolve: (result: CalibrationPluckResult) => void;
  reject: (err: Error) => void;
};

export type ExtractedPluck = {
  pluckId: string;
  attack: Float32Array;
  attackCount: number;
  sustain: Float32Array;
  sustainCount: number;
  sustainSpectrum: Float32Array;
  sustainEnvelope: Float32Array;
  featureFingerprint: string;
};

type ExtractJob = {
  requestId: number;
  resolve: (items: ExtractedPluck[]) => void;
  reject: (err: Error) => void;
};

type BuildJob = {
  requestId: number;
  resolve: (result: { dictionary: CompiledDictionary; report: BuildReport }) => void;
  reject: (err: Error) => void;
  onProgress?: (done: number, total: number) => void;
};

export type FrameDetailMessage = Extract<WorkerOutbound, { type: "frameDetail" }>;
export type TraceRangeMessage = Extract<WorkerOutbound, { type: "traceRange" }>;
export type RecordingMessage = Extract<WorkerOutbound, { type: "recording" }>;

type DetailJob = {
  requestId: number;
  resolve: (result: FrameDetailMessage) => void;
  reject: (err: Error) => void;
};

type RangeJob = {
  requestId: number;
  resolve: (result: TraceRangeMessage) => void;
  reject: (err: Error) => void;
};

type RecordingJob = {
  requestId: number;
  resolve: (result: RecordingMessage) => void;
  reject: (err: Error) => void;
};

type ChordScoreJob = {
  requestId: number;
  resolve: (clips: Array<{ id: string; score: ChordClipScore }>) => void;
  reject: (err: Error) => void;
};

function transfersOf(views: Array<ArrayBufferView | null | undefined>): Transferable[] {
  const seen = new Set<ArrayBuffer>();
  const out: Transferable[] = [];
  for (const view of views) {
    if (!view) continue;
    const buffer = view.buffer;
    if (!(buffer instanceof ArrayBuffer) || buffer.byteLength === 0 || seen.has(buffer)) continue;
    seen.add(buffer);
    out.push(buffer);
  }
  return out;
}

/**
 * Main-thread owner of `nnls.worker`.
 * One init at a time. A failed or timed-out init terminates the worker so the next call starts clean.
 */
export class NnlsWorkerClient {
  private worker: Worker | null = null;
  private initPromise: Promise<{ backend: string; simd: boolean }> | null = null;
  private readyResult: { backend: string; simd: boolean } | null = null;
  /** Config last applied to the live worker. A later `init` with another object updates it. */
  private readyConfig: DetectorConfig | null = null;
  private settleInit: ((err: Error) => void) | null = null;
  private requestSeq = 0;
  private offline: OfflineJob | null = null;
  private engineJob: EngineJob | null = null;
  private dictionary: DictionaryJob | null = null;
  private benchmarkJob: BenchmarkJob | null = null;
  private noiseJob: NoiseJob | null = null;
  private calibrationJob: CalibrationJob | null = null;
  private extractJob: ExtractJob | null = null;
  private buildJob: BuildJob | null = null;
  private readonly detailJobs = new Map<number, DetailJob>();
  private rangeJob: RangeJob | null = null;
  private recordingJob: RecordingJob | null = null;
  private chordJob: ChordScoreJob | null = null;
  private readonly listeners = new Map<OutType, Set<Handler>>();

  private readonly onWorkerMessage = (ev: MessageEvent<WorkerOutbound>): void => {
    const msg = ev.data;
    if (!msg || typeof msg !== "object" || !("type" in msg)) return;
    if (msg.type === "offlineProgress" && this.offline && msg.requestId === this.offline.requestId) {
      this.offline.onProgress?.(msg.done, msg.total);
    } else if (msg.type === "offlineBatch" && this.offline && msg.requestId === this.offline.requestId) {
      this.offline.events.push(...msg.events);
      this.offline.summaries.push(...msg.summaries);
    } else if (msg.type === "offlineDone" && this.offline && msg.requestId === this.offline.requestId) {
      const job = this.offline;
      this.offline = null;
      job.resolve({
        frames: msg.frames,
        durationMs: msg.durationMs,
        events: job.events,
        summaries: job.summaries,
      });
    } else if (msg.type === "engineReady" && this.engineJob && msg.requestId === this.engineJob.requestId) {
      const job = this.engineJob;
      this.engineJob = null;
      job.resolve({ P: msg.P, K: msg.K, positionKeys: msg.positionKeys });
    } else if (msg.type === "dictionaryLoaded" && this.dictionary && msg.requestId === this.dictionary.requestId) {
      const job = this.dictionary;
      this.dictionary = null;
      job.resolve({ K: msg.K, backend: msg.backend });
    } else if (msg.type === "benchmarkResult" && this.benchmarkJob && msg.requestId === this.benchmarkJob.requestId) {
      const job = this.benchmarkJob;
      this.benchmarkJob = null;
      job.resolve(msg.results);
    } else if (msg.type === "noise" && this.noiseJob && msg.requestId === this.noiseJob.requestId) {
      const job = this.noiseJob;
      this.noiseJob = null;
      job.resolve({
        spectrum: msg.spectrum,
        rms: msg.rms,
        frames: msg.frames,
        n: msg.n,
        pcm: msg.pcm ?? new Int16Array(0),
      });
    } else if (msg.type === "calibration.pluck" && this.calibrationJob && msg.requestId === this.calibrationJob.requestId) {
      const job = this.calibrationJob;
      this.calibrationJob = null;
      job.resolve({
        position: msg.position,
        intensity: msg.intensity,
        verdict: msg.verdict,
        reasons: msg.reasons,
        quality: msg.quality,
        pcm: msg.pcm,
        onsetIndex: msg.onsetIndex,
        sustainEndIndex: msg.sustainEndIndex,
        attack: msg.attack,
        attackCount: msg.attackCount,
        sustain: msg.sustain,
        sustainCount: msg.sustainCount,
        sustainSpectrum: msg.sustainSpectrum,
        sustainEnvelope: msg.sustainEnvelope,
        featureFingerprint: msg.featureFingerprint,
      });
    } else if (msg.type === "extracted" && this.extractJob && msg.requestId === this.extractJob.requestId) {
      const job = this.extractJob;
      this.extractJob = null;
      job.resolve(msg.items);
    } else if (msg.type === "buildProgress" && this.buildJob && msg.requestId === this.buildJob.requestId) {
      this.buildJob.onProgress?.(msg.done, msg.total);
    } else if (msg.type === "dictionaryBuilt" && this.buildJob && msg.requestId === this.buildJob.requestId) {
      const job = this.buildJob;
      this.buildJob = null;
      job.resolve({ dictionary: msg.dictionary, report: msg.report });
    } else if (msg.type === "error" && this.offline && msg.requestId === this.offline.requestId) {
      const job = this.offline;
      this.offline = null;
      job.reject(new Error(msg.message));
    } else if (msg.type === "error" && this.engineJob && msg.requestId === this.engineJob.requestId) {
      const job = this.engineJob;
      this.engineJob = null;
      job.reject(new Error(msg.message));
    } else if (msg.type === "error" && this.dictionary && msg.requestId === this.dictionary.requestId) {
      const job = this.dictionary;
      this.dictionary = null;
      job.reject(new Error(msg.message));
    } else if (msg.type === "error" && this.benchmarkJob && msg.requestId === this.benchmarkJob.requestId) {
      const job = this.benchmarkJob;
      this.benchmarkJob = null;
      job.reject(new Error(msg.message));
    } else if (msg.type === "error" && this.noiseJob && msg.requestId === this.noiseJob.requestId) {
      const job = this.noiseJob;
      this.noiseJob = null;
      job.reject(new Error(msg.message));
    } else if (msg.type === "error" && this.calibrationJob && msg.requestId === this.calibrationJob.requestId) {
      const job = this.calibrationJob;
      this.calibrationJob = null;
      job.reject(new Error(msg.message));
    } else if (msg.type === "error" && this.extractJob && msg.requestId === this.extractJob.requestId) {
      const job = this.extractJob;
      this.extractJob = null;
      job.reject(new Error(msg.message));
    } else if (msg.type === "error" && this.buildJob && msg.requestId === this.buildJob.requestId) {
      const job = this.buildJob;
      this.buildJob = null;
      job.reject(new Error(msg.message));
    } else if (msg.type === "frameDetail") {
      const job = this.detailJobs.get(msg.requestId);
      if (job) {
        this.detailJobs.delete(msg.requestId);
        job.resolve(msg);
      }
    } else if (msg.type === "error" && msg.requestId !== undefined && this.detailJobs.has(msg.requestId)) {
      const job = this.detailJobs.get(msg.requestId);
      this.detailJobs.delete(msg.requestId);
      job?.reject(new Error(msg.message));
    } else if (msg.type === "traceRange" && this.rangeJob && msg.requestId === this.rangeJob.requestId) {
      const job = this.rangeJob;
      this.rangeJob = null;
      job.resolve(msg);
    } else if (msg.type === "error" && this.rangeJob && msg.requestId === this.rangeJob.requestId) {
      const job = this.rangeJob;
      this.rangeJob = null;
      job.reject(new Error(msg.message));
    } else if (msg.type === "chordScoreResult" && this.chordJob && msg.requestId === this.chordJob.requestId) {
      const job = this.chordJob;
      this.chordJob = null;
      job.resolve(msg.clips);
    } else if (msg.type === "error" && this.chordJob && msg.requestId === this.chordJob.requestId) {
      const job = this.chordJob;
      this.chordJob = null;
      job.reject(new Error(msg.message));
    } else if (msg.type === "recording" && this.recordingJob && msg.requestId === this.recordingJob.requestId) {
      const job = this.recordingJob;
      this.recordingJob = null;
      job.resolve(msg);
    } else if (msg.type === "error" && this.recordingJob && msg.requestId === this.recordingJob.requestId) {
      const job = this.recordingJob;
      this.recordingJob = null;
      job.reject(new Error(msg.message));
    }
    const set = this.listeners.get(msg.type);
    if (!set) return;
    for (const cb of [...set]) cb(msg);
  };

  private readonly onWorkerError = (ev: ErrorEvent): void => {
    const message = ev.message || "NNLS worker failed";
    if (this.offline) {
      const job = this.offline;
      this.offline = null;
      job.reject(new Error(message));
    }
    if (this.engineJob) {
      const job = this.engineJob;
      this.engineJob = null;
      job.reject(new Error(message));
    }
    if (this.dictionary) {
      const job = this.dictionary;
      this.dictionary = null;
      job.reject(new Error(message));
    }
    if (this.benchmarkJob) {
      const job = this.benchmarkJob;
      this.benchmarkJob = null;
      job.reject(new Error(message));
    }
    if (this.noiseJob) {
      const job = this.noiseJob;
      this.noiseJob = null;
      job.reject(new Error(message));
    }
    if (this.calibrationJob) {
      const job = this.calibrationJob;
      this.calibrationJob = null;
      job.reject(new Error(message));
    }
    if (this.extractJob) {
      const job = this.extractJob;
      this.extractJob = null;
      job.reject(new Error(message));
    }
    if (this.buildJob) {
      const job = this.buildJob;
      this.buildJob = null;
      job.reject(new Error(message));
    }
    for (const job of this.detailJobs.values()) job.reject(new Error(message));
    this.detailJobs.clear();
    if (this.rangeJob) {
      const job = this.rangeJob;
      this.rangeJob = null;
      job.reject(new Error(message));
    }
    if (this.recordingJob) {
      const job = this.recordingJob;
      this.recordingJob = null;
      job.reject(new Error(message));
    }
    if (this.chordJob) {
      const job = this.chordJob;
      this.chordJob = null;
      job.reject(new Error(message));
    }
    this.dropWorker();
    this.emit({ type: "error", stage: "worker", message });
  };

  /** Forget the live worker so the next `init` can spawn a replacement. */
  private dropWorker(): void {
    const worker = this.worker;
    this.worker = null;
    this.readyResult = null;
    this.readyConfig = null;
    this.initPromise = null;
    if (!worker) return;
    worker.removeEventListener("message", this.onWorkerMessage);
    worker.removeEventListener("error", this.onWorkerError);
    worker.terminate();
  }

  private finishInit(
    opts: { config: DetectorConfig },
    result: { backend: string; simd: boolean },
  ): { backend: string; simd: boolean } {
    if (this.readyConfig !== opts.config && this.worker && this.readyResult) {
      this.setConfig(opts.config);
      this.readyConfig = opts.config;
    }
    return result;
  }

  init(opts: {
    config: DetectorConfig;
    wasmBaseUrl?: string;
    timeoutMs?: number;
  }): Promise<{ backend: string; simd: boolean }> {
    if (this.worker && this.readyResult) return Promise.resolve(this.finishInit(opts, this.readyResult));
    if (this.initPromise) return this.initPromise.then((result) => this.finishInit(opts, result));
    const pending = this.beginInit(opts);
    this.initPromise = pending;
    void pending.then(
      () => {
        if (this.initPromise === pending) this.initPromise = null;
      },
      () => {
        if (this.initPromise === pending) this.initPromise = null;
      },
    );
    return pending;
  }

  attachCapture(port: MessagePort, sourceSampleRate: number, inputGain = 1): void {
    this.post({ type: "attachCapture", port, sourceSampleRate, inputGain }, [port]);
  }

  detachCapture(): void {
    this.post({ type: "detachCapture" });
  }

  /** Updates the live capture gain. The next chunk rebuilds the front-end. */
  setInputGain(inputGain: number): void {
    this.post({ type: "setInputGain", inputGain });
  }

  setConfig(partial: DeepPartial<DetectorConfig>, revision?: number): void {
    this.post({ type: "setConfig", config: partial, revision });
  }

  startLive(): void {
    this.post({ type: "startLive" });
  }

  stopLive(): void {
    this.post({ type: "stopLive" });
  }

  analyzeOffline(
    pcm: Float32Array,
    sampleRate: number,
    opts?: {
      captureSpectra?: boolean;
      onProgress?: (done: number, total: number) => void;
      traceKey?: string;
      configOverride?: DeepPartial<DetectorConfig>;
      backend?: SolverBackendName;
    },
  ): Promise<OfflineAnalysisResult> {
    if (this.offline) {
      const previous = this.offline;
      this.offline = null;
      previous.reject(new Error("cancelled"));
    }
    const worker = this.requireWorker();
    const requestId = ++this.requestSeq;
    const owned =
      pcm.byteOffset === 0 && pcm.byteLength === pcm.buffer.byteLength ? pcm : pcm.slice();
    return new Promise((resolve, reject) => {
      this.offline = { requestId, resolve, reject, onProgress: opts?.onProgress, events: [], summaries: [] };
      try {
        const msg: WorkerInbound = {
          type: "analyzeOffline",
          requestId,
          pcm: owned,
          sampleRate,
          captureSpectra: opts?.captureSpectra ?? false,
          traceKey: opts?.traceKey,
          configOverride: opts?.configOverride,
          backend: opts?.backend,
        };
        worker.postMessage(msg, [arrayBufferOf(owned)]);
      } catch (err) {
        this.offline = null;
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  scoreChordClips(
    clips: Array<{ id: string; pcm: Float32Array; sampleRate: number; label: ChordLabel }>,
    opts: {
      purpose: "development" | "validation";
      frozen: boolean;
      configOverride?: DeepPartial<DetectorConfig>;
      evaluation?: EvaluationSpec;
    },
  ): Promise<Array<{ id: string; score: ChordClipScore }>> {
    if (this.chordJob) {
      const previous = this.chordJob;
      this.chordJob = null;
      previous.reject(new Error("cancelled"));
    }
    const worker = this.requireWorker();
    const requestId = ++this.requestSeq;
    const owned = clips.map((clip) => ({
      ...clip,
      pcm: clip.pcm.byteOffset === 0 && clip.pcm.byteLength === clip.pcm.buffer.byteLength ? clip.pcm : clip.pcm.slice(),
    }));
    return new Promise((resolve, reject) => {
      this.chordJob = { requestId, resolve, reject };
      try {
        const msg: WorkerInbound = {
          type: "scoreChordClips",
          requestId,
          purpose: opts.purpose,
          frozen: opts.frozen,
          clips: owned,
          configOverride: opts.configOverride,
          evaluation: opts.evaluation,
        };
        worker.postMessage(
          msg,
          owned.map((clip) => arrayBufferOf(clip.pcm)),
        );
      } catch (err) {
        this.chordJob = null;
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  subscribeSpectrum(enabled: boolean, maxHz?: number): void {
    this.post({ type: "subscribeSpectrum", enabled, maxHz });
  }

  loadProfileSession(
    profile: Pick<GuitarProfile, "id" | "strings" | "referenceA4Hz">,
    session: { noiseFloor: Float32Array | null; noiseRms: number | null; severeWarnings: boolean } | null,
  ): Promise<{ P: number; K: number; positionKeys: CellKey[] }> {
    if (this.engineJob) return Promise.reject(new Error("A profile session load is already running."));
    const worker = this.requireWorker();
    const requestId = ++this.requestSeq;
    const noiseFloor = session?.noiseFloor ? session.noiseFloor.slice() : null;
    const payload = session
      ? { noiseFloor, noiseRms: session.noiseRms, severeWarnings: session.severeWarnings }
      : null;
    return new Promise((resolve, reject) => {
      this.engineJob = { requestId, resolve, reject };
      try {
        const msg: WorkerInbound = { type: "loadProfileSession", requestId, profile, session: payload };
        if (noiseFloor) worker.postMessage(msg, [arrayBufferOf(noiseFloor)]);
        else worker.postMessage(msg);
      } catch (err) {
        this.engineJob = null;
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  resetTracker(): void {
    this.post({ type: "resetTracker" });
  }

  subscribeFrames(opts: { summaries: boolean; positionActivations: boolean }): void {
    this.post({ type: "subscribeFrames", summaries: opts.summaries, positionActivations: opts.positionActivations });
  }

  getFrame(
    source: "live" | { traceKey: string },
    frameIndex: number,
    topN = 6,
  ): Promise<FrameDetailMessage> {
    const worker = this.requireWorker();
    const requestId = ++this.requestSeq;
    return new Promise((resolve, reject) => {
      this.detailJobs.set(requestId, { requestId, resolve, reject });
      try {
        const msg: WorkerInbound = { type: "getFrame", requestId, source, frameIndex, topN };
        worker.postMessage(msg);
      } catch (err) {
        this.detailJobs.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  getTraceRange(source: "live" | { traceKey: string }, from: number, to: number): Promise<TraceRangeMessage> {
    if (this.rangeJob) {
      this.rangeJob.reject(new Error("cancelled"));
      this.rangeJob = null;
    }
    const worker = this.requireWorker();
    const requestId = ++this.requestSeq;
    return new Promise((resolve, reject) => {
      this.rangeJob = { requestId, resolve, reject };
      try {
        const msg: WorkerInbound = { type: "getTraceRange", requestId, source, from, to };
        worker.postMessage(msg);
      } catch (err) {
        this.rangeJob = null;
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  startRecording(maxSec: number): void {
    this.post({ type: "startRecording", maxSec });
  }

  stopRecording(): Promise<RecordingMessage> {
    if (this.recordingJob) return Promise.reject(new Error("A recording stop is already running."));
    const worker = this.requireWorker();
    const requestId = ++this.requestSeq;
    return new Promise((resolve, reject) => {
      this.recordingJob = { requestId, resolve, reject };
      try {
        const msg: WorkerInbound = { type: "stopRecording", requestId };
        worker.postMessage(msg);
      } catch (err) {
        this.recordingJob = null;
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /** Load the dev harmonic-comb dictionary (`K` even). Resolves with the backend that was created. */
  loadSyntheticDictionary(K: number, seed = 1): Promise<{ K: number; backend: SolverBackendName }> {
    if (this.dictionary) return Promise.reject(new Error("A dictionary load is already running."));
    const worker = this.requireWorker();
    const requestId = ++this.requestSeq;
    return new Promise((resolve, reject) => {
      this.dictionary = { requestId, resolve, reject };
      try {
        const msg: WorkerInbound = { type: "loadSyntheticDictionary", requestId, K, seed };
        worker.postMessage(msg);
      } catch (err) {
        this.dictionary = null;
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /** Time the requested backends. The live solver is left in place. */
  benchmark(opts: { K: number; F: number; frames: number; backends: SolverBackendName[] }): Promise<BenchResult[]> {
    if (this.benchmarkJob) return Promise.reject(new Error("A solver benchmark is already running."));
    const worker = this.requireWorker();
    const requestId = ++this.requestSeq;
    return new Promise((resolve, reject) => {
      this.benchmarkJob = { requestId, resolve, reject };
      try {
        const msg: WorkerInbound = {
          type: "benchmark",
          requestId,
          K: opts.K,
          F: opts.F,
          frames: opts.frames,
          backends: opts.backends,
        };
        worker.postMessage(msg);
      } catch (err) {
        this.benchmarkJob = null;
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /** Collect raw live frames for `durationMs` (default 2 s). */
  measureNoise(durationMs = 2000): Promise<NoiseResult> {
    if (this.noiseJob) return Promise.reject(new Error("A noise measurement is already running."));
    const worker = this.requireWorker();
    const requestId = ++this.requestSeq;
    return new Promise((resolve, reject) => {
      this.noiseJob = { requestId, resolve, reject };
      try {
        const msg: WorkerInbound = { type: "measureNoise", requestId, durationMs };
        worker.postMessage(msg);
      } catch (err) {
        this.noiseJob = null;
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  setPitchProbe(enabled: boolean): void {
    this.post({ type: "pitchProbe", enabled });
  }

  /** Resolves with the captured pluck. `cancelCalibration` rejects it. */
  beginCalibration(args: {
    position: Position;
    intensity: Intensity;
    expectedHz: number;
    armDelayMs: number;
    noiseRms: number;
    noiseFloor: Float32Array | null;
    cfg: CalibrationConfig;
  }): Promise<CalibrationPluckResult> {
    if (this.calibrationJob) return Promise.reject(new Error("A calibration capture is already running."));
    const worker = this.requireWorker();
    const requestId = ++this.requestSeq;
    const noiseFloor = args.noiseFloor ? args.noiseFloor.slice() : null;
    return new Promise((resolve, reject) => {
      this.calibrationJob = { requestId, resolve, reject };
      try {
        const msg: WorkerInbound = {
          type: "calibration.begin",
          requestId,
          position: args.position,
          intensity: args.intensity,
          expectedHz: args.expectedHz,
          armDelayMs: args.armDelayMs,
          noiseRms: args.noiseRms,
          noiseFloor,
          cfg: args.cfg,
        };
        worker.postMessage(msg, transfersOf([noiseFloor]));
      } catch (err) {
        this.calibrationJob = null;
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  cancelCalibration(): void {
    if (!this.worker || !this.readyResult) return;
    this.post({ type: "calibration.cancel" });
    if (!this.calibrationJob) return;
    const job = this.calibrationJob;
    this.calibrationJob = null;
    job.reject(new Error("Calibration cancelled"));
  }

  extractFromAudio(
    feature: FeatureConfig,
    cfg: CalibrationConfig,
    items: Array<{ pluckId: string; pcm: Int16Array; onsetIndex: number; sustainEndIndex: number }>,
  ): Promise<ExtractedPluck[]> {
    if (this.extractJob) return Promise.reject(new Error("Audio extraction is already running."));
    const worker = this.requireWorker();
    const requestId = ++this.requestSeq;
    const copies = items.map((item) => ({ ...item, pcm: item.pcm.slice() }));
    return new Promise((resolve, reject) => {
      this.extractJob = { requestId, resolve, reject };
      try {
        const msg: WorkerInbound = { type: "extractFromAudio", requestId, feature, cfg, items: copies };
        worker.postMessage(msg, transfersOf(copies.map((item) => item.pcm)));
      } catch (err) {
        this.extractJob = null;
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  buildDictionary(
    input: TemplateBuildInput,
    onProgress?: (done: number, total: number) => void,
  ): Promise<{ dictionary: CompiledDictionary; report: BuildReport }> {
    if (this.buildJob) return Promise.reject(new Error("A dictionary build is already running."));
    const worker = this.requireWorker();
    const requestId = ++this.requestSeq;
    const plucks = input.plucks.map((pluck) => ({
      ...pluck,
      attackFrames: pluck.attackFrames.slice(),
      sustainFrames: pluck.sustainFrames.slice(),
    }));
    const frames = input.noise.frames ? input.noise.frames.slice() : null;
    const floor = input.noise.floor ? input.noise.floor.slice() : null;
    const copy: TemplateBuildInput = { ...input, plucks, noise: { ...input.noise, frames, floor } };
    return new Promise((resolve, reject) => {
      this.buildJob = { requestId, resolve, reject, onProgress };
      try {
        const msg: WorkerInbound = { type: "buildDictionary", requestId, input: copy };
        worker.postMessage(
          msg,
          transfersOf([...plucks.flatMap((pluck) => [pluck.attackFrames, pluck.sustainFrames]), frames, floor]),
        );
      } catch (err) {
        this.buildJob = null;
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /** Install a compiled dictionary. The caller's arrays stay usable. */
  loadDictionary(dictionary: CompiledDictionary): Promise<{ K: number; backend: SolverBackendName }> {
    if (this.dictionary) return Promise.reject(new Error("A dictionary load is already running."));
    const worker = this.requireWorker();
    const requestId = ++this.requestSeq;
    const copy: CompiledDictionary = {
      ...dictionary,
      columns: dictionary.columns.slice(),
      columnNorms: dictionary.columnNorms.slice(),
      positionColumns: dictionary.positionColumns.slice(),
      weights: dictionary.weights ? dictionary.weights.slice() : null,
      noiseFloor: dictionary.noiseFloor ? dictionary.noiseFloor.slice() : null,
      leakageThresholds: dictionary.leakageThresholds.slice(),
      columnMap: dictionary.columnMap.map((column) => ({ ...column })),
      correlatedPairs: dictionary.correlatedPairs.map((pair) => [pair[0], pair[1], pair[2]]),
    };
    return new Promise((resolve, reject) => {
      this.dictionary = { requestId, resolve, reject };
      try {
        const msg: WorkerInbound = { type: "loadDictionary", requestId, dictionary: copy };
        worker.postMessage(
          msg,
          transfersOf([copy.columns, copy.columnNorms, copy.positionColumns, copy.weights, copy.noiseFloor, copy.leakageThresholds]),
        );
      } catch (err) {
        this.dictionary = null;
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  on<T extends OutType>(type: T, cb: (msg: Extract<WorkerOutbound, { type: T }>) => void): () => void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    const handler = cb as Handler;
    set.add(handler);
    return () => {
      set?.delete(handler);
    };
  }

  dispose(): void {
    this.settleInit?.(new Error("NNLS worker disposed"));
    this.settleInit = null;
    if (this.offline) {
      this.offline.reject(new Error("NNLS worker disposed"));
      this.offline = null;
    }
    if (this.engineJob) {
      this.engineJob.reject(new Error("NNLS worker disposed"));
      this.engineJob = null;
    }
    if (this.dictionary) {
      this.dictionary.reject(new Error("NNLS worker disposed"));
      this.dictionary = null;
    }
    if (this.benchmarkJob) {
      this.benchmarkJob.reject(new Error("NNLS worker disposed"));
      this.benchmarkJob = null;
    }
    if (this.noiseJob) {
      this.noiseJob.reject(new Error("NNLS worker disposed"));
      this.noiseJob = null;
    }
    if (this.calibrationJob) {
      this.calibrationJob.reject(new Error("NNLS worker disposed"));
      this.calibrationJob = null;
    }
    if (this.extractJob) {
      this.extractJob.reject(new Error("NNLS worker disposed"));
      this.extractJob = null;
    }
    if (this.buildJob) {
      this.buildJob.reject(new Error("NNLS worker disposed"));
      this.buildJob = null;
    }
    for (const job of this.detailJobs.values()) job.reject(new Error("NNLS worker disposed"));
    this.detailJobs.clear();
    if (this.rangeJob) {
      this.rangeJob.reject(new Error("NNLS worker disposed"));
      this.rangeJob = null;
    }
    if (this.recordingJob) {
      this.recordingJob.reject(new Error("NNLS worker disposed"));
      this.recordingJob = null;
    }
    if (this.chordJob) {
      this.chordJob.reject(new Error("NNLS worker disposed"));
      this.chordJob = null;
    }
    this.dropWorker();
  }

  private beginInit(opts: {
    config: DetectorConfig;
    wasmBaseUrl?: string;
    timeoutMs?: number;
  }): Promise<{ backend: string; simd: boolean }> {
    const timeoutMs = opts.timeoutMs ?? DEFAULT_INIT_TIMEOUT_MS;
    const wasmBaseUrl =
      opts.wasmBaseUrl ??
      (typeof location !== "undefined" ? `${location.origin}/wasm` : "/wasm");

    let worker: Worker;
    try {
      worker = new Worker(new URL("./nnls.worker.ts", import.meta.url), { type: "module" });
    } catch (err) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }

    const requestId = ++this.requestSeq;

    return new Promise((resolve, reject) => {
      let settled = false;

      const finish = (err: Error | null, result?: { backend: string; simd: boolean }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        worker.removeEventListener("message", onMsg);
        worker.removeEventListener("error", onErr);
        this.settleInit = null;
        this.initPromise = null;
        if (err) {
          worker.terminate();
          if (this.worker === worker) {
            this.worker = null;
            this.readyConfig = null;
          }
          this.readyResult = null;
          reject(err);
          return;
        }
        this.worker = worker;
        this.readyResult = result ?? { backend: "none", simd: false };
        this.readyConfig = opts.config;
        worker.addEventListener("message", this.onWorkerMessage);
        worker.addEventListener("error", this.onWorkerError);
        resolve(this.readyResult);
      };

      this.settleInit = (err) => finish(err);

      const timer = setTimeout(() => {
        finish(new Error(`NNLS worker init timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      const onMsg = (ev: MessageEvent<WorkerOutbound>) => {
        const msg = ev.data;
        if (!msg || typeof msg !== "object") return;
        if (msg.type === "ready" && msg.requestId === requestId) {
          finish(null, { backend: msg.backend, simd: msg.simd });
          return;
        }
        if (msg.type === "error") finish(new Error(msg.message));
      };

      const onErr = (ev: ErrorEvent) => {
        finish(new Error(ev.message || "NNLS worker failed to start"));
      };

      worker.addEventListener("message", onMsg);
      worker.addEventListener("error", onErr);

      const initMsg: WorkerInbound = {
        type: "init",
        requestId,
        wasmBaseUrl,
        config: opts.config,
      };
      try {
        worker.postMessage(initMsg);
      } catch (err) {
        finish(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private requireWorker(): Worker {
    if (!this.worker || !this.readyResult) throw new Error("NNLS worker is not ready");
    return this.worker;
  }

  private post(message: WorkerInbound, transfer?: Transferable[]): void {
    const worker = this.requireWorker();
    if (transfer && transfer.length > 0) worker.postMessage(message, transfer);
    else worker.postMessage(message);
  }

  private emit(message: WorkerOutbound): void {
    const set = this.listeners.get(message.type);
    if (!set) return;
    for (const cb of [...set]) cb(message);
  }
}
