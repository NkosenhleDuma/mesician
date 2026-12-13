import type { BenchResult } from "@/lib/audio-detection/nnls/benchmark";
import type { DeepPartial, DetectorConfig } from "@/lib/audio-detection/shared/config";
import type { SolverBackendName } from "@/lib/audio-detection/shared/types";
import type { WorkerInbound, WorkerOutbound } from "./protocol";

const DEFAULT_INIT_TIMEOUT_MS = 15_000;

function arrayBufferOf(view: ArrayBufferView): ArrayBuffer {
  const buffer = view.buffer;
  if (!(buffer instanceof ArrayBuffer)) throw new Error("Expected an ArrayBuffer");
  return buffer;
}

type OutType = WorkerOutbound["type"];
type Handler = (msg: WorkerOutbound) => void;

type OfflineJob = {
  requestId: number;
  resolve: (result: { frames: number; durationMs: number }) => void;
  reject: (err: Error) => void;
  onProgress?: (done: number, total: number) => void;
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

/**
 * Main-thread owner of `nnls.worker`.
 * One init at a time. A failed or timed-out init terminates the worker so the next call starts clean.
 */
export class NnlsWorkerClient {
  private worker: Worker | null = null;
  private initPromise: Promise<{ backend: string; simd: boolean }> | null = null;
  private readyResult: { backend: string; simd: boolean } | null = null;
  private settleInit: ((err: Error) => void) | null = null;
  private requestSeq = 0;
  private offline: OfflineJob | null = null;
  private dictionary: DictionaryJob | null = null;
  private benchmarkJob: BenchmarkJob | null = null;
  private readonly listeners = new Map<OutType, Set<Handler>>();

  private readonly onWorkerMessage = (ev: MessageEvent<WorkerOutbound>): void => {
    const msg = ev.data;
    if (!msg || typeof msg !== "object" || !("type" in msg)) return;
    if (msg.type === "offlineProgress" && this.offline && msg.requestId === this.offline.requestId) {
      this.offline.onProgress?.(msg.done, msg.total);
    } else if (msg.type === "offlineDone" && this.offline && msg.requestId === this.offline.requestId) {
      const job = this.offline;
      this.offline = null;
      job.resolve({ frames: msg.frames, durationMs: msg.durationMs });
    } else if (msg.type === "dictionaryLoaded" && this.dictionary && msg.requestId === this.dictionary.requestId) {
      const job = this.dictionary;
      this.dictionary = null;
      job.resolve({ K: msg.K, backend: msg.backend });
    } else if (msg.type === "benchmarkResult" && this.benchmarkJob && msg.requestId === this.benchmarkJob.requestId) {
      const job = this.benchmarkJob;
      this.benchmarkJob = null;
      job.resolve(msg.results);
    } else if (msg.type === "error" && this.offline && msg.requestId === this.offline.requestId) {
      const job = this.offline;
      this.offline = null;
      job.reject(new Error(msg.message));
    } else if (msg.type === "error" && this.dictionary && msg.requestId === this.dictionary.requestId) {
      const job = this.dictionary;
      this.dictionary = null;
      job.reject(new Error(msg.message));
    } else if (msg.type === "error" && this.benchmarkJob && msg.requestId === this.benchmarkJob.requestId) {
      const job = this.benchmarkJob;
      this.benchmarkJob = null;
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
    this.emit({ type: "error", stage: "worker", message });
  };

  init(opts: {
    config: DetectorConfig;
    wasmBaseUrl?: string;
    timeoutMs?: number;
  }): Promise<{ backend: string; simd: boolean }> {
    if (this.worker && this.readyResult) return Promise.resolve(this.readyResult);
    if (this.initPromise) return this.initPromise;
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

  setConfig(partial: DeepPartial<DetectorConfig>): void {
    this.post({ type: "setConfig", config: partial });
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
    opts?: { captureSpectra?: boolean; onProgress?: (done: number, total: number) => void },
  ): Promise<{ frames: number; durationMs: number }> {
    if (this.offline) return Promise.reject(new Error("Offline analysis is already running."));
    const worker = this.requireWorker();
    const requestId = ++this.requestSeq;
    const owned =
      pcm.byteOffset === 0 && pcm.byteLength === pcm.buffer.byteLength ? pcm : pcm.slice();
    return new Promise((resolve, reject) => {
      this.offline = { requestId, resolve, reject, onProgress: opts?.onProgress };
      try {
        const msg: WorkerInbound = {
          type: "analyzeOffline",
          requestId,
          pcm: owned,
          sampleRate,
          captureSpectra: opts?.captureSpectra ?? false,
        };
        worker.postMessage(msg, [arrayBufferOf(owned)]);
      } catch (err) {
        this.offline = null;
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  subscribeSpectrum(enabled: boolean, maxHz?: number): void {
    this.post({ type: "subscribeSpectrum", enabled, maxHz });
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
    if (this.dictionary) {
      this.dictionary.reject(new Error("NNLS worker disposed"));
      this.dictionary = null;
    }
    if (this.benchmarkJob) {
      this.benchmarkJob.reject(new Error("NNLS worker disposed"));
      this.benchmarkJob = null;
    }
    this.worker?.terminate();
    this.worker = null;
    this.readyResult = null;
    this.initPromise = null;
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
          if (this.worker === worker) this.worker = null;
          this.readyResult = null;
          reject(err);
          return;
        }
        this.worker = worker;
        this.readyResult = result ?? { backend: "none", simd: false };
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
