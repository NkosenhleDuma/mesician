/// <reference lib="webworker" />

import { replayLabelledClips } from "@/lib/audio-detection/calibration/chord-replay";
import { assertDependencies, assertLocked, assertSearchAccess } from "@/lib/audio-detection/calibration/chord-search";
import { extractPluckFrames, rmsEnvelope } from "@/lib/audio-detection/calibration/frames";
import { NoiseMeasurer, probePitchWindow } from "@/lib/audio-detection/calibration/noise";
import { floatToInt16, int16ToFloat } from "@/lib/audio-detection/calibration/pcm";
import { assessPluck } from "@/lib/audio-detection/calibration/quality";
import { PluckSegmenter, type CapturedPluck } from "@/lib/audio-detection/calibration/segmenter";
import { buildDictionary } from "@/lib/audio-detection/calibration/template-builder";
import type { DetectorEvent, FrameSummary } from "@/lib/audio-detection/detector/detector";
import { benchmarkFrames, percentileOf, type BenchResult } from "@/lib/audio-detection/nnls/benchmark";
import { DetectionEngine, type EngineSession, type EngineSinks } from "@/lib/audio-detection/nnls/engine";
import { createTsSolver } from "@/lib/audio-detection/nnls/solver-ts";
import { createBestSolver, loadWasmModule, simdSupported, wasmModuleUrl } from "@/lib/audio-detection/nnls/solver-wasm";
import type { NnlsSolver, SolverParams } from "@/lib/audio-detection/nnls/solver-types";
import {
  DEFAULT_HARMONIC_GRID,
  synthHarmonicDictionary,
  type HarmonicGrid,
} from "@/lib/audio-detection/nnls/synthetic-dictionary";
import type { CompiledDictionary } from "@/lib/audio-detection/profiles/schema";
import {
  DEFAULT_DETECTOR_CONFIG,
  mergeDetectorConfig,
  type CalibrationConfig,
  type DeepPartial,
  type DetectorConfig,
  type SolverConfig,
} from "@/lib/audio-detection/shared/config";
import { canonicalFeatureJson, featureBinRange, featureFingerprint } from "@/lib/audio-detection/shared/fingerprint";
import type { GuitarProfile, Intensity, Position, SolverBackendName } from "@/lib/audio-detection/shared/types";
import { TraceStore } from "@/lib/audio-detection/debug/trace-store";
import { Fft, hannPeriodic } from "@/lib/audio-detection/dsp/fft";
import { FeatureExtractor } from "@/lib/audio-detection/dsp/features";
import { FeatureFrontend, type FeatureFrame } from "@/lib/audio-detection/dsp/frontend";
import type { Onset } from "@/lib/audio-detection/dsp/onset";
import type { PcmChunkMessage, WorkerInbound, WorkerOutbound } from "./protocol";

const FEATURE_HISTORY = 256;
const SOLVER_HISTORY = 256;
const SPECTRUM_MS = 100;
const OFFLINE_BATCH = 256;
const TELEMETRY_MS = 1000;

let config: DetectorConfig = DEFAULT_DETECTOR_CONFIG;
let requestedConfigRevision = 0;
let wasmBaseUrl = "/wasm";
let binLo = featureBinRange(config.feature).binLo;
let inited = false;

let capturePort: MessagePort | null = null;
let sourceRate = 0;
let inputGain = 1;
let live = false;
let frontend: FeatureFrontend | null = null;
let frontendKey = "";

let noiseSpectrum: Float32Array | null = null;
let noiseRms: number | null = null;

let liveSolver: NnlsSolver | null = null;
let dictionaryColumns: Float32Array | null = null;
let dictionaryK = 0;
let dictionarySeed = 1;
let dictionaryGridKey = "";
let dictionaryKind: "synthetic" | "compiled" = "synthetic";
let dictionaryWeights: Float32Array | null = null;
let dictionaryNoiseFloor: Float32Array | null = null;
let dictionaryNoiseRms: number | null = null;
let dictionaryNoiseNorm = 0;
let compiled: CompiledDictionary | null = null;
let engine: DetectionEngine | null = null;
let liveProfile: Pick<GuitarProfile, "id" | "strings" | "referenceA4Hz"> | null = null;
let liveSession: EngineSession | null = null;
let profileSessionLoaded = false;
let subscribeSummaries = false;
let subscribeActivations = false;
let liveTrace: TraceStore | null = null;
let offlineStores: Array<{ key: string; store: TraceStore }> = [];
let activeOfflineId = 0;
let activeChordId = 0;
let detailFft: Fft | null = null;
let detailWindow: Float32Array | null = null;
let detailFftSize = 0;
let recording: { maxSamples: number; chunks: Int16Array[]; samples: number; events: DetectorEvent[] } | null = null;
let pendingSummary: FrameSummary | null = null;
let reportedBackend: SolverBackendName = "ts";
let coldNext = true;
let installTail: Promise<void> = Promise.resolve();

let rawFrames = false;
let noiseJob: { requestId: number; measurer: NoiseMeasurer } | null = null;
let noisePcm: Float32Array | null = null;
let noisePcmLength = 0;
let segmenter: PluckSegmenter | null = null;
let calibration: {
  requestId: number;
  position: Position;
  intensity: Intensity;
  expectedHz: number;
  noiseRms: number;
  noiseFloor: Float32Array | null;
  cfg: CalibrationConfig;
} | null = null;
let calibrationToken = 0;
let calibrationBusy = false;
let pitchProbe = false;
let lastAnalysisSample = 0;
let currentChunkClipped = false;
const PITCH_RING = 4096;
const pitchRing = new Float32Array(PITCH_RING);
let pitchPos = 0;
let pitchCount = 0;
let pitchSamples = 0;
let lastPitchMs = 0;

const pending: PcmChunkMessage[] = [];
let scheduled = false;
let maxPending = 0;
let lastAllocs = 0;
let newestSourceMs = 0;
let lastFrameMs = 0;
let hadFrame = false;

let spectrumOn = false;
let spectrumMaxHz: number | undefined;
let lastSpectrum = 0;
let lastTelemetry = 0;
let framesThisSecond = 0;

const featureMs = new Float64Array(FEATURE_HISTORY);
let featureCount = 0;
let featurePos = 0;

const solverMs = new Float64Array(SOLVER_HISTORY);
let solverCount = 0;
let solverPos = 0;
const decodeMs = new Float64Array(SOLVER_HISTORY);
let decodeCount = 0;
let decodePos = 0;
let windowSolves = 0;
let windowMaxIter = 0;
let windowBudget = 0;
let windowSilent = 0;
let windowRefits = 0;
let windowIncomplete = 0;
let windowResidual = 0;
let windowLambda = 0;
let windowTemporal = 0;

function post(message: WorkerOutbound, transfer?: Transferable[]): void {
  if (transfer && transfer.length > 0) self.postMessage(message, transfer);
  else self.postMessage(message);
}

function fail(stage: string, err: unknown, requestId?: number): void {
  const message = err instanceof Error ? err.message : String(err);
  post(requestId === undefined ? { type: "error", stage, message } : { type: "error", stage, message, requestId });
}

function noteFeatureMs(ms: number): void {
  featureMs[featurePos] = ms;
  featurePos = (featurePos + 1) % FEATURE_HISTORY;
  if (featureCount < FEATURE_HISTORY) featureCount += 1;
}

function noteDecodeMs(ms: number): void {
  decodeMs[decodePos] = ms;
  decodePos = (decodePos + 1) % SOLVER_HISTORY;
  if (decodeCount < SOLVER_HISTORY) decodeCount += 1;
}

function noteSolver(result: { solveMs: number; status: string }): void {
  solverMs[solverPos] = result.solveMs;
  solverPos = (solverPos + 1) % SOLVER_HISTORY;
  if (solverCount < SOLVER_HISTORY) solverCount += 1;
  windowSolves += 1;
  if (result.status === "maxIter") windowMaxIter += 1;
  else if (result.status === "budget") windowBudget += 1;
  else if (result.status === "silent") windowSilent += 1;
}

function solverParams(solver: SolverConfig): SolverParams {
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

function featureGrid(): HarmonicGrid {
  const range = featureBinRange(config.feature);
  return {
    F: range.F,
    binLo: range.binLo,
    analysisRate: config.feature.analysisRate,
    fftSize: config.feature.fftSize,
    fMaxHz: config.feature.fMaxHz,
  };
}

function featureGridKey(): string {
  const grid = featureGrid();
  return `${grid.F}:${grid.binLo}:${grid.analysisRate}:${grid.fftSize}:${grid.fMaxHz}`;
}

function rate(count: number): number {
  return windowSolves === 0 ? 0 : count / windowSolves;
}

function enqueueInstall(task: () => Promise<void>): Promise<void> {
  const run = installTail.then(task, task);
  installTail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function sessionSpectrum(): Float32Array | null {
  return noiseSpectrum ?? dictionaryNoiseFloor;
}

function sessionRms(): number | null {
  return noiseRms ?? dictionaryNoiseRms;
}

function applyExtractorState(active: FeatureFrontend): void {
  if (rawFrames) {
    active.setNoiseFloor(null, null);
    active.setWeights(null);
    return;
  }
  active.setNoiseFloor(sessionSpectrum(), sessionRms());
  active.setWeights(dictionaryWeights);
  liveSolver?.setNoiseNorm(dictionaryNoiseNorm);
}

function pushPitch(samples: Float32Array, count: number): void {
  for (let i = 0; i < count; i++) {
    pitchRing[pitchPos] = samples[i];
    pitchPos += 1;
    if (pitchPos === PITCH_RING) pitchPos = 0;
  }
  pitchCount = Math.min(PITCH_RING, pitchCount + count);
  pitchSamples += count;
  const now = performance.now();
  if (pitchCount < 2048 || now - lastPitchMs < 100) return;
  lastPitchMs = now;
  const window = new Float32Array(2048);
  const start = (pitchPos - 2048 + PITCH_RING) % PITCH_RING;
  for (let i = 0; i < 2048; i++) window[i] = pitchRing[(start + i) % PITCH_RING];
  const probed = probePitchWindow(window, config.feature.analysisRate);
  post({
    type: "pitch",
    hz: probed.hz,
    confidence: probed.confidence,
    rms: probed.rms,
    timeMs: (pitchSamples / config.feature.analysisRate) * 1000,
  });
}

function resetNoisePcm(): void {
  noisePcm = null;
  noisePcmLength = 0;
}

/** Copies analysis-rate samples. The tap buffer is only valid during the callback. */
function appendNoisePcm(samples: Float32Array, count: number): void {
  if (count <= 0) return;
  const next = noisePcmLength + count;
  if (!noisePcm || noisePcm.length < next) {
    const grown = new Float32Array(Math.max(next, (noisePcm?.length ?? 4096) * 2));
    if (noisePcm && noisePcmLength > 0) grown.set(noisePcm.subarray(0, noisePcmLength));
    noisePcm = grown;
  }
  noisePcm.set(samples.subarray(0, count), noisePcmLength);
  noisePcmLength = next;
}

function takeNoisePcm(): Int16Array {
  const length = noisePcmLength;
  const buffer = noisePcm;
  resetNoisePcm();
  if (!buffer || length <= 0) return new Int16Array(0);
  return floatToInt16(buffer.subarray(0, length));
}

function onAnalysisSamples(samples: Float32Array, count: number, first: number): void {
  lastAnalysisSample = first + count;
  if (liveTrace) liveTrace.pushSamples(samples, count, first);
  if (noiseJob) appendNoisePcm(samples, count);
  if (pitchProbe) pushPitch(samples, count);
  if (!segmenter) return;
  if (currentChunkClipped) segmenter.noteSourceClipped(first, count);
  segmenter.pushSamples(samples, count, first);
}

function bindSampleTap(active: FeatureFrontend): void {
  active.setSampleTap(onAnalysisSamples);
}

function clearCompiledMetadata(): void {
  dictionaryKind = "synthetic";
  dictionaryWeights = null;
  dictionaryNoiseFloor = null;
  dictionaryNoiseRms = null;
  dictionaryNoiseNorm = 0;
  compiled = null;
  engine = null;
  liveProfile = null;
  liveSession = null;
  profileSessionLoaded = false;
}

function bindFeatureOutput(active: FeatureFrontend): void {
  if (!liveSolver) return;
  if (liveSolver.F !== featureBinRange(config.feature).F) return;
  active.setFeatureOutput(liveSolver.observation());
}

function reportFallback(backend: SolverBackendName, reason: string | undefined): void {
  if (!reason) return;
  post({ type: "error", stage: "solver", message: `Fell back to ${backend}: ${reason}` });
}

async function preloadModules(): Promise<void> {
  const jobs = [loadWasmModule(wasmModuleUrl(wasmBaseUrl, "scalar"))];
  if (simdSupported()) jobs.push(loadWasmModule(wasmModuleUrl(wasmBaseUrl, "simd")));
  await Promise.all(jobs.map((job) => job.catch(() => undefined)));
}

async function installSolver(preferred: SolverConfig["backend"]): Promise<{ backend: SolverBackendName; fallbackReason?: string }> {
  const columns = dictionaryColumns;
  if (!columns) throw new Error("no dictionary is loaded");
  const grid = featureGrid();
  if (columns.length !== grid.F * dictionaryK) throw new Error("dictionary size does not match the feature grid");
  const created = await createBestSolver({
    wasmBaseUrl,
    preferred,
    F: grid.F,
    K: dictionaryK,
  });
  try {
    created.solver.dictionary().set(columns);
    created.solver.loadDictionary();
  } catch (err) {
    created.solver.dispose();
    throw err;
  }
  const previous = liveSolver;
  liveSolver = created.solver;
  reportedBackend = created.backend;
  coldNext = true;
  engine = null;
  if (frontend) bindFeatureOutput(frontend);
  previous?.dispose();
  return { backend: created.backend, fallbackReason: created.fallbackReason };
}

function frontendIdentity(): string {
  return `${sourceRate}:${inputGain}:${JSON.stringify(config.feature)}`;
}

function ensureFrontend(): FeatureFrontend | null {
  if (!live || !(sourceRate > 0)) return null;
  const key = frontendIdentity();
  if (!frontend || frontendKey !== key) {
    frontend = new FeatureFrontend({
      feature: config.feature,
      sourceRate,
      maxLagHops: 4,
      inputGain,
      deferFrames: true,
      onFeatureMs: noteFeatureMs,
    });
    frontend.setNoiseFloor(sessionSpectrum(), sessionRms());
    frontendKey = key;
    binLo = featureBinRange(config.feature).binLo;
    bindFeatureOutput(frontend);
    bindSampleTap(frontend);
    applyExtractorState(frontend);
  }
  return frontend;
}

function buildLiveEngine(): void {
  if (!compiled || !liveProfile || !liveSolver || !(sourceRate > 0)) return;
  const replacing = engine != null;
  engine = new DetectionEngine({
    dictionary: compiled,
    profile: liveProfile,
    config,
    featureFingerprint: compiled.featureFingerprint,
    solver: liveSolver,
    sourceRate,
    mode: "live",
    session: liveSession ?? undefined,
    inputGain,
    now: () => performance.now(),
  });
  engine.setSampleTap(onAnalysisSamples);
  if (replacing) {
    const event: DetectorEvent = { type: "detector_discontinuity", timeMs: lastFrameMs, reason: "profile" };
    post({ type: "event", event });
    if (recording) recording.events.push(cloneEvent(event));
  }
}

function liveSinks(): EngineSinks {
  return {
    onEvent(event) {
      post({ type: "event", event });
      if (recording) recording.events.push(cloneEvent(event));
    },
    onOnset(onset) {
      handleOnset(onset);
    },
    onSummary(summary) {
      framesThisSecond += 1;
      lastFrameMs = summary.timeMs;
      hadFrame = true;
      noteFeatureMs(summary.timings.featureMs);
      noteSolver({ solveMs: summary.timings.solverMs, status: summary.solverStatus });
      noteDecodeMs(summary.timings.decodeMs);
      windowRefits += summary.refitCount ?? 0;
      if (summary.searchIncomplete) windowIncomplete += 1;
      windowResidual += summary.objectiveParts?.residual ?? 0;
      windowLambda += summary.objectiveParts?.lambda ?? 0;
      windowTemporal += summary.objectiveParts?.temporal ?? 0;
      pendingSummary = summary;
    },
    onFrameData(_frameIndex, h, features, activations, span) {
      const summary = pendingSummary;
      pendingSummary = null;
      if (summary && liveTrace) liveTrace.appendFrame(summary, h, activations, span);
      if (summary) maybeSpectrum(features, summary.frameIndex, summary.timeMs);
      if (!summary || (!subscribeSummaries && !subscribeActivations)) return;
      if (subscribeActivations) {
        const copy = activations.slice();
        const buffer = arrayBufferOf(copy);
        post({ type: "frameSummary", summary, positionActivations: copy }, buffer ? [buffer] : undefined);
      } else {
        post({ type: "frameSummary", summary });
      }
    },
  };
}

function maybeSpectrum(features: Float32Array, frameIndex: number, timeMs: number): void {
  if (!spectrumOn) return;
  const now = performance.now();
  if (now - lastSpectrum < SPECTRUM_MS) return;
  lastSpectrum = now;
  const binHz = config.feature.analysisRate / config.feature.fftSize;
  let count = features.length;
  if (spectrumMaxHz !== undefined) {
    const maxBin = Math.floor(spectrumMaxHz / binHz);
    count = Math.max(0, Math.min(count, maxBin - binLo + 1));
  }
  const bins = features.slice(0, count);
  const binsBuffer = arrayBufferOf(bins);
  post(
    { type: "spectrumPeek", frameIndex, timeMs, binLo, binHz, bins },
    binsBuffer ? [binsBuffer] : undefined,
  );
}

function handleFrame(frame: FeatureFrame): void {
  framesThisSecond += 1;
  lastFrameMs = frame.timeMs;
  hadFrame = true;
  if (noiseJob) {
    if (noiseJob.measurer.pushFrame(frame.features, frame.rms)) finishNoise();
  } else if (!segmenter && liveSolver && liveSolver.observation() === frame.features) {
    const warm = !frame.gapBefore && !coldNext;
    coldNext = false;
    noteSolver(liveSolver.solve(solverParams(config.solver), warm));
  }
  maybeSpectrum(frame.features, frame.frameIndex, frame.timeMs);
}

function handleOnset(onset: Onset & { timeMs: number }): void {
  post({ type: "onset", sample: onset.sample, timeMs: onset.timeMs, flux: onset.flux });
}

function arrayBufferOf(view: ArrayBufferView): ArrayBuffer | null {
  const buffer = view.buffer;
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength === 0) return null;
  return buffer;
}

function recycle(chunk: PcmChunkMessage): void {
  const port = capturePort;
  const buffer = chunk.data ? arrayBufferOf(chunk.data) : null;
  if (!port || !buffer) return;
  try {
    const message: { type: "recycle"; buffer: ArrayBuffer } = { type: "recycle", buffer };
    port.postMessage(message, [buffer]);
  } catch {
    /* The buffer was already transferred. */
  }
}

function publishTelemetry(): void {
  const now = performance.now();
  const elapsed = Math.max(1, now - lastTelemetry);
  const statsSource = engine && !noiseJob && !segmenter ? engine : frontend;
  const stats = statsSource?.stats() ?? { framesOut: 0, framesDropped: 0, gaps: 0 };
  post({
    type: "telemetry",
    framesPerSec: (framesThisSecond * 1000) / elapsed,
    framesDropped: stats.framesDropped,
    gaps: stats.gaps,
    queueDepth: maxPending,
    featureMsP50: percentileOf(featureMs, featureCount, 0.5),
    featureMsP95: percentileOf(featureMs, featureCount, 0.95),
    featureMsP99: percentileOf(featureMs, featureCount, 0.99),
    decodeMsP50: percentileOf(decodeMs, decodeCount, 0.5),
    decodeMsP95: percentileOf(decodeMs, decodeCount, 0.95),
    decodeMsP99: percentileOf(decodeMs, decodeCount, 0.99),
    lagMs: hadFrame ? Math.max(0, newestSourceMs - lastFrameMs) : 0,
    chunkAllocs: lastAllocs,
    solverMsP50: percentileOf(solverMs, solverCount, 0.5),
    solverMsP95: percentileOf(solverMs, solverCount, 0.95),
    solverMsP99: percentileOf(solverMs, solverCount, 0.99),
    maxIterRate: rate(windowMaxIter),
    budgetRate: rate(windowBudget),
    silentRate: rate(windowSilent),
    backend: reportedBackend,
    refitCount: windowRefits,
    searchIncompleteFrames: windowIncomplete,
    objectiveResidual: windowResidual,
    objectiveLambda: windowLambda,
    objectiveTemporal: windowTemporal,
  });
  framesThisSecond = 0;
  windowSolves = 0;
  windowMaxIter = 0;
  windowBudget = 0;
  windowSilent = 0;
  windowRefits = 0;
  windowIncomplete = 0;
  windowResidual = 0;
  windowLambda = 0;
  windowTemporal = 0;
  maxPending = pending.length;
  lastTelemetry = now;
}

function maybeTelemetry(): void {
  if (!live) return;
  if (performance.now() - lastTelemetry < TELEMETRY_MS) return;
  publishTelemetry();
}

function drain(): void {
  scheduled = false;
  if (pending.length > maxPending) maxPending = pending.length;
  const batch = pending.splice(0, pending.length);
  const liveEngine = engine && !noiseJob && !segmenter ? engine : null;
  const active = liveEngine ? null : live ? ensureFrontend() : null;
  const sinks = liveEngine ? liveSinks() : null;
  for (const chunk of batch) {
    try {
      if (chunk.data && (liveEngine || active)) {
        lastAllocs = chunk.allocs;
        const endFrame = chunk.ctxFrameAtStart + chunk.data.length;
        newestSourceMs = (endFrame / sourceRate) * 1000;
        currentChunkClipped = chunk.clipped;
        const pcm = {
          data: chunk.data,
          startSample: chunk.startSample,
          ctxFrameAtStart: chunk.ctxFrameAtStart,
          gap: chunk.gap,
        };
        if (recording && chunk.data) appendRecording(chunk.data);
        if (liveEngine && sinks) {
          liveEngine.pushChunk(pcm, sinks);
        } else if (active) {
          active.pushChunk(pcm, handleFrame, (onset) => {
            handleOnset(onset);
            segmenter?.pushOnset(onset);
          });
          const captured = segmenter?.poll() ?? null;
          if (captured) void completeCalibration(captured);
        }
      }
    } catch (err) {
      fail("drain", err);
    } finally {
      recycle(chunk);
    }
  }
  if (liveEngine && sinks) {
    try {
      liveEngine.flush(sinks);
    } catch (err) {
      fail("drain", err);
    }
  } else if (active) {
    try {
      active.enforceLag();
      active.flushFrames(handleFrame);
    } catch (err) {
      fail("drain", err);
    }
  }
  maybeTelemetry();
}

function schedule(): void {
  if (scheduled) return;
  scheduled = true;
  setTimeout(drain, 0);
}

function asChunk(data: unknown): PcmChunkMessage | null {
  if (!data || typeof data !== "object") return null;
  const msg = data as PcmChunkMessage;
  if (msg.type !== "pcm" || !(msg.data instanceof Float32Array)) return null;
  return msg;
}

function onCaptureMessage(ev: MessageEvent): void {
  const chunk = asChunk(ev.data);
  if (!chunk) return;
  pending.push(chunk);
  if (pending.length > maxPending) maxPending = pending.length;
  schedule();
}

function detachCapture(): void {
  const leftover = pending.splice(0, pending.length);
  for (const chunk of leftover) recycle(chunk);
  if (capturePort) capturePort.onmessage = null;
  capturePort = null;
}

function requireInit(stage: string, requestId?: number): boolean {
  if (inited) return true;
  fail(stage, new Error("Worker is not initialised."), requestId);
  return false;
}

function resetSolverWindow(): void {
  solverCount = 0;
  solverPos = 0;
  decodeCount = 0;
  decodePos = 0;
  windowSolves = 0;
  windowMaxIter = 0;
  windowBudget = 0;
  windowSilent = 0;
}

async function probeSolver(requestId: number): Promise<void> {
  try {
    await preloadModules();
    const range = featureBinRange(config.feature);
    const probe = await createBestSolver({
      wasmBaseUrl,
      preferred: config.solver.backend,
      F: range.F,
      K: 2,
    });
    reportedBackend = probe.backend;
    const reason = probe.fallbackReason;
    probe.solver.dispose();
    inited = true;
    post({ type: "ready", requestId, backend: probe.backend, simd: probe.simd });
    reportFallback(probe.backend, reason);
  } catch (err) {
    fail("init", err, requestId);
  }
}

async function loadSynthetic(msg: Extract<WorkerInbound, { type: "loadSyntheticDictionary" }>): Promise<void> {
  const grid = featureGrid();
  clearCompiledMetadata();
  dictionaryColumns = synthHarmonicDictionary(msg.K, grid);
  dictionaryK = msg.K;
  dictionarySeed = msg.seed;
  dictionaryGridKey = featureGridKey();
  const installed = await installSolver(config.solver.backend);
  applyLiveExtractor();
  post({ type: "dictionaryLoaded", requestId: msg.requestId, K: msg.K, backend: installed.backend });
  reportFallback(installed.backend, installed.fallbackReason);
  publishTelemetry();
}

function benchmarkGrid(F: number): HarmonicGrid {
  const liveGrid = featureGrid();
  if (F === liveGrid.F) return liveGrid;
  return { ...DEFAULT_HARMONIC_GRID, F };
}

async function runBenchmark(msg: Extract<WorkerInbound, { type: "benchmark" }>): Promise<void> {
  if (!Number.isInteger(msg.frames) || msg.frames < 1) throw new Error("frames must be a positive integer");
  const params = solverParams(config.solver);
  const columns = synthHarmonicDictionary(msg.K, benchmarkGrid(msg.F));
  const results: BenchResult[] = [];
  for (const preferred of msg.backends) {
    const created = await createBestSolver({
      wasmBaseUrl,
      preferred,
      F: msg.F,
      K: msg.K,
    });
    try {
      created.solver.dictionary().set(columns);
      created.solver.loadDictionary();
      const stats = benchmarkFrames(created.solver, msg.frames, dictionarySeed, params);
      results.push({
        backend: created.backend,
        K: msg.K,
        F: msg.F,
        frames: msg.frames,
        ...stats,
      });
    } finally {
      created.solver.dispose();
    }
  }
  post({ type: "benchmarkResult", requestId: msg.requestId, results });
}

function handle(msg: WorkerInbound, ev: MessageEvent): void {
  switch (msg.type) {
    case "init": {
      config = mergeDetectorConfig(DEFAULT_DETECTOR_CONFIG, msg.config);
      wasmBaseUrl = msg.wasmBaseUrl || "/wasm";
      binLo = featureBinRange(config.feature).binLo;
      frontend = null;
      frontendKey = "";
      inited = false;
      void probeSolver(msg.requestId);
      return;
    }
    case "attachCapture": {
      if (!requireInit("attachCapture")) return;
      detachCapture();
      const port = msg.port ?? ev.ports?.[0];
      if (!port) throw new Error("attachCapture is missing its port");
      capturePort = port;
      sourceRate = msg.sourceSampleRate;
      inputGain = msg.inputGain;
      frontend = null;
      frontendKey = "";
      port.onmessage = onCaptureMessage;
      if (engine) {
        engine.setSourceRate(sourceRate);
        engine.setInputGain(inputGain);
      } else if (compiled && liveProfile && sourceRate > 0) {
        buildLiveEngine();
      }
      if (live && !engine) ensureFrontend();
      return;
    }
    case "detachCapture": {
      if (!requireInit("detachCapture")) return;
      detachCapture();
      return;
    }
    case "setInputGain": {
      if (!requireInit("setInputGain")) return;
      if (!Number.isFinite(msg.inputGain) || msg.inputGain <= 0) {
        fail("setInputGain", new Error("inputGain must be a positive finite number."));
        return;
      }
      if (msg.inputGain === inputGain) return;
      inputGain = msg.inputGain;
      frontend = null;
      frontendKey = "";
      engine?.setInputGain(inputGain);
      return;
    }
    case "setConfig": {
      if (!requireInit("setConfig")) return;
      const revision = msg.revision != null && msg.revision > 0 ? msg.revision : ++requestedConfigRevision;
      if (revision > requestedConfigRevision) requestedConfigRevision = revision;
      void enqueueInstall(() => applyRuntimeConfig(msg.config, revision)).catch((err) => fail("setConfig", err));
      return;
    }
    case "startLive": {
      if (!requireInit("startLive")) return;
      live = true;
      frontend = null;
      frontendKey = "";
      featureCount = 0;
      featurePos = 0;
      resetSolverWindow();
      hadFrame = false;
      newestSourceMs = 0;
      lastFrameMs = 0;
      framesThisSecond = 0;
      maxPending = pending.length;
      lastTelemetry = performance.now();
      lastSpectrum = 0;
      if (compiled && liveProfile && !engine && sourceRate > 0) buildLiveEngine();
      ensureLiveTrace(true);
      if (engine) {
        engine.reset();
        engine.setSampleTap(onAnalysisSamples);
      } else {
        coldNext = true;
        liveSolver?.reset();
        ensureFrontend();
      }
      return;
    }
    case "stopLive": {
      if (!requireInit("stopLive")) return;
      live = false;
      if (engine) {
        try {
          engine.finish(liveSinks());
        } catch (err) {
          fail("stopLive", err);
        }
      }
      frontend = null;
      frontendKey = "";
      if (noiseJob) {
        const requestId = noiseJob.requestId;
        noiseJob = null;
        rawFrames = false;
        resetNoisePcm();
        fail("measureNoise", new Error("Live capture stopped."), requestId);
      }
      if (calibration) {
        const requestId = calibration.requestId;
        dropCalibration();
        fail("calibration.begin", new Error("Live capture stopped."), requestId);
      }
      return;
    }
    case "setNoiseProfile": {
      if (!requireInit("setNoiseProfile")) return;
      noiseSpectrum = msg.spectrum;
      noiseRms = msg.rms;
      if (frontend) applyExtractorState(frontend);
      return;
    }
    case "subscribeSpectrum": {
      if (!requireInit("subscribeSpectrum")) return;
      spectrumOn = msg.enabled;
      spectrumMaxHz = msg.maxHz;
      return;
    }
    case "analyzeOffline": {
      if (!requireInit("analyzeOffline")) return;
      analyzeOffline(msg.requestId, msg.pcm, msg.sampleRate, {
        traceKey: msg.traceKey,
        configOverride: msg.configOverride,
        backend: msg.backend,
      });
      return;
    }
    case "scoreChordClips": {
      if (!requireInit("scoreChordClips", msg.requestId)) return;
      activeChordId = msg.requestId;
      void scoreChordClips(msg).catch((err) => {
        if (activeChordId === msg.requestId) fail("scoreChordClips", err, msg.requestId);
      });
      return;
    }
    case "getFrame": {
      if (!requireInit("getFrame", msg.requestId)) return;
      postFrameDetail(msg.requestId, msg.source, msg.frameIndex, msg.topN ?? 6);
      return;
    }
    case "getTraceRange": {
      if (!requireInit("getTraceRange", msg.requestId)) return;
      postTraceRange(msg.requestId, msg.source, msg.from, msg.to);
      return;
    }
    case "startRecording": {
      if (!requireInit("startRecording")) return;
      startRecording(msg.maxSec);
      return;
    }
    case "stopRecording": {
      if (!requireInit("stopRecording", msg.requestId)) return;
      finishRecording(msg.requestId, false);
      return;
    }
    case "loadSyntheticDictionary": {
      if (!requireInit("loadSyntheticDictionary", msg.requestId)) return;
      void enqueueInstall(() => loadSynthetic(msg)).catch((err) => fail("loadSyntheticDictionary", err, msg.requestId));
      return;
    }
    case "benchmark": {
      if (!requireInit("benchmark", msg.requestId)) return;
      void runBenchmark(msg).catch((err) => fail("benchmark", err, msg.requestId));
      return;
    }
    case "measureNoise": {
      if (!requireInit("measureNoise", msg.requestId)) return;
      if (!live || !ensureFrontend()) {
        fail("measureNoise", new Error("Live capture is not running."), msg.requestId);
        return;
      }
      if (noiseJob || calibrationBusy) {
        fail("measureNoise", new Error("Another calibration job is running."), msg.requestId);
        return;
      }
      const range = featureBinRange(config.feature);
      rawFrames = true;
      if (frontend) applyExtractorState(frontend);
      resetNoisePcm();
      noiseJob = {
        requestId: msg.requestId,
        measurer: new NoiseMeasurer(range.F, msg.durationMs, config.feature.hop, config.feature.analysisRate),
      };
      return;
    }
    case "pitchProbe": {
      if (!requireInit("pitchProbe")) return;
      pitchProbe = msg.enabled;
      return;
    }
    case "calibration.begin": {
      if (!requireInit("calibration.begin", msg.requestId)) return;
      if (!live || !ensureFrontend()) {
        fail("calibration.begin", new Error("Live capture is not running."), msg.requestId);
        return;
      }
      if (noiseJob || calibrationBusy) {
        fail("calibration.begin", new Error("Another calibration job is running."), msg.requestId);
        return;
      }
      calibrationToken += 1;
      calibrationBusy = true;
      segmenter = new PluckSegmenter(msg.cfg, config.feature);
      segmenter.arm(lastAnalysisSample, msg.armDelayMs);
      calibration = {
        requestId: msg.requestId,
        position: msg.position,
        intensity: msg.intensity,
        expectedHz: msg.expectedHz,
        noiseRms: msg.noiseRms,
        noiseFloor: msg.noiseFloor && msg.noiseFloor.length === featureBinRange(config.feature).F ? msg.noiseFloor : null,
        cfg: msg.cfg,
      };
      post({ type: "calibration.armed", requestId: msg.requestId });
      return;
    }
    case "calibration.cancel": {
      if (!requireInit("calibration.cancel")) return;
      dropCalibration();
      return;
    }
    case "extractFromAudio": {
      if (!requireInit("extractFromAudio", msg.requestId)) return;
      void extractAudio(msg).catch((err) => fail("extractFromAudio", err, msg.requestId));
      return;
    }
    case "buildDictionary": {
      if (!requireInit("buildDictionary", msg.requestId)) return;
      void buildCompiled(msg).catch((err) => fail("buildDictionary", err, msg.requestId));
      return;
    }
    case "loadDictionary": {
      if (!requireInit("loadDictionary", msg.requestId)) return;
      void enqueueInstall(() => loadCompiled(msg)).catch((err) => fail("loadDictionary", err, msg.requestId));
      return;
    }
    case "loadProfileSession": {
      if (!requireInit("loadProfileSession", msg.requestId)) return;
      void enqueueInstall(() => loadProfileSession(msg)).catch((err) => fail("loadProfileSession", err, msg.requestId));
      return;
    }
    case "resetTracker": {
      if (!requireInit("resetTracker")) return;
      engine?.reset();
      return;
    }
    case "subscribeFrames": {
      if (!requireInit("subscribeFrames")) return;
      subscribeSummaries = msg.summaries;
      subscribeActivations = msg.positionActivations;
      return;
    }
    default:
      return;
  }
}

function applyLiveExtractor(): void {
  if (frontend) applyExtractorState(frontend);
}

function transferable(views: Array<ArrayBufferView | null | undefined>): Transferable[] {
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

function finishNoise(): void {
  const job = noiseJob;
  if (!job) return;
  noiseJob = null;
  rawFrames = false;
  const result = job.measurer.result();
  const pcm = takeNoisePcm();
  applyLiveExtractor();
  post(
    {
      type: "noise",
      requestId: job.requestId,
      spectrum: result.spectrum,
      rms: result.rms,
      frames: result.frames,
      n: result.n,
      pcm,
    },
    transferable([result.spectrum, result.frames, pcm]),
  );
}

function dropCalibration(): void {
  calibrationToken += 1;
  calibration = null;
  segmenter = null;
  calibrationBusy = false;
}

async function completeCalibration(captured: CapturedPluck): Promise<void> {
  const job = calibration;
  const token = calibrationToken;
  if (!job) return;
  calibration = null;
  segmenter = null;
  try {
    const feature = config.feature;
    const extractor = new FeatureExtractor({ ...feature, noiseSubtract: false });
    const provisional = extractPluckFrames(
      captured.pcm,
      captured.onsetIndex,
      captured.pcm.length,
      feature,
      job.cfg,
      extractor,
    );
    const assessed = assessPluck(captured, {
      expectedHz: job.expectedHz,
      noiseRms: job.noiseRms,
      noiseFloor: job.noiseFloor,
      cfg: job.cfg,
      feature,
      sustainSpectrum: provisional.sustainMean,
    });
    const frames = extractPluckFrames(
      captured.pcm,
      captured.onsetIndex,
      assessed.sustainEndIndex,
      feature,
      job.cfg,
      extractor,
    );
    const envelope = rmsEnvelope(captured.pcm, captured.onsetIndex, assessed.sustainEndIndex, feature.hop);
    const fingerprint = await featureFingerprint(feature);
    if (token !== calibrationToken) return;
    const pcm = floatToInt16(captured.pcm);
    calibrationBusy = false;
    post(
      {
        type: "calibration.pluck",
        requestId: job.requestId,
        position: job.position,
        intensity: job.intensity,
        verdict: assessed.verdict,
        reasons: assessed.reasons,
        quality: assessed.quality,
        pcm,
        onsetIndex: captured.onsetIndex,
        sustainEndIndex: assessed.sustainEndIndex,
        attack: frames.attack,
        attackCount: frames.attackCount,
        sustain: frames.sustain,
        sustainCount: frames.sustainCount,
        sustainSpectrum: frames.sustainMean,
        sustainEnvelope: envelope,
        featureFingerprint: fingerprint,
      },
      transferable([pcm, frames.attack, frames.sustain, frames.sustainMean, envelope]),
    );
  } catch (err) {
    if (token !== calibrationToken) return;
    calibrationBusy = false;
    fail("calibration.begin", err, job.requestId);
  }
}

async function extractAudio(msg: Extract<WorkerInbound, { type: "extractFromAudio" }>): Promise<void> {
  const fingerprint = await featureFingerprint(msg.feature);
  const extractor = new FeatureExtractor({ ...msg.feature, noiseSubtract: false });
  const items = msg.items.map((item) => {
    const pcm = int16ToFloat(item.pcm);
    const frames = extractPluckFrames(pcm, item.onsetIndex, item.sustainEndIndex, msg.feature, msg.cfg, extractor);
    return {
      pluckId: item.pluckId,
      attack: frames.attack,
      attackCount: frames.attackCount,
      sustain: frames.sustain,
      sustainCount: frames.sustainCount,
      sustainSpectrum: frames.sustainMean,
      sustainEnvelope: rmsEnvelope(pcm, item.onsetIndex, item.sustainEndIndex, msg.feature.hop),
      featureFingerprint: fingerprint,
    };
  });
  post(
    { type: "extracted", requestId: msg.requestId, items },
    transferable(items.flatMap((item) => [item.attack, item.sustain, item.sustainSpectrum, item.sustainEnvelope])),
  );
}

async function buildCompiled(msg: Extract<WorkerInbound, { type: "buildDictionary" }>): Promise<void> {
  const built = await buildDictionary(msg.input, (bins, columns) => createTsSolver(bins, columns, () => 0), (done, total) => {
    post({ type: "buildProgress", requestId: msg.requestId, done, total });
  });
  const { dictionary } = built;
  post({ type: "dictionaryBuilt", requestId: msg.requestId, dictionary, report: built.report }, transferable([
    dictionary.columns,
    dictionary.columnNorms,
    dictionary.positionColumns,
    dictionary.weights,
    dictionary.noiseFloor,
    dictionary.leakageThresholds,
  ]));
}

async function loadCompiled(msg: Extract<WorkerInbound, { type: "loadDictionary" }>): Promise<void> {
  const range = featureBinRange(config.feature);
  const dictionary = msg.dictionary;
  if (dictionary.F !== range.F || dictionary.columns.length !== dictionary.F * dictionary.K) {
    throw new Error("dictionary F does not match the feature grid");
  }
  if (dictionary.weights && dictionary.weights.length !== range.F) throw new Error("dictionary weights length must be F");
  dictionaryKind = "compiled";
  compiled = dictionary;
  dictionaryColumns = dictionary.columns;
  dictionaryK = dictionary.K;
  dictionaryGridKey = featureGridKey();
  dictionaryWeights = dictionary.weights;
  dictionaryNoiseFloor = dictionary.noiseFloor;
  dictionaryNoiseRms = dictionary.noiseRms;
  dictionaryNoiseNorm = dictionary.noiseNorm;
  const installed = await installSolver(config.solver.backend);
  if (profileSessionLoaded && liveProfile) buildLiveEngine();
  else applyLiveExtractor();
  post({ type: "dictionaryLoaded", requestId: msg.requestId, K: dictionary.K, backend: installed.backend });
  reportFallback(installed.backend, installed.fallbackReason);
  publishTelemetry();
}

function analyzeOffline(
  requestId: number,
  pcm: Float32Array,
  sampleRate: number,
  extra?: { traceKey?: string; configOverride?: DeepPartial<DetectorConfig>; backend?: SolverBackendName },
): void {
  activeOfflineId = requestId;
  void runOffline(requestId, pcm, sampleRate, extra).catch((err) => {
    if (activeOfflineId === requestId) fail("analyzeOffline", err, requestId);
  });
}

function ensureLiveTrace(reset: boolean): void {
  if (!compiled) return;
  const hop = config.feature.hop;
  const fftSize = config.feature.fftSize;
  const P = compiled.positionKeys.length;
  const mismatch =
    !liveTrace || liveTrace.K !== compiled.K || liveTrace.P !== P || liveTrace.hop !== hop || liveTrace.fftSize !== fftSize;
  if (mismatch) {
    liveTrace = new TraceStore({
      K: compiled.K,
      P,
      capacityFrames: 600,
      fftSize,
      hop,
      keepAnalysisSamples: true,
      ring: true,
    });
  } else if (reset && liveTrace) {
    liveTrace.reset();
  }
  liveTrace?.setColumnMap(compiled.columnMap);
}

function rememberOffline(key: string, store: TraceStore): void {
  offlineStores = offlineStores.filter((item) => item.key !== key);
  offlineStores.push({ key, store });
  while (offlineStores.length > 2) offlineStores.shift();
}

function resolveTrace(source: "live" | { traceKey: string }): TraceStore | null {
  if (source === "live") return liveTrace;
  return offlineStores.find((item) => item.key === source.traceKey)?.store ?? null;
}

function detailTools(): { extractor: FeatureExtractor; fft: Fft; window: Float32Array } {
  const extractor = new FeatureExtractor(config.feature);
  extractor.setNoiseFloor(sessionSpectrum());
  extractor.setWeights(dictionaryWeights);
  if (!detailFft || detailFftSize !== config.feature.fftSize || !detailWindow) {
    detailFft = new Fft(config.feature.fftSize);
    detailWindow = hannPeriodic(config.feature.fftSize);
    detailFftSize = config.feature.fftSize;
  }
  return { extractor, fft: detailFft, window: detailWindow };
}

function postFrameDetail(
  requestId: number,
  source: "live" | { traceKey: string },
  frameIndex: number,
  topN: number,
): void {
  const store = resolveTrace(source);
  if (!store || !store.has(frameIndex) || !dictionaryColumns || !compiled) {
    fail("getFrame", new Error("frame is not in the trace"), requestId);
    return;
  }
  const tools = detailTools();
  const detail = store.frameDetail(frameIndex, tools.extractor, tools.fft, tools.window, dictionaryColumns, compiled.F, topN);
  post(
    {
      type: "frameDetail",
      requestId,
      frameIndex,
      observed: detail.observed,
      reconstructed: detail.reconstructed,
      residual: detail.residual,
      h: detail.h,
      contributions: detail.contributions,
      weightedObjective: detail.weightedObjective,
      binLo: featureBinRange(config.feature).binLo,
      binHz: config.feature.analysisRate / config.feature.fftSize,
    },
    transferable([detail.observed, detail.reconstructed, detail.residual, detail.h, ...detail.contributions.map((item) => item.values)]),
  );
}

function postTraceRange(requestId: number, source: "live" | { traceKey: string }, from: number, to: number): void {
  const store = resolveTrace(source);
  if (!store) {
    fail("getTraceRange", new Error("trace is not loaded"), requestId);
    return;
  }
  const range = store.range(from, to);
  post(
    { type: "traceRange", requestId, summaries: range.summaries, activations: range.activations, positionActivations: range.positionActivations },
    transferable([range.activations, range.positionActivations]),
  );
}

function startRecording(maxSec: number): void {
  const seconds = Number.isFinite(maxSec) && maxSec > 0 ? Math.min(maxSec, 300) : 300;
  recording = {
    maxSamples: Math.max(1, Math.floor(seconds * Math.max(sourceRate, 1))),
    chunks: [],
    samples: 0,
    events: [],
  };
}

function appendRecording(data: Float32Array): void {
  const take = recording;
  if (!take) return;
  const room = take.maxSamples - take.samples;
  if (room <= 0) {
    finishRecording(0, true);
    return;
  }
  const count = Math.min(room, data.length);
  take.chunks.push(floatToInt16(data.subarray(0, count)));
  take.samples += count;
  if (take.samples >= take.maxSamples) finishRecording(0, true);
}

function finishRecording(requestId: number, limit: boolean): void {
  const take = recording;
  recording = null;
  if (!take) {
    post({
      type: "recording",
      requestId,
      pcm: new Int16Array(0),
      sampleRate: sourceRate,
      durationMs: 0,
      liveEvents: [],
    });
    return;
  }
  let length = 0;
  for (const chunk of take.chunks) length += chunk.length;
  const pcm = new Int16Array(length);
  let offset = 0;
  for (const chunk of take.chunks) {
    pcm.set(chunk, offset);
    offset += chunk.length;
  }
  const durationMs = sourceRate > 0 ? (pcm.length / sourceRate) * 1000 : 0;
  post(
    { type: "recording", requestId, pcm, sampleRate: sourceRate, durationMs, liveEvents: take.events },
    transferable([pcm]),
  );
  if (limit) post({ type: "recordingLimit" });
}

function cloneEvent(event: DetectorEvent): DetectorEvent {
  return structuredClone(event);
}

function estimateOfflineFrames(pcmLength: number, sampleRate: number, hop: number, analysisRate: number): number {
  if (!(sampleRate > 0) || !(hop > 0)) return 1;
  return Math.max(1, Math.ceil((pcmLength * analysisRate) / sampleRate / hop) + 4);
}

function publishConfig(revision: number): void {
  if (revision > 0 && revision < requestedConfigRevision) return;
  post({ type: "configApplied", revision, config });
}

async function applyRuntimeConfig(partial: DeepPartial<DetectorConfig>, revision = 0): Promise<void> {
  if (revision > 0 && revision < requestedConfigRevision) return;
  const previous = config;
  const next = mergeDetectorConfig(previous, partial);
  const featureChanged = canonicalFeatureJson(next.feature) !== canonicalFeatureJson(previous.feature);
  if (compiled && featureChanged) {
    const nextFingerprint = await featureFingerprint(next.feature);
    if (nextFingerprint !== compiled.featureFingerprint) {
      const runtime = mergeDetectorConfig(previous, {
        solver: partial.solver,
        decoder: partial.decoder,
        tracker: partial.tracker,
      });
      config = runtime;
      binLo = featureBinRange(config.feature).binLo;
      engine?.setRuntimeConfig({ solver: runtime.solver, decoder: runtime.decoder, tracker: runtime.tracker });
      if (runtime.solver.backend !== previous.solver.backend && dictionaryColumns) await reinstallSolver();
      fail("config", new Error("feature change requires rebuild"));
      publishConfig(revision);
      return;
    }
  }
  const previousBackend = previous.solver.backend;
  const previousHop = previous.feature.hop;
  const previousGrid = featureGridKey();
  config = next;
  binLo = featureBinRange(config.feature).binLo;
  const hopChanged = next.feature.hop !== previousHop;
  const backendChanged = next.solver.backend !== previousBackend;
  const gridChanged = featureGridKey() !== previousGrid;
  engine?.setRuntimeConfig({ solver: next.solver, decoder: next.decoder, tracker: next.tracker });
  if (hopChanged) {
    frontend = null;
    frontendKey = "";
    engine?.setHop(next.feature.hop);
  }
  if (dictionaryColumns && (backendChanged || (dictionaryKind === "synthetic" && gridChanged))) {
    await reinstallSolver();
  }
  if (live && !engine) ensureFrontend();
  publishConfig(revision);
}

async function reinstallSolver(): Promise<void> {
  if (!dictionaryColumns) return;
  if (dictionaryKind === "synthetic" && dictionaryGridKey !== featureGridKey()) {
    dictionaryColumns = synthHarmonicDictionary(dictionaryK, featureGrid());
    dictionaryGridKey = featureGridKey();
  }
  const installed = await installSolver(config.solver.backend);
  if (compiled && liveProfile && profileSessionLoaded) buildLiveEngine();
  else applyLiveExtractor();
  reportFallback(installed.backend, installed.fallbackReason);
  publishTelemetry();
}

async function loadProfileSession(msg: Extract<WorkerInbound, { type: "loadProfileSession" }>): Promise<void> {
  if (!compiled || !liveSolver) throw new Error("load a dictionary before the profile session");
  const fingerprint = await featureFingerprint(config.feature);
  if (fingerprint !== compiled.featureFingerprint) {
    throw new Error("feature fingerprint does not match the dictionary");
  }
  liveProfile = {
    id: msg.profile.id,
    strings: msg.profile.strings,
    referenceA4Hz: msg.profile.referenceA4Hz,
  };
  liveSession = msg.session;
  profileSessionLoaded = true;
  buildLiveEngine();
  post({
    type: "engineReady",
    requestId: msg.requestId,
    P: compiled.positionKeys.length,
    K: compiled.K,
    positionKeys: compiled.positionKeys,
  });
}

async function runOffline(
  requestId: number,
  pcm: Float32Array,
  sampleRate: number,
  extra?: { traceKey?: string; configOverride?: DeepPartial<DetectorConfig>; backend?: SolverBackendName },
): Promise<void> {
  if (activeOfflineId !== requestId) return;
  if (profileSessionLoaded) {
    if (!compiled || !liveProfile) throw new Error("load a profile before offline analysis");
    await analyzeWithEngine(requestId, pcm, sampleRate, extra);
    return;
  }
  analyzeWithFrontend(requestId, pcm, sampleRate);
}

function analyzeWithFrontend(requestId: number, pcm: Float32Array, sampleRate: number): void {
  const started = performance.now();
  const offline = new FeatureFrontend({
    feature: config.feature,
    sourceRate: sampleRate,
    maxLagHops: Infinity,
  });
  offline.setNoiseFloor(noiseSpectrum, noiseRms);
  const total = pcm.length;
  let frames = 0;
  let nextMark = 0.05;
  const slice = 1024;
  for (let offset = 0; offset < total; offset += slice) {
    if (activeOfflineId !== requestId) return;
    const end = Math.min(total, offset + slice);
    offline.pushChunk(
      {
        data: pcm.subarray(offset, end),
        startSample: offset,
        ctxFrameAtStart: offset,
        gap: false,
      },
      () => {
        frames += 1;
      },
    );
    const done = end;
    while (nextMark <= 1 && done / Math.max(total, 1) + 1e-12 >= nextMark) {
      post({ type: "offlineProgress", requestId, done, total });
      nextMark += 0.05;
    }
  }
  if (activeOfflineId !== requestId) return;
  post({ type: "offlineDone", requestId, frames, durationMs: performance.now() - started });
}

async function analyzeWithEngine(
  requestId: number,
  pcm: Float32Array,
  sampleRate: number,
  extra?: { traceKey?: string; configOverride?: DeepPartial<DetectorConfig>; backend?: SolverBackendName },
): Promise<void> {
  if (!compiled || !liveProfile) throw new Error("load a profile before offline analysis");
  if (activeOfflineId !== requestId) return;
  const runConfig = extra?.configOverride ? mergeDetectorConfig(config, extra.configOverride) : config;
  const started = performance.now();
  const created = await createBestSolver({
    wasmBaseUrl,
    preferred: extra?.backend ?? runConfig.solver.backend,
    F: compiled.F,
    K: compiled.K,
  });
  if (activeOfflineId !== requestId) {
    created.solver.dispose();
    return;
  }
  const trace = extra?.traceKey
    ? new TraceStore({
        K: compiled.K,
        P: compiled.positionKeys.length,
        capacityFrames: estimateOfflineFrames(pcm.length, sampleRate, runConfig.feature.hop, runConfig.feature.analysisRate),
        fftSize: runConfig.feature.fftSize,
        hop: runConfig.feature.hop,
        keepAnalysisSamples: true,
        ring: false,
      })
    : null;
  if (trace && extra?.traceKey) {
    trace.setColumnMap(compiled.columnMap);
    rememberOffline(extra.traceKey, trace);
  }
  try {
    const offline = new DetectionEngine({
      dictionary: compiled,
      profile: liveProfile,
      config: runConfig,
      featureFingerprint: compiled.featureFingerprint,
      solver: created.solver,
      sourceRate: sampleRate,
      mode: "offline",
      session: liveSession ?? undefined,
      now: () => 0,
    });
    if (trace) offline.setSampleTap((samples, count, first) => trace.pushSamples(samples, count, first));
    let summaries: FrameSummary[] = [];
    let events: DetectorEvent[] = [];
    let frames = 0;
    let pending: FrameSummary | null = null;
    const stale = (): boolean => activeOfflineId !== requestId;
    const flush = (): void => {
      if (stale() || (summaries.length === 0 && events.length === 0)) return;
      post({ type: "offlineBatch", requestId, summaries, events });
      summaries = [];
      events = [];
    };
    const sinks: EngineSinks = {
      onEvent(event) {
        events.push(event);
      },
      onSummary(summary) {
        pending = summary;
        summaries.push(summary);
        frames += 1;
        if (summaries.length >= OFFLINE_BATCH) flush();
      },
      onFrameData(_index, h, _features, activations, span) {
        if (!trace || !pending) return;
        trace.appendFrame(pending, h, activations, span);
        pending = null;
      },
    };
    const total = pcm.length;
    let nextMark = 0.05;
    const slice = 1024;
    for (let offset = 0; offset < total; offset += slice) {
      if (stale()) return;
      const end = Math.min(total, offset + slice);
      offline.pushChunk(
        {
          data: pcm.subarray(offset, end),
          startSample: offset,
          ctxFrameAtStart: offset,
          gap: false,
        },
        sinks,
      );
      while (nextMark <= 1 && end / Math.max(total, 1) + 1e-12 >= nextMark) {
        if (!stale()) post({ type: "offlineProgress", requestId, done: end, total });
        nextMark += 0.05;
      }
    }
    if (stale()) return;
    offline.flush(sinks);
    flush();
    post({ type: "offlineDone", requestId, frames, durationMs: performance.now() - started });
  } finally {
    created.solver.dispose();
  }
}

async function scoreChordClips(msg: Extract<WorkerInbound, { type: "scoreChordClips" }>): Promise<void> {
  assertSearchAccess(msg.purpose, msg.frozen, msg.clips.map((clip) => clip.label));
  if (!compiled || !liveProfile || !profileSessionLoaded) throw new Error("load a profile before chord scoring");
  const dictionary = compiled;
  const profile = liveProfile;
  const runConfig = msg.configOverride ? mergeDetectorConfig(config, msg.configOverride) : config;
  assertLocked(config, runConfig);
  assertDependencies(runConfig);
  const created = await createBestSolver({
    wasmBaseUrl,
    preferred: runConfig.solver.backend,
    F: dictionary.F,
    K: dictionary.K,
  });
  if (activeChordId !== msg.requestId) {
    created.solver.dispose();
    return;
  }
  try {
    const clips = replayLabelledClips(
      msg.clips,
      {
        reset() {
          created.solver.reset();
        },
        push(pcm, sampleRate) {
          const summaries: FrameSummary[] = [];
          const events: DetectorEvent[] = [];
          const offline = new DetectionEngine({
            dictionary,
            profile,
            config: runConfig,
            featureFingerprint: dictionary.featureFingerprint,
            solver: created.solver,
            sourceRate: sampleRate,
            mode: "offline",
            session: liveSession ?? undefined,
            now: () => 0,
          });
          const sinks: EngineSinks = {
            onEvent(event) {
              events.push(event);
            },
            onSummary(summary) {
              summaries.push(summary);
            },
          };
          const slice = 1024;
          for (let offset = 0; offset < pcm.length; offset += slice) {
            const end = Math.min(pcm.length, offset + slice);
            offline.pushChunk(
              { data: pcm.subarray(offset, end), startSample: offset, ctxFrameAtStart: offset, gap: false },
              sinks,
            );
          }
          offline.flush(sinks);
          return { summaries, events };
        },
      },
      msg.evaluation,
      () => activeChordId !== msg.requestId,
    );
    if (activeChordId !== msg.requestId) return;
    post({ type: "chordScoreResult", requestId: msg.requestId, clips });
  } finally {
    created.solver.dispose();
  }
}

self.onmessage = (ev: MessageEvent<WorkerInbound>) => {
  const msg = ev.data;
  if (!msg || typeof msg !== "object" || !("type" in msg)) return;
  const requestId = "requestId" in msg ? msg.requestId : undefined;
  try {
    handle(msg, ev);
  } catch (err) {
    fail(msg.type, err, requestId);
  }
};
