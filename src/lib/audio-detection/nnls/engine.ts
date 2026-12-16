import { alternativesFor } from "@/lib/audio-detection/calibration/duplicate-pitches";
import type { DetectorEvent, FrameSummary } from "@/lib/audio-detection/detector/detector";
import { FeatureFrontend, type FeatureChunk, type FeatureFrame } from "@/lib/audio-detection/dsp/frontend";
import type { Onset } from "@/lib/audio-detection/dsp/onset";
import type { CompiledDictionary } from "@/lib/audio-detection/profiles/schema";
import { DEFAULT_CALIBRATION_CONFIG, effectiveTemporalMu, mergeDetectorConfig, type DeepPartial, type DetectorConfig } from "@/lib/audio-detection/shared/config";
import { featureBinRange } from "@/lib/audio-detection/shared/fingerprint";
import type { GuitarProfile } from "@/lib/audio-detection/shared/types";
import { midiAt, parsePositionKey, positionKey } from "@/lib/audio-detection/shared/tuning";
import { createDecoder } from "./decoder";
import type { NnlsSolver, SolverParams } from "./solver-types";
import { StringTracker } from "./string-tracker";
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

export type OnsetMuMode = "none" | "position" | "global";

/**
 * Full continuity, then a lighter weight where this frame's raw activation rose.
 * A broadband onset that matches no position scales every weight.
 */
export function applyOnsetMu(args: {
  baseMu: number;
  onsetScale: number;
  onset: boolean;
  activation: ArrayLike<number>;
  zPrev: ArrayLike<number>;
  out: Float64Array;
}): OnsetMuMode {
  const count = args.out.length;
  if (!(args.baseMu > 0)) {
    args.out.fill(0);
    return "none";
  }
  args.out.fill(args.baseMu);
  if (!args.onset) return "none";
  const rose = new Uint8Array(count);
  let any = false;
  for (let position = 0; position < count; position++) {
    const current = args.activation[position] ?? 0;
    const previous = args.zPrev[position] ?? 0;
    const rise = current - previous;
    const floor = Math.max(1e-4, 0.15 * Math.max(current, previous));
    if (current > previous && rise > floor) {
      rose[position] = 1;
      any = true;
    }
  }
  const scale = args.onsetScale;
  if (!any) {
    for (let position = 0; position < count; position++) args.out[position] = args.baseMu * scale;
    return "global";
  }
  for (let position = 0; position < count; position++) {
    if (rose[position]) args.out[position] = args.baseMu * scale;
  }
  return "position";
}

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
  private tracker: NoteTracker | StringTracker;
  private readonly now: () => number;
  private readonly columnPosition: Int32Array;
  private readonly zPrev: Float64Array;
  private readonly muScratch: Float64Array;
  private haveHistory = false;
  private previousSelection: Array<number | null> = [null, null, null, null, null, null, null];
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
    this.now = opts.now ?? (() => performance.now());
    this.columnPosition = new Int32Array(this.K);
    this.columnPosition.fill(-1);
    const positionColumns = opts.dictionary.positionColumns;
    for (let position = 0; position < this.P; position++) {
      const attack = positionColumns[position * 2] ?? -1;
      const sustain = positionColumns[position * 2 + 1] ?? -1;
      if (attack >= 0 && attack < this.K) this.columnPosition[attack] = position;
      if (sustain >= 0 && sustain < this.K) this.columnPosition[sustain] = position;
    }
    this.zPrev = new Float64Array(this.P);
    this.muScratch = new Float64Array(this.P);
    this.decoder = createDecoder({
      dictionary: opts.dictionary,
      profile: opts.profile,
      cfg: this.config.decoder,
      alternatives: alternativeIndices(opts.dictionary, opts.profile),
    });
    this.tracker = this.makeTracker(this.config.tracker);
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
    const previous = this.config;
    const next = mergeDetectorConfig(this.config, partial);
    this.config = { ...this.config, solver: next.solver, decoder: next.decoder, tracker: next.tracker };
    this.decoder.setConfig(this.config.decoder);
    if (previous.tracker.perString !== next.tracker.perString) this.tracker = this.makeTracker(next.tracker);
    else this.tracker.setConfig(this.config.tracker);
    if (solverObjectiveChanged(previous.solver, next.solver)) {
      this.solver.reset();
      this.clearHistory();
    }
    if (trackerPolicyChanged(previous.tracker, next.tracker) || previous.decoder.constrained !== next.decoder.constrained) {
      this.tracker.reset();
      this.clearHistory();
      this.emitDiscontinuity("config");
    }
  }

  /** Drops tracker and solver state without emitting note-off events. */
  resetTracking(reason: "config" | "profile" | "hop"): void {
    this.tracker.reset();
    this.solver.reset();
    this.clearHistory();
    this.emitDiscontinuity(reason);
  }

  setHop(hop: number): void {
    if (hop === this.config.feature.hop) return;
    this.config = { ...this.config, feature: { ...this.config.feature, hop } };
    this.frontend = this.buildFrontend();
    this.applyNoise();
    this.tracker.reset();
    this.clearHistory();
    this.emitDiscontinuity("hop");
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
    this.clearHistory();
    this.lastTimeMs = 0;
    this.rebindObservation();
  }

  private makeTracker(cfg: DetectorConfig["tracker"]): NoteTracker | StringTracker {
    const opts = { now: this.now, idPrefix: "n" };
    return cfg.perString ? new StringTracker(cfg, opts) : new NoteTracker(cfg, opts);
  }

  private clearHistory(): void {
    this.haveHistory = false;
    this.zPrev.fill(0);
    this.previousSelection = [null, null, null, null, null, null, null];
    this.solver.setTemporal(null);
  }

  private emitDiscontinuity(reason: "config" | "profile" | "hop"): void {
    this.sinks.onEvent?.({ type: "detector_discontinuity", timeMs: this.lastTimeMs, reason });
  }

  private onsetInWindow(timeMs: number): boolean {
    const age = timeMs - this.lastOnsetMs;
    return Number.isFinite(this.lastOnsetMs) && age >= 0 && age <= this.config.tracker.onsetWindowMs;
  }

  private aggregatePositions(h: ArrayLike<number>): Float64Array {
    const activation = new Float64Array(this.P);
    for (let column = 0; column < this.K; column++) {
      const position = this.columnPosition[column] ?? -1;
      const value = h[column] ?? 0;
      if (position >= 0 && position < this.P && value > 0) activation[position] += value;
    }
    return activation;
  }

  private bindTemporal(timeMs: number, gap: boolean, activation?: ArrayLike<number>): OnsetMuMode {
    const weight = effectiveTemporalMu(this.config.solver);
    if (gap || !this.haveHistory || !(weight > 0)) {
      this.solver.setTemporal(null);
      return "none";
    }
    let mode: OnsetMuMode = "none";
    if (activation) {
      mode = applyOnsetMu({
        baseMu: weight,
        onsetScale: this.config.solver.onsetMuScale,
        onset: this.onsetInWindow(timeMs),
        activation,
        zPrev: this.zPrev,
        out: this.muScratch,
      });
    } else {
      this.muScratch.fill(weight);
    }
    this.solver.setTemporal({
      mu: this.muScratch,
      zPrev: this.zPrev,
      columnPosition: this.columnPosition,
    });
    return mode;
  }

  private rememberHistory(gap: boolean, status: string, decoded: { selectionByString: Array<number | null>; refitActivations: Float32Array; positionActivations: Float32Array }): void {
    if (gap || status === "silent" || status === "invalid") {
      this.clearHistory();
      return;
    }
    this.previousSelection = decoded.selectionByString.slice();
    const source = this.config.decoder.constrained ? decoded.refitActivations : decoded.positionActivations;
    for (let position = 0; position < this.P; position++) this.zPrev[position] = source[position] ?? 0;
    this.haveHistory = true;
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
    let onsetMu = this.bindTemporal(frame.timeMs, frame.gapBefore);
    const warm = this.config.solver.warmStart && !frame.gapBefore;
    let solved = this.solver.solve(solverParams(this.config.solver), warm);
    if (onsetMu === "none" && !frame.gapBefore && this.haveHistory && effectiveTemporalMu(this.config.solver) > 0 && solved.status === "ok") {
      onsetMu = this.bindTemporal(frame.timeMs, false, this.aggregatePositions(this.solver.solution()));
      const scale = this.config.solver.onsetMuScale;
      if (onsetMu !== "none" && scale !== 1) {
        solved = this.solver.solve(solverParams(this.config.solver), true);
      }
    }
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
      previousSelection: this.previousSelection,
      deterministicBudget: this.mode === "offline",
      tol: this.config.solver.tol,
    });
    this.tracker.step(
      { frameIndex: frame.frameIndex, timeMs: frame.timeMs, gapBefore: frame.gapBefore, decode: decoded },
      (event) => this.sinks.onEvent?.(event),
    );
    const decodeMs = performance.now() - decodeStarted;
    this.lastTimeMs = frame.timeMs;
    this.rememberHistory(frame.gapBefore, solved.status, decoded);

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
      refitActivations: Float32Array.from(decoded.refitActivations),
      searchIncomplete: decoded.searchIncomplete,
      refitCount: decoded.refitCount,
      tracked: this.config.tracker.perString && this.tracker instanceof StringTracker ? this.tracker.snapshot() : undefined,
      objectiveParts: {
        residual: 0.5 * solved.residual2,
        temporal: solved.temporal ?? 0,
        lambda: solved.objective - 0.5 * solved.residual2 - (solved.temporal ?? 0),
      },
      onsetMu,
      stringEvidence: decoded.stringEvidence,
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

function solverObjectiveChanged(previous: DetectorConfig["solver"], next: DetectorConfig["solver"]): boolean {
  return (
    previous.backend !== next.backend ||
    previous.lambdaMode !== next.lambdaMode ||
    previous.alpha !== next.alpha ||
    previous.lambdaAbs !== next.lambdaAbs ||
    previous.maxSweeps !== next.maxSweeps ||
    previous.tol !== next.tol ||
    previous.warmStart !== next.warmStart ||
    previous.temporalMu !== next.temporalMu ||
    previous.onsetMuScale !== next.onsetMuScale ||
    previous.temporalEnabled !== next.temporalEnabled
  );
}

function trackerPolicyChanged(previous: DetectorConfig["tracker"], next: DetectorConfig["tracker"]): boolean {
  return JSON.stringify(previous) !== JSON.stringify(next);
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
