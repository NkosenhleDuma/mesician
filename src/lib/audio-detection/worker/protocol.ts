import type { BuildReport, TemplateBuildInput } from "@/lib/audio-detection/calibration/template-builder";
import type { ChordClipScore, ChordLabel, EvaluationSpec } from "@/lib/audio-detection/debug/chord-metrics";
import type { DetectorEvent, FrameSummary } from "@/lib/audio-detection/detector/detector";
import type { BenchResult } from "@/lib/audio-detection/nnls/benchmark";
import type { CellKey, PluckQuality, PluckVerdict, CompiledDictionary } from "@/lib/audio-detection/profiles/schema";
import type { CalibrationConfig, DeepPartial, DetectorConfig, FeatureConfig } from "@/lib/audio-detection/shared/config";
import type { GuitarProfile, Intensity, Position, SolverBackendName, TemplateVariant } from "@/lib/audio-detection/shared/types";

export type { BenchResult };

/**
 * Messages between the main thread and `nnls.worker`.
 * Later phases add variants; the ones below keep their meaning.
 * M1B adds `loadSyntheticDictionary`, `benchmark`, and selects the solver backend through `setConfig`.
 * M2A adds loadDictionary, measureNoise, calibration.begin, calibration.cancel, and buildDictionary.
 * M2B adds setInputGain, and includes the analysis-rate PCM on the noise result.
 * M3A adds loadProfileSession, resetTracker, subscribeFrames, frameSummary, event, offlineBatch, and engineReady.
 * M3B adds getFrame, getTraceRange, startRecording, stopRecording, and the trace fields on analyzeOffline.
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
  /** Replace the capture gain and rebuild the front-end on the next chunk. */
  | { type: "setInputGain"; inputGain: number }
  /**
   * Merge into the current detector config.
   * `revision` lets the worker ignore a reply that a newer request has already superseded.
   */
  | { type: "setConfig"; config: DeepPartial<DetectorConfig>; revision?: number }
  /** Begin emitting frames from the attached capture. */
  | { type: "startLive" }
  /** Stop emitting frames. Capture buffers are still recycled. */
  | { type: "stopLive" }
  /**
   * Run the front-end over a whole buffer. `pcm` is transferred.
   * `traceKey` keeps an offline trace store so `getFrame` can recompute that run.
   * `configOverride` and `backend` apply only to this run.
   */
  | {
      type: "analyzeOffline";
      requestId: number;
      pcm: Float32Array;
      sampleRate: number;
      captureSpectra: boolean;
      traceKey?: string;
      configOverride?: DeepPartial<DetectorConfig>;
      backend?: SolverBackendName;
    }
  /**
   * Score labelled chord clips with one solver. Development calls must carry only development labels.
   * Validation calls are rejected until `frozen` is set.
   */
  | {
      type: "scoreChordClips";
      requestId: number;
      purpose: "development" | "validation";
      frozen: boolean;
      clips: Array<{ id: string; pcm: Float32Array; sampleRate: number; label: ChordLabel }>;
      configOverride?: DeepPartial<DetectorConfig>;
      evaluation?: EvaluationSpec;
    }
  /** Recompute one stored frame. `source` is the live ring or an offline `traceKey`. */
  | {
      type: "getFrame";
      requestId: number;
      source: "live" | { traceKey: string };
      frameIndex: number;
      topN?: number;
    }
  /** Copy a span of stored frames. `to` is exclusive. */
  | {
      type: "getTraceRange";
      requestId: number;
      source: "live" | { traceKey: string };
      from: number;
      to: number;
    }
  /** Start accumulating source-rate mono PCM. `maxSec` caps the take (300 in the playground). */
  | { type: "startRecording"; maxSec: number }
  /** Stop the take and return the Int16 PCM plus the live events. */
  | { type: "stopRecording"; requestId: number }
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
    }
  /** Collect raw feature frames from the live capture. */
  | { type: "measureNoise"; requestId: number; durationMs: number }
  /** Toggle the 100 ms pitch probe on the analysis-rate tap. */
  | { type: "pitchProbe"; enabled: boolean }
  /** Arm the pluck segmenter. Requires a live capture. */
  | {
      type: "calibration.begin";
      requestId: number;
      position: Position;
      intensity: Intensity;
      expectedHz: number;
      armDelayMs: number;
      noiseRms: number;
      noiseFloor: Float32Array | null;
      cfg: CalibrationConfig;
    }
  /** Drop the armed segmenter. */
  | { type: "calibration.cancel" }
  /** Re-extract stored plucks. The PCM is already at the analysis rate. */
  | {
      type: "extractFromAudio";
      requestId: number;
      feature: FeatureConfig;
      cfg: CalibrationConfig;
      items: Array<{ pluckId: string; pcm: Int16Array; onsetIndex: number; sustainEndIndex: number }>;
    }
  /** Build a compiled dictionary. Leakage solves use a frozen clock. */
  | { type: "buildDictionary"; requestId: number; input: TemplateBuildInput }
  /** Install a compiled dictionary. `loadSyntheticDictionary` stays available. */
  | { type: "loadDictionary"; requestId: number; dictionary: CompiledDictionary }
  /** Build the live detection engine on the solver installed by `loadDictionary`. */
  | {
      type: "loadProfileSession";
      requestId: number;
      profile: Pick<GuitarProfile, "id" | "strings" | "referenceA4Hz">;
      session: { noiseFloor: Float32Array | null; noiseRms: number | null; severeWarnings: boolean } | null;
    }
  /** Clear tracker state without emitting `note_off`. */
  | { type: "resetTracker" }
  /** Opt in to `frameSummary`. `positionActivations` is copied and transferred only when true. */
  | { type: "subscribeFrames"; summaries: boolean; positionActivations: boolean };

/** Worker → main thread. */
export type WorkerOutbound =
  /** Init finished. `simd` is the engine probe, `backend` is the solver that probe selected. */
  | { type: "ready"; requestId: number; backend: "none" | SolverBackendName; simd: boolean }
  /** Compact frame. Posted only while `subscribeFrames` is on. */
  | { type: "frameSummary"; summary: FrameSummary; positionActivations?: Float32Array }
  /** A note or chord from the live engine. Always posted. */
  | { type: "event"; event: DetectorEvent }
  /** Offline engine batch, every 256 frames, then the remainder before `offlineDone`. */
  | { type: "offlineBatch"; requestId: number; summaries: FrameSummary[]; events: DetectorEvent[] }
  /** `loadProfileSession` finished. */
  | { type: "engineReady"; requestId: number; P: number; K: number; positionKeys: CellKey[] }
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
      featureMsP99: number;
      decodeMsP50: number;
      decodeMsP95: number;
      decodeMsP99: number;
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
      refitCount?: number;
      searchIncompleteFrames?: number;
      objectiveResidual?: number;
      objectiveLambda?: number;
      objectiveTemporal?: number;
    }
  /** `loadSyntheticDictionary` finished. `backend` is the one that was instantiated. */
  | { type: "dictionaryLoaded"; requestId: number; K: number; backend: SolverBackendName }
  /** `benchmark` finished. */
  | { type: "benchmarkResult"; requestId: number; results: BenchResult[] }
  /** Offline analysis crossed another 5% of the buffer. */
  | { type: "offlineProgress"; requestId: number; done: number; total: number }
  /** Offline analysis finished. `durationMs` is processing time. */
  | { type: "offlineDone"; requestId: number; frames: number; durationMs: number }
  /** Compact scores for `scoreChordClips`. Summaries stay in the worker. */
  | { type: "chordScoreResult"; requestId: number; clips: Array<{ id: string; score: ChordClipScore }> }
  /** One stored frame, recomputed from analysis-rate samples. Arrays are transferred. */
  | {
      type: "frameDetail";
      requestId: number;
      frameIndex: number;
      observed: Float32Array;
      reconstructed: Float32Array;
      residual: Float32Array;
      h: Float32Array;
      contributions: Array<{ col: number; key: CellKey; variant: TemplateVariant; values: Float32Array }>;
      weightedObjective: number;
      binLo: number;
      binHz: number;
    }
  /** A copied span of a trace store. Activation arrays are transferred. */
  | {
      type: "traceRange";
      requestId: number;
      summaries: FrameSummary[];
      activations: Float32Array;
      positionActivations: Float32Array;
    }
  /** Source-rate mono take. `pcm` is transferred. */
  | {
      type: "recording";
      requestId: number;
      pcm: Int16Array;
      sampleRate: number;
      durationMs: number;
      liveEvents: DetectorEvent[];
    }
  /** The take reached `maxSec` and was stopped. A `recording` message follows or precedes it. */
  | { type: "recordingLimit" }
  /** A handler failed. The worker keeps running. */
  | { type: "error"; stage: string; message: string; requestId?: number }
  /** The worker applied a `setConfig` on the install queue. `config` is the effective snapshot. */
  | { type: "configApplied"; revision: number; config: DetectorConfig }
  /** `measureNoise` finished. `spectrum`, `frames`, and `pcm` are transferred. */
  | {
      type: "noise";
      requestId: number;
      spectrum: Float32Array;
      rms: number;
      frames: Float32Array;
      n: number;
      /** Analysis-rate silence, same clock as the measured frames. */
      pcm: Int16Array;
    }
  /** Latest pitch-probe window. */
  | { type: "pitch"; hz: number | null; confidence: number; rms: number; timeMs: number }
  /** The segmenter is armed. */
  | { type: "calibration.armed"; requestId: number }
  /** One captured pluck. The worker disarms after this message. */
  | {
      type: "calibration.pluck";
      requestId: number;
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
      /** Length F. Mean sustain spectrum. */
      sustainSpectrum: Float32Array;
      /** RMS per hop from the onset through usable sustain. */
      sustainEnvelope: Float32Array;
      featureFingerprint: string;
    }
  /** `extractFromAudio` finished. */
  | {
      type: "extracted";
      requestId: number;
      items: Array<{
        pluckId: string;
        attack: Float32Array;
        attackCount: number;
        sustain: Float32Array;
        sustainCount: number;
        sustainSpectrum: Float32Array;
        sustainEnvelope: Float32Array;
        featureFingerprint: string;
      }>;
    }
  /** `buildDictionary` progress. One step per noise frame. */
  | { type: "buildProgress"; requestId: number; done: number; total: number }
  /** `buildDictionary` finished. */
  | { type: "dictionaryBuilt"; requestId: number; dictionary: CompiledDictionary; report: BuildReport };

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
