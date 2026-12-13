import type { BenchResult } from "@/lib/audio-detection/nnls/benchmark";
import type { DeepPartial, DetectorConfig } from "@/lib/audio-detection/shared/config";
import type { SolverBackendName } from "@/lib/audio-detection/shared/types";

export type { BenchResult };

/**
 * Messages between the main thread and `nnls.worker`.
 * Later phases add variants; the ones below keep their meaning.
 * M1B adds `loadSyntheticDictionary`, `benchmark`, and selects the solver backend through `setConfig`.
 * M2A adds loadDictionary, measureNoise, calibration.begin, calibration.cancel, and buildDictionary.
 * M3A adds loadProfileSession and resetTracker.
 * M3B adds getFrame and getTraceRange.
 */

/** Main thread → worker. */
export type WorkerInbound =
  /** Build the worker and probe the best solver backend. */
  | {
      type: "init";
      requestId: number;
      /** Directory that serves `nnls-scalar.wasm` and `nnls-simd.wasm`, with no trailing file name. */
      wasmBaseUrl: string;
      config: DetectorConfig;
    }
  /** Hand the capture port to the worker. `port` is transferred. */
  | { type: "attachCapture"; port: MessagePort; sourceSampleRate: number; inputGain: number }
  /** Stop reading the capture port. In-flight buffers are still recycled. */
  | { type: "detachCapture" }
  /** Merge into the current detector config. */
  | { type: "setConfig"; config: DeepPartial<DetectorConfig> }
  /** Begin emitting frames from the attached capture. */
  | { type: "startLive" }
  /** Stop emitting frames. Capture buffers are still recycled. */
  | { type: "stopLive" }
  /**
   * Run the front-end over a whole buffer. `pcm` is transferred.
   * `captureSpectra` is accepted and ignored until M3B stores traces.
   */
  | {
      type: "analyzeOffline";
      requestId: number;
      pcm: Float32Array;
      sampleRate: number;
      captureSpectra: boolean;
    }
  /** Smoke-panel spectrum copy, posted at 10 Hz or slower. */
  | { type: "subscribeSpectrum"; enabled: boolean; maxHz?: number }
  /** Feature noise floor (length F) and the broadband noise RMS used by the onset gate. */
  | { type: "setNoiseProfile"; spectrum: Float32Array | null; rms: number | null }
  /**
   * Dev-only harmonic-comb dictionary. M2A replaces this with `loadDictionary`.
   * `seed` does not change the columns; later benchmarks use it for observations.
   */
  | { type: "loadSyntheticDictionary"; requestId: number; K: number; seed: number }
  /** Time `backends` on a warm synthetic sequence. Does not replace the live solver. */
  | {
      type: "benchmark";
      requestId: number;
      K: number;
      F: number;
      frames: number;
      backends: SolverBackendName[];
    };

/** Worker → main thread. */
export type WorkerOutbound =
  /** Init finished. `simd` is the engine probe, `backend` is the solver that probe selected. */
  | { type: "ready"; requestId: number; backend: "none" | SolverBackendName; simd: boolean }
  /** Throttled to 15 Hz. Replaced by `frameSummary` in later phases. */
  | { type: "frameTick"; frameIndex: number; timeMs: number; rms: number; peak: number; gapBefore: boolean }
  /** An onset from the 1024/256 detector. */
  | { type: "onset"; sample: number; timeMs: number; flux: number }
  /** Copy of the current feature bins. At most 10 Hz. */
  | {
      type: "spectrumPeek";
      frameIndex: number;
      timeMs: number;
      binLo: number;
      binHz: number;
      bins: Float32Array;
    }
  /** Once a second while live. */
  | {
      type: "telemetry";
      framesPerSec: number;
      framesDropped: number;
      gaps: number;
      queueDepth: number;
      featureMsP50: number;
      featureMsP95: number;
      lagMs: number;
      chunkAllocs: number;
      /** Nearest-rank percentiles of the recent solve-time ring. */
      solverMsP50: number;
      solverMsP95: number;
      solverMsP99: number;
      /** Share of solves in this one-second window. */
      maxIterRate: number;
      budgetRate: number;
      silentRate: number;
      /** Backend of the live solver, or the init probe before a dictionary is loaded. */
      backend: SolverBackendName;
    }
  /** `loadSyntheticDictionary` finished. `backend` is the one that was instantiated. */
  | { type: "dictionaryLoaded"; requestId: number; K: number; backend: SolverBackendName }
  /** `benchmark` finished. */
  | { type: "benchmarkResult"; requestId: number; results: BenchResult[] }
  /** Offline analysis crossed another 5% of the buffer. */
  | { type: "offlineProgress"; requestId: number; done: number; total: number }
  /** Offline analysis finished. `durationMs` is processing time. */
  | { type: "offlineDone"; requestId: number; frames: number; durationMs: number }
  /** A handler failed. The worker keeps running. */
  | { type: "error"; stage: string; message: string; requestId?: number };

/** Worklet → worker, on the transferred capture port. `allocs` is the worklet's cumulative allocation count. */
export type PcmChunkMessage = {
  type: "pcm";
  seq: number;
  startSample: number;
  ctxFrameAtStart: number;
  sampleRate: number;
  peak: number;
  rms: number;
  clipped: boolean;
  gap: boolean;
  allocs: number;
  data: Float32Array;
};

/** Worker → worklet. `buffer` is transferred back into the worklet pool. */
export type RecycleMessage = { type: "recycle"; buffer: ArrayBuffer };
