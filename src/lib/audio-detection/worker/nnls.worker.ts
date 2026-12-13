/// <reference lib="webworker" />

import { benchmarkFrames, percentileOf, type BenchResult } from "@/lib/audio-detection/nnls/benchmark";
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
  type DetectorConfig,
  type SolverConfig,
} from "@/lib/audio-detection/shared/config";
import { featureBinRange } from "@/lib/audio-detection/shared/fingerprint";
import type { SolverBackendName } from "@/lib/audio-detection/shared/types";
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
let reportedBackend: SolverBackendName = "ts";
let coldNext = true;
let installTail: Promise<void> = Promise.resolve();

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
    frontend.setNoiseFloor(noiseSpectrum, noiseRms);
    frontendKey = key;
    binLo = featureBinRange(config.feature).binLo;
    bindFeatureOutput(frontend);
  }
  return frontend;
}

function handleFrame(frame: FeatureFrame): void {
  framesThisSecond += 1;
  lastFrameMs = frame.timeMs;
  hadFrame = true;
  const solver = liveSolver;
  if (solver && solver.observation() === frame.features) {
    const warm = !frame.gapBefore && !coldNext;
    coldNext = false;
    noteSolver(solver.solve(solverParams(config.solver), warm));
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
        active.pushChunk(
          {
            data: chunk.data,
            startSample: chunk.startSample,
            ctxFrameAtStart: chunk.ctxFrameAtStart,
            gap: chunk.gap,
          },
          handleFrame,
          handleOnset,
        );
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
  dictionaryColumns = synthHarmonicDictionary(msg.K, grid);
  dictionaryK = msg.K;
  dictionarySeed = msg.seed;
  dictionaryGridKey = featureGridKey();
  const installed = await installSolver(config.solver.backend);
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
        void enqueueInstall(async () => {
          if (dictionaryGridKey !== featureGridKey()) {
            dictionaryColumns = synthHarmonicDictionary(dictionaryK, featureGrid());
            dictionaryGridKey = featureGridKey();
          }
          const installed = await installSolver(config.solver.backend);
          reportFallback(installed.backend, installed.fallbackReason);
          publishTelemetry();
        }).catch((err) => fail("setConfig", err));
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
      return;
    }
    case "setNoiseProfile": {
      if (!requireInit("setNoiseProfile")) return;
      noiseSpectrum = msg.spectrum;
      noiseRms = msg.rms;
      frontend?.setNoiseFloor(noiseSpectrum, noiseRms);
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
    default:
      return;
  }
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
