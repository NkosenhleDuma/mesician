/// <reference lib="webworker" />

import { extractPluckFrames } from "@/lib/audio-detection/calibration/frames";
import { NoiseMeasurer, probePitchWindow } from "@/lib/audio-detection/calibration/noise";
import { floatToInt16, int16ToFloat } from "@/lib/audio-detection/calibration/pcm";
import { assessPluck } from "@/lib/audio-detection/calibration/quality";
import { PluckSegmenter, type CapturedPluck } from "@/lib/audio-detection/calibration/segmenter";
import { buildDictionary } from "@/lib/audio-detection/calibration/template-builder";
import { benchmarkFrames, percentileOf, type BenchResult } from "@/lib/audio-detection/nnls/benchmark";
import { createTsSolver } from "@/lib/audio-detection/nnls/solver-ts";
import { createBestSolver, loadWasmModule, simdSupported, wasmModuleUrl } from "@/lib/audio-detection/nnls/solver-wasm";
import type { NnlsSolver, SolverParams } from "@/lib/audio-detection/nnls/solver-types";
import {
  DEFAULT_HARMONIC_GRID,
  synthHarmonicDictionary,
  type HarmonicGrid,
} from "@/lib/audio-detection/nnls/synthetic-dictionary";
import {
  DEFAULT_DETECTOR_CONFIG,
  mergeDetectorConfig,
  type CalibrationConfig,
  type DetectorConfig,
  type SolverConfig,
} from "@/lib/audio-detection/shared/config";
import { featureBinRange, featureFingerprint } from "@/lib/audio-detection/shared/fingerprint";
import type { Intensity, Position, SolverBackendName } from "@/lib/audio-detection/shared/types";
import { FeatureExtractor } from "@/lib/audio-detection/dsp/features";
import { FeatureFrontend, type FeatureFrame } from "@/lib/audio-detection/dsp/frontend";
import type { Onset } from "@/lib/audio-detection/dsp/onset";
import type { PcmChunkMessage, WorkerInbound, WorkerOutbound } from "./protocol";

const FEATURE_HISTORY = 256;
const SOLVER_HISTORY = 256;
const FRAME_TICK_MS = 1000 / 15;
const SPECTRUM_MS = 100;
const TELEMETRY_MS = 1000;

let config: DetectorConfig = DEFAULT_DETECTOR_CONFIG;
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
let reportedBackend: SolverBackendName = "ts";
let coldNext = true;
let installTail: Promise<void> = Promise.resolve();

let rawFrames = false;
let noiseJob: { requestId: number; measurer: NoiseMeasurer } | null = null;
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
let lastFrameTick = 0;
let lastSpectrum = 0;
let lastTelemetry = 0;
let framesThisSecond = 0;

const featureMs = new Float64Array(FEATURE_HISTORY);
let featureCount = 0;
let featurePos = 0;

const solverMs = new Float64Array(SOLVER_HISTORY);
let solverCount = 0;
let solverPos = 0;
let windowSolves = 0;
let windowMaxIter = 0;
let windowBudget = 0;
let windowSilent = 0;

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

function bindSampleTap(active: FeatureFrontend): void {
  active.setSampleTap((samples, count, first) => {
    lastAnalysisSample = first + count;
    if (pitchProbe) pushPitch(samples, count);
    if (!segmenter) return;
    if (currentChunkClipped) segmenter.noteSourceClipped(first, count);
    segmenter.pushSamples(samples, count, first);
  });
}

function clearCompiledMetadata(): void {
  dictionaryKind = "synthetic";
  dictionaryWeights = null;
  dictionaryNoiseFloor = null;
  dictionaryNoiseRms = null;
  dictionaryNoiseNorm = 0;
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
  const now = performance.now();
  if (now - lastFrameTick >= FRAME_TICK_MS) {
    lastFrameTick = now;
    post({
      type: "frameTick",
      frameIndex: frame.frameIndex,
      timeMs: frame.timeMs,
      rms: frame.rms,
      peak: frame.peak,
      gapBefore: frame.gapBefore,
    });
  }
  if (!spectrumOn || now - lastSpectrum < SPECTRUM_MS) return;
  lastSpectrum = now;
  const binHz = config.feature.analysisRate / config.feature.fftSize;
  let count = frame.features.length;
  if (spectrumMaxHz !== undefined) {
    const maxBin = Math.floor(spectrumMaxHz / binHz);
    count = Math.max(0, Math.min(count, maxBin - binLo + 1));
  }
  const bins = frame.features.slice(0, count);
  const binsBuffer = arrayBufferOf(bins);
  post(
    {
      type: "spectrumPeek",
      frameIndex: frame.frameIndex,
      timeMs: frame.timeMs,
      binLo,
      binHz,
      bins,
    },
    binsBuffer ? [binsBuffer] : undefined,
  );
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
  const stats = frontend?.stats() ?? { framesOut: 0, framesDropped: 0, gaps: 0 };
  post({
    type: "telemetry",
    framesPerSec: (framesThisSecond * 1000) / elapsed,
    framesDropped: stats.framesDropped,
    gaps: stats.gaps,
    queueDepth: maxPending,
    featureMsP50: percentileOf(featureMs, featureCount, 0.5),
    featureMsP95: percentileOf(featureMs, featureCount, 0.95),
    lagMs: hadFrame ? Math.max(0, newestSourceMs - lastFrameMs) : 0,
    chunkAllocs: lastAllocs,
    solverMsP50: percentileOf(solverMs, solverCount, 0.5),
    solverMsP95: percentileOf(solverMs, solverCount, 0.95),
    solverMsP99: percentileOf(solverMs, solverCount, 0.99),
    maxIterRate: rate(windowMaxIter),
    budgetRate: rate(windowBudget),
    silentRate: rate(windowSilent),
    backend: reportedBackend,
  });
  framesThisSecond = 0;
  windowSolves = 0;
  windowMaxIter = 0;
  windowBudget = 0;
  windowSilent = 0;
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
  const active = live ? ensureFrontend() : null;
  for (const chunk of batch) {
    try {
      if (active && chunk.data) {
        lastAllocs = chunk.allocs;
        const endFrame = chunk.ctxFrameAtStart + chunk.data.length;
        newestSourceMs = (endFrame / sourceRate) * 1000;
        currentChunkClipped = chunk.clipped;
        active.pushChunk(
          {
            data: chunk.data,
            startSample: chunk.startSample,
            ctxFrameAtStart: chunk.ctxFrameAtStart,
            gap: chunk.gap,
          },
          handleFrame,
          (onset) => {
            handleOnset(onset);
            segmenter?.pushOnset(onset);
          },
        );
        const captured = segmenter?.poll() ?? null;
        if (captured) void completeCalibration(captured);
      }
    } catch (err) {
      fail("drain", err);
    } finally {
      recycle(chunk);
    }
  }
  if (active) {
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
      if (live) ensureFrontend();
      return;
    }
    case "detachCapture": {
      if (!requireInit("detachCapture")) return;
      detachCapture();
      return;
    }
    case "setConfig": {
      if (!requireInit("setConfig")) return;
      const previousBackend = config.solver.backend;
      const previousGrid = featureGridKey();
      config = mergeDetectorConfig(config, msg.config);
      binLo = featureBinRange(config.feature).binLo;
      const backendChanged = config.solver.backend !== previousBackend;
      const gridChanged = featureGridKey() !== previousGrid;
      if (dictionaryColumns && (backendChanged || gridChanged)) {
        if (dictionaryKind === "compiled" && gridChanged) {
          fail("setConfig", new Error("Compiled dictionary does not match the feature grid."));
        } else {
          void enqueueInstall(async () => {
            if (dictionaryKind === "synthetic" && dictionaryGridKey !== featureGridKey()) {
              dictionaryColumns = synthHarmonicDictionary(dictionaryK, featureGrid());
              dictionaryGridKey = featureGridKey();
            }
            const installed = await installSolver(config.solver.backend);
            applyLiveExtractor();
            reportFallback(installed.backend, installed.fallbackReason);
            publishTelemetry();
          }).catch((err) => fail("setConfig", err));
        }
      }
      if (live) ensureFrontend();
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
      lastFrameTick = 0;
      lastSpectrum = 0;
      coldNext = true;
      liveSolver?.reset();
      ensureFrontend();
      return;
    }
    case "stopLive": {
      if (!requireInit("stopLive")) return;
      live = false;
      frontend = null;
      frontendKey = "";
      if (noiseJob) {
        const requestId = noiseJob.requestId;
        noiseJob = null;
        rawFrames = false;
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
      analyzeOffline(msg.requestId, msg.pcm, msg.sampleRate);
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
  applyLiveExtractor();
  post(
    { type: "noise", requestId: job.requestId, spectrum: result.spectrum, rms: result.rms, frames: result.frames, n: result.n },
    transferable([result.spectrum, result.frames]),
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
        featureFingerprint: fingerprint,
      },
      transferable([pcm, frames.attack, frames.sustain]),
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
      featureFingerprint: fingerprint,
    };
  });
  post(
    { type: "extracted", requestId: msg.requestId, items },
    transferable(items.flatMap((item) => [item.attack, item.sustain])),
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
  dictionaryColumns = dictionary.columns;
  dictionaryK = dictionary.K;
  dictionaryGridKey = featureGridKey();
  dictionaryWeights = dictionary.weights;
  dictionaryNoiseFloor = dictionary.noiseFloor;
  dictionaryNoiseRms = dictionary.noiseRms;
  dictionaryNoiseNorm = dictionary.noiseNorm;
  const installed = await installSolver(config.solver.backend);
  applyLiveExtractor();
  post({ type: "dictionaryLoaded", requestId: msg.requestId, K: dictionary.K, backend: installed.backend });
  reportFallback(installed.backend, installed.fallbackReason);
  publishTelemetry();
}

function analyzeOffline(requestId: number, pcm: Float32Array, sampleRate: number): void {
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
  post({
    type: "offlineDone",
    requestId,
    frames,
    durationMs: performance.now() - started,
  });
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
