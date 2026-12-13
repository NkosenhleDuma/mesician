import type { BpInferRequest, BpInitStage, BpWorkerInbound, BpWorkerOutbound } from "@/lib/detection/types";

export type BasicPitchWorkerClientOptions = {
  modelUrl: string;
  wasmBaseUrl: string;
  preferBackend: "wasm" | "webgl";
};

export type InferJob = Omit<BpInferRequest, "type">;

export type BpClientStatus = "idle" | "initializing" | "ready" | "failed";

const DEFAULT_INIT_TIMEOUT_MS = 20_000;

/** Wraps bundled module worker lifecycle (create on client after user gesture preferred). */
export class BasicPitchWorkerClient {
  /** Set only after the worker posts `ready`. A timed-out init leaves this null so the next call starts fresh. */
  private worker: Worker | null = null;

  private pendingWorker: Worker | null = null;

  private initPromise: Promise<Worker> | null = null;

  private settleInit: ((err: Error) => void) | null = null;

  private inferSeq = 0;

  status: BpClientStatus = "idle";

  lastStage: BpInitStage | null = null;

  backend: string | null = null;

  lastError: string | null = null;

  onProgress?: (stage: BpInitStage) => void;

  constructor(private readonly options: BasicPitchWorkerClientOptions) {}

  ensureWorker(timeoutMs = DEFAULT_INIT_TIMEOUT_MS): Promise<Worker> {
    if (this.worker && this.status === "ready") return Promise.resolve(this.worker);
    if (this.initPromise) return this.initPromise;

    const pending = this.beginInit(timeoutMs);
    // A synchronous failure nulls initPromise and sets status to "failed" inside beginInit.
    // Only publish the promise when init is still in flight, so a retry does not reuse a rejection.
    if (this.status === "initializing") this.initPromise = pending;
    return pending;
  }

  private beginInit(timeoutMs: number): Promise<Worker> {
    this.status = "initializing";
    this.lastError = null;
    this.lastStage = null;
    this.backend = null;

    let w: Worker;
    try {
      w = new Worker(new URL("./basic-pitch.worker.ts", import.meta.url), { type: "module" });
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      this.status = "failed";
      this.lastError = error.message;
      this.initPromise = null;
      return Promise.reject(error);
    }
    this.pendingWorker = w;

    return new Promise<Worker>((resolve, reject) => {
      let settled = false;

      const cleanupListeners = () => {
        clearTimeout(timer);
        w.removeEventListener("message", onMsg);
        w.removeEventListener("error", onErr);
        this.settleInit = null;
      };

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        w.terminate();
        if (this.pendingWorker === w) this.pendingWorker = null;
        if (this.worker === w) this.worker = null;
        this.initPromise = null;
        this.status = "failed";
        this.lastError = err.message;
        reject(err);
      };

      this.settleInit = fail;

      const timer = setTimeout(() => {
        fail(new Error(`Basic Pitch init timed out at stage "${this.lastStage ?? "start"}"`));
      }, timeoutMs);

      const onMsg = (ev: MessageEvent<BpWorkerOutbound>) => {
        const d = ev.data;
        if (!d || typeof d !== "object") return;
        if (d.type === "progress") {
          this.lastStage = d.stage;
          if (d.stage === "model-fetch" && d.detail) this.backend = d.detail;
          this.onProgress?.(d.stage);
          return;
        }
        if (d.type === "ready") {
          if (settled) return;
          settled = true;
          cleanupListeners();
          this.worker = w;
          if (this.pendingWorker === w) this.pendingWorker = null;
          this.backend = d.backend;
          this.status = "ready";
          this.lastError = null;
          this.initPromise = null;
          resolve(w);
          return;
        }
        if (d.type === "error") {
          if (d.stage) this.lastStage = d.stage;
          fail(new Error(d.message));
        }
      };

      const onErr = (e: ErrorEvent) => {
        fail(e.error instanceof Error ? e.error : new Error(e.message || "Basic Pitch worker error"));
      };

      w.addEventListener("message", onMsg);
      w.addEventListener("error", onErr);

      const initMsg: Extract<BpWorkerInbound, { type: "init" }> = {
        type: "init",
        modelUrl: this.options.modelUrl,
        wasmBaseUrl: this.options.wasmBaseUrl,
        preferBackend: this.options.preferBackend,
      };
      try {
        w.postMessage(initMsg);
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async infer(job: Omit<InferJob, "windowId"> & { windowId?: number }): Promise<Extract<BpWorkerOutbound, { type: "inferResult" }>> {
    const w = await this.ensureWorker();
    const windowId = job.windowId ?? ++this.inferSeq;
    return new Promise((resolve, reject) => {
      const onMsg = (ev: MessageEvent<BpWorkerOutbound>) => {
        const d = ev.data;
        if (d?.type === "inferResult" && d.windowId === windowId) {
          cleanup();
          resolve(d);
        } else if (d?.type === "error") {
          cleanup();
          reject(new Error(d.message));
        }
      };
      const onErr = (e: ErrorEvent) => {
        cleanup();
        reject(e.error ?? new Error(String(e.message)));
      };
      const cleanup = () => {
        w.removeEventListener("message", onMsg);
        w.removeEventListener("error", onErr);
      };
      w.addEventListener("message", onMsg);
      w.addEventListener("error", onErr);

      const pcmCopy = job.pcm.buffer.byteLength === job.pcm.byteLength ? job.pcm.slice() : job.pcm;

      const msg: BpWorkerInbound = {
        type: "infer",
        windowId,
        pcm: pcmCopy,
        decoding: job.decoding,
        windowEndCtxSec: job.windowEndCtxSec,
      };
      w.postMessage(msg, [pcmCopy.buffer]);
    });
  }

  dispose(): void {
    this.settleInit?.(new Error("Basic Pitch worker disposed"));
    this.pendingWorker?.terminate();
    this.worker?.terminate();
    this.pendingWorker = null;
    this.worker = null;
    this.initPromise = null;
    this.settleInit = null;
    this.status = "idle";
    this.backend = null;
    this.lastStage = null;
  }
}
