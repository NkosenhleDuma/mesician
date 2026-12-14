import { alternativesFor } from "@/lib/audio-detection/calibration/duplicate-pitches";
import type { DetectorEvent, FrameSummary } from "@/lib/audio-detection/detector/detector";
import { FeatureFrontend, type FeatureChunk, type FeatureFrame } from "@/lib/audio-detection/dsp/frontend";
import type { Onset } from "@/lib/audio-detection/dsp/onset";
import type { CompiledDictionary } from "@/lib/audio-detection/profiles/schema";
import { DEFAULT_CALIBRATION_CONFIG, mergeDetectorConfig, type DeepPartial, type DetectorConfig } from "@/lib/audio-detection/shared/config";
import { featureBinRange } from "@/lib/audio-detection/shared/fingerprint";
import type { GuitarProfile } from "@/lib/audio-detection/shared/types";
import { midiAt, parsePositionKey, positionKey } from "@/lib/audio-detection/shared/tuning";
import { createDecoder } from "./decoder";
import type { NnlsSolver, SolverParams } from "./solver-types";
import { NoteTracker } from "./tracker";

export class EngineConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EngineConfigError";
  }
}

export interface EngineSession {
  noiseFloor: Float32Array | null;
  noiseRms: number | null;
  severeWarnings: boolean;
}

export interface EngineOptions {
  dictionary: CompiledDictionary;
  profile: Pick<GuitarProfile, "id" | "strings" | "referenceA4Hz">;
  config: DetectorConfig;
  /** Fingerprint of `config.feature`. Compared with `dictionary.featureFingerprint`. */
  featureFingerprint: string;
  solver: NnlsSolver;
  sourceRate: number;
  mode: "live" | "offline";
  session?: EngineSession;
  /** `emittedAtMs` clock. Offline runs and tests pass a deterministic function. */
  now?: () => number;
  inputGain?: number;
}

export interface EngineSinks {
  onSummary?(summary: FrameSummary): void;
  onEvent?(event: DetectorEvent): void;
  /** `h`, `b`, and `positionActivations` are views valid only during the callback. */
  onFrameData?(
    frameIndex: number,
    h: Float64Array,
    b: Float32Array,
    positionActivations: Float32Array,
    span: { startSample: number; endSample: number },
  ): void;
  onOnset?(onset: Onset & { timeMs: number }): void;
}

type SampleTap = (samples: Float32Array, count: number, firstAnalysisSample: number) => void;

/**
 * One decode path for live input, offline analysis, and later benchmarks.
 * Live mode defers frames; call `flush` after a batch so the lag window matches the worker.
 */
export class DetectionEngine {
  readonly P: number;
  readonly K: number;
  private config: DetectorConfig;
  private readonly solver: NnlsSolver;
  private readonly dictionary: CompiledDictionary;
  private readonly mode: "live" | "offline";
  private sourceRate: number;
  private readonly session: EngineSession | undefined;
  private readonly decoder: ReturnType<typeof createDecoder>;
  private readonly tracker: NoteTracker;
  private frontend: FeatureFrontend;
  private inputGain: number;
  private sampleTap: SampleTap | null = null;
  private featureMs = 0;
  private lastTimeMs = 0;
  /** Audio-context milliseconds of the latest onset. NaN until one arrives. */
  private lastOnsetMs = Number.NaN;
  private sinks: EngineSinks = {};
  private boundObservation: Float32Array;

  constructor(opts: EngineOptions) {
    if (opts.featureFingerprint !== opts.dictionary.featureFingerprint) {
      throw new EngineConfigError("feature fingerprint does not match the dictionary");
    }
    const grid = featureBinRange(opts.config.feature);
    if (opts.dictionary.F !== grid.F || opts.dictionary.columns.length !== opts.dictionary.F * opts.dictionary.K) {
      throw new EngineConfigError("dictionary F does not match the feature grid");
    }
    if (opts.solver.F !== opts.dictionary.F || opts.solver.K !== opts.dictionary.K) {
      throw new EngineConfigError("solver K does not match the dictionary");
    }

    this.config = {
      feature: { ...opts.config.feature },
      solver: { ...opts.config.solver },
      decoder: { ...opts.config.decoder },
      tracker: { ...opts.config.tracker },
    };
    this.solver = opts.solver;
    this.dictionary = opts.dictionary;
    this.mode = opts.mode;
    this.sourceRate = opts.sourceRate;
    this.session = opts.session;
    this.inputGain = opts.inputGain ?? 1;
    this.P = opts.dictionary.positionKeys.length;
    this.K = opts.dictionary.K;

    this.solver.dictionary().set(opts.dictionary.columns);
    this.solver.loadDictionary();
    this.boundObservation = this.solver.observation();
    this.decoder = createDecoder({
      dictionary: opts.dictionary,
      profile: opts.profile,
      cfg: this.config.decoder,
      alternatives: alternativeIndices(opts.dictionary, opts.profile),
    });
    this.tracker = new NoteTracker(this.config.tracker, { now: opts.now ?? (() => performance.now()) });
    this.frontend = this.buildFrontend();
    this.applyNoise();
  }

  pushChunk(chunk: FeatureChunk, sinks: EngineSinks): void {
    this.sinks = sinks;
    this.rebindObservation();
    this.frontend.pushChunk(
      chunk,
      (frame) => this.consume(frame),
      (onset) => {
        this.lastOnsetMs = onset.timeMs;
        this.tracker.addOnset(onset.timeMs, onset.flux);
        sinks.onOnset?.(onset);
      },
    );
  }

  /** Drop lagged live frames and emit what remains. Offline mode already emitted inside `pushChunk`. */
  flush(sinks: EngineSinks): void {
    this.sinks = sinks;
    this.rebindObservation();
    if (this.mode === "live") this.frontend.enforceLag();
    this.frontend.flushFrames((frame) => this.consume(frame));
  }

  setRuntimeConfig(partial: DeepPartial<Pick<DetectorConfig, "solver" | "decoder" | "tracker">>): void {
    const next = mergeDetectorConfig(this.config, partial);
    this.config = { ...this.config, solver: next.solver, decoder: next.decoder, tracker: next.tracker };
    this.decoder.setConfig(this.config.decoder);
    this.tracker.setConfig(this.config.tracker);
  }

  setHop(hop: number): void {
    if (hop === this.config.feature.hop) return;
    this.config = { ...this.config, feature: { ...this.config.feature, hop } };
    this.frontend = this.buildFrontend();
    this.applyNoise();
  }

  setInputGain(inputGain: number): void {
    if (inputGain === this.inputGain) return;
    this.inputGain = inputGain;
    this.frontend = this.buildFrontend();
    this.applyNoise();
  }

  setSourceRate(sourceRate: number): void {
    if (sourceRate === this.sourceRate) return;
    this.sourceRate = sourceRate;
    this.frontend = this.buildFrontend();
    this.applyNoise();
  }

  setSampleTap(cb: SampleTap | null): void {
    this.sampleTap = cb;
    this.frontend.setSampleTap(cb);
  }

  stats(): { framesOut: number; framesDropped: number; gaps: number } {
    return this.frontend.stats();
  }

  finish(sinks: EngineSinks): void {
    this.tracker.finish(this.lastTimeMs, (event) => sinks.onEvent?.(event));
  }

  reset(): void {
    this.tracker.reset();
    this.solver.reset();
    this.frontend.reset();
    this.lastTimeMs = 0;
    this.rebindObservation();
  }

  private buildFrontend(): FeatureFrontend {
    const frontend = new FeatureFrontend(
      {
        feature: this.config.feature,
        sourceRate: this.sourceRate,
        maxLagHops: this.mode === "live" ? 4 : Infinity,
        inputGain: this.inputGain,
        deferFrames: this.mode === "live",
        onFeatureMs: (ms) => {
          this.featureMs = ms;
        },
      },
      this.solver.observation(),
    );
    this.boundObservation = this.solver.observation();
    if (this.sampleTap) frontend.setSampleTap(this.sampleTap);
    return frontend;
  }

  private applyNoise(): void {
    const floor = this.session?.noiseFloor ?? this.dictionary.noiseFloor;
    const rms = this.session?.noiseRms ?? this.dictionary.noiseRms;
    this.frontend.setNoiseFloor(floor, Number.isFinite(rms) ? rms : null);
    this.frontend.setWeights(this.dictionary.weights);
    let norm = this.dictionary.noiseNorm;
    const sessionRms = this.session?.noiseRms;
    if (
      sessionRms != null &&
      sessionRms > 0 &&
      this.dictionary.noiseRms > 0 &&
      Number.isFinite(sessionRms)
    ) {
      norm *= sessionRms / this.dictionary.noiseRms;
    }
    this.solver.setNoiseNorm(norm);
  }

  private rebindObservation(): void {
    const observation = this.solver.observation();
    if (observation === this.boundObservation) return;
    this.frontend.setFeatureOutput(observation);
    this.boundObservation = observation;
  }

  private consume(frame: FeatureFrame): void {
    const featureMs = this.featureMs;
    this.featureMs = 0;
    const solverStarted = performance.now();
    const solved = this.solver.solve(solverParams(this.config.solver), !frame.gapBefore);
    const solverMs = performance.now() - solverStarted;
    this.rebindObservation();

    const decodeStarted = performance.now();
    const lowFlux =
      Number.isFinite(this.lastOnsetMs) && frame.timeMs - this.lastOnsetMs >= DEFAULT_CALIBRATION_CONFIG.sustainStartMs;
    const decoded = this.decoder.decode({
      h: this.solver.solution(),
      solve: solved,
      solver: this.solver,
      sessionSevere: this.session?.severeWarnings ?? false,
      lowFlux,
    });
    this.tracker.step(
      { frameIndex: frame.frameIndex, timeMs: frame.timeMs, gapBefore: frame.gapBefore, decode: decoded },
      (event) => this.sinks.onEvent?.(event),
    );
    const decodeMs = performance.now() - decodeStarted;
    this.lastTimeMs = frame.timeMs;

    const summary: FrameSummary = {
      frameIndex: frame.frameIndex,
      timeMs: frame.timeMs,
      gapBefore: frame.gapBefore,
      rms: frame.rms,
      solverStatus: solved.status,
      iterations: solved.iterations,
      converged: solved.status === "ok",
      kkt: solved.kkt,
      objective: solved.objective,
      relativeResidual: decoded.relativeResidual,
      gated: decoded.gated,
      gateReason: decoded.gateReason,
      positions: decoded.inspection,
      pitches: decoded.pitches,
      timings: { featureMs, solverMs, decodeMs },
    };
    this.sinks.onSummary?.(summary);
    this.sinks.onFrameData?.(
      frame.frameIndex,
      this.solver.solution(),
      this.solver.observation(),
      decoded.positionActivations,
      { startSample: frame.startSample, endSample: frame.endSample },
    );
  }
}

function solverParams(solver: DetectorConfig["solver"]): SolverParams {
  return {
    lambdaMode: solver.lambdaMode,
    alpha: solver.alpha,
    lambdaAbs: solver.lambdaAbs,
    maxSweeps: solver.maxSweeps,
    tol: solver.tol,
    timeBudgetMs: solver.timeBudgetMs,
    silenceGateFactor: solver.silenceGateFactor,
  };
}

function alternativeIndices(
  dictionary: CompiledDictionary,
  profile: Pick<GuitarProfile, "strings">,
): number[][] {
  const indexOf = new Map<string, number>();
  dictionary.positionKeys.forEach((key, index) => indexOf.set(key, index));
  return dictionary.positionKeys.map((key) => {
    const parsed = parsePositionKey(key);
    const midi = midiAt(profile, parsed.string, parsed.fret);
    const indices: number[] = [];
    for (const alt of alternativesFor(profile, { string: parsed.string, fret: parsed.fret, pitchMidi: midi })) {
      const index = indexOf.get(positionKey(alt));
      if (index !== undefined) indices.push(index);
    }
    return indices;
  });
}
