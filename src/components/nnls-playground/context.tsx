"use client";

import { createContext, useContext, useEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from "react";
import { useAudioSession } from "@/components/nnls-calibrate/useAudioSession";
import { int16ToFloat, floatToInt16 } from "@/lib/audio-detection/calibration/pcm";
import { readLastProfileId, readSessionPointer, writeLastProfileId, writeSessionPointer } from "@/lib/audio-detection/calibration/session-keys";
import type { ChannelSelect } from "@/lib/audio-detection/capture/pcm-stream-capture";
import { BasicPitchAdapter } from "@/lib/audio-detection/detector/basic-pitch-adapter";
import type { DetectorEvent, DetectorStatusInfo, FrameSummary } from "@/lib/audio-detection/detector/detector";
import { NnlsDetector } from "@/lib/audio-detection/detector/nnls-detector";
import { strictStatus } from "@/lib/audio-detection/detector/strict-status";
import { decodeWav, toMono } from "@/lib/audio-detection/dsp/wav";
import { diffActivations, diffEvents, timingStats, type ActivationDiff, type EventDiff, type TimingStats } from "@/components/nnls-playground/comparison";
import { downloadBlob, downloadText } from "@/components/nnls-playground/download";
import {
  exportExperiments,
  importExperiments,
  loadExperiments,
  saveExperiments,
  upsertExperiment,
  type Experiment,
} from "@/components/nnls-playground/experiments";
import { buildFramesCsv, buildLongCsv, buildWav } from "@/lib/audio-detection/debug/export-csv";
import { buildTraceExport } from "@/lib/audio-detection/debug/export-json";
import {
  EXPERIMENTS_MIGRATED_KEY,
  isBuiltinDetectorId,
  readDetectorForGuitar,
  readSelectedDetectorId,
  writeDetectorForGuitar,
  writeSelectedDetectorId,
} from "@/lib/audio-detection/profiles/detector-profiles";
import { StorageError } from "@/lib/audio-detection/profiles/db";
import { rebuildProfile } from "@/lib/audio-detection/profiles/rebuild";
import { createProfileRepository, type ProfileRepository } from "@/lib/audio-detection/profiles/repository";
import type { CompiledDictionary, ProfileRecord, SessionRecord, TraceRecord } from "@/lib/audio-detection/profiles/schema";
import type { DetectorProfileView } from "@/lib/audio-detection/profiles/detector-profiles";
import {
  DEFAULT_CALIBRATION_CONFIG,
  DEFAULT_DETECTOR_CONFIG,
  mergeDetectorConfig,
  type DeepPartial,
  type DetectorConfig,
  type FeatureConfig,
  type SolverConfig,
} from "@/lib/audio-detection/shared/config";
import { canonicalFeatureJson, featureFingerprint } from "@/lib/audio-detection/shared/fingerprint";
import { LEGACY_PRESET_ID } from "@/lib/audio-detection/shared/detector-settings";
import type { SolverBackendName } from "@/lib/audio-detection/shared/types";
import type { BenchResult } from "@/lib/audio-detection/nnls/benchmark";
import type { FrameDetailMessage, RecordingMessage } from "@/lib/audio-detection/worker/nnls-worker-client";
import type { WorkerOutbound } from "@/lib/audio-detection/worker/protocol";
import { DrawMeter } from "./canvas";
import {
  frameIndexAtTime,
  usePlaygroundStore,
  type FrameRing,
  type EventLog,
  type PitchLog,
  type PlaygroundAction,
  type PlaygroundState,
  type TraceView,
} from "./store";

const RECORD_MAX_SEC = 300;

export type TelemetryMessage = Extract<WorkerOutbound, { type: "telemetry" }>;

export type ComparePick =
  | { kind: "current" }
  | { kind: "experiment"; name: string }
  | { kind: "backend"; backend: SolverBackendName }
  | { kind: "detector"; id: string };

export type ComparisonRun = {
  labelA: string;
  labelB: string;
  frames: number;
  diff: ActivationDiff;
  events: EventDiff;
  timingA: TimingStats;
  timingB: TimingStats;
  summariesA: FrameSummary[];
  summariesB: FrameSummary[];
};

export type PlaygroundApi = {
  state: PlaygroundState;
  stateRef: MutableRefObject<PlaygroundState>;
  dispatch: (action: PlaygroundAction) => void;
  ring: FrameRing;
  events: EventLog;
  pitches: PitchLog;
  trace: TraceView | null;
  traceRef: MutableRefObject<TraceView | null>;
  dictionary: CompiledDictionary | null;
  dictionaryRef: MutableRefObject<CompiledDictionary | null>;
  profile: ProfileRecord | null;
  repo: ProfileRepository;
  session: ReturnType<typeof useAudioSession>;
  telemetry: TelemetryMessage | null;
  simd: boolean;
  drawMeter: DrawMeter;
  freezeRef: MutableRefObject<boolean>;
  quota: string | null;
  clearQuota: () => void;
  experiments: Experiment[];
  detectorProfiles: DetectorProfileView[];
  comparison: ComparisonRun | null;
  traces: TraceRecord[];
  benchmark: BenchResult[] | null;
  selectProfile: (id: string) => Promise<void>;
  skipRefresh: () => Promise<void>;
  setBackend: (backend: SolverConfig["backend"]) => void;
  setBasicPitchEnabled: (enabled: boolean) => Promise<void>;
  detectorRef: MutableRefObject<NnlsDetector | null>;
  preferredDeviceRef: MutableRefObject<string>;
  setChannel: (channel: ChannelSelect) => void;
  start: () => Promise<void>;
  stop: () => Promise<void>;
  toggleRecord: () => Promise<void>;
  importWav: (file: File) => Promise<void>;
  saveCurrentTrace: (name: string) => Promise<void>;
  openTrace: (id: string) => Promise<void>;
  deleteTrace: (id: string) => Promise<void>;
  renameTrace: (id: string, name: string) => Promise<void>;
  refreshTraces: () => Promise<void>;
  replay: () => Promise<void>;
  pauseReplay: () => void;
  stepFrame: (delta: number) => void;
  selectFrame: (frameIndex: number) => void;
  freezeAt: (frameIndex: number | undefined) => void;
  applyRuntime: (partial: DeepPartial<DetectorConfig>) => void;
  flushConfig: () => void;
  selectDetectorProfile: (id: string) => Promise<void>;
  duplicateDetectorProfile: (name?: string) => Promise<void>;
  saveDetectorProfile: () => Promise<void>;
  saveDetectorAs: () => Promise<void>;
  renameDetectorProfile: () => Promise<void>;
  deleteDetectorProfile: () => Promise<void>;
  resetDetectorProfile: () => Promise<void>;
  exportDetectorProfile: () => Promise<void>;
  importDetectorProfile: (json: string) => Promise<void>;
  revertDetector: () => void;
  applyPending: () => void;
  rebuildFeature: (feature: FeatureConfig) => Promise<void>;
  resetConfig: () => void;
  saveExperiment: (name: string) => void;
  loadExperiment: (name: string) => void;
  deleteExperiment: (name: string) => void;
  exportExperimentsFile: () => void;
  importExperimentsFile: (json: string) => void;
  runComparison: (a: ComparePick, b: ComparePick) => Promise<void>;
  clearComparison: () => Promise<void>;
  runBenchmark: () => Promise<void>;
  exportTrace: (kind: "json" | "long-csv" | "frames-csv" | "wav") => Promise<void>;
  displayedSummary: () => FrameSummary | undefined;
  getFrame: (source: "live" | { traceKey: string }, frameIndex: number) => Promise<FrameDetailMessage>;
};

const PlaygroundContext = createContext<PlaygroundApi | null>(null);

export function usePlayground(): PlaygroundApi {
  const api = useContext(PlaygroundContext);
  if (!api) throw new Error("usePlayground must be used inside PlaygroundProvider");
  return api;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isCancelled(err: unknown): boolean {
  return err instanceof Error && err.message === "cancelled";
}

function toEngineSession(session: SessionRecord | null): {
  noiseFloor: Float32Array | null;
  noiseRms: number | null;
  severeWarnings: boolean;
} | null {
  if (!session) return null;
  if (session.skipped) return { noiseFloor: null, noiseRms: null, severeWarnings: false };
  return {
    noiseFloor: session.noiseFloor ? session.noiseFloor.slice() : null,
    noiseRms: session.noiseRms ?? null,
    severeWarnings: session.warnings.length > 0,
  };
}

function concreteBackend(config: DetectorConfig, status?: DetectorStatusInfo): SolverBackendName {
  if (config.solver.backend !== "auto") return config.solver.backend;
  return status?.backend ?? "ts";
}

export function PlaygroundProvider({ children }: { children: ReactNode }) {
  const store = usePlaygroundStore();
  const session = useAudioSession();
  const repoRef = useRef<ProfileRepository | null>(null);
  if (!repoRef.current) repoRef.current = createProfileRepository();
  const repo = repoRef.current;

  const stateRef = useRef(store.state);
  stateRef.current = store.state;
  const configRef = useRef(store.state.config);
  configRef.current = store.state.config;
  const modeRef = useRef(store.state.mode);
  modeRef.current = store.state.mode;
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const dictionaryRef = useRef<CompiledDictionary | null>(null);
  const profileRef = useRef<ProfileRecord | null>(null);
  const [dictionary, setDictionary] = useState<CompiledDictionary | null>(null);
  const [profile, setProfile] = useState<ProfileRecord | null>(null);
  const [telemetry, setTelemetry] = useState<TelemetryMessage | null>(null);
  const [simd, setSimd] = useState(false);
  const [quota, setQuota] = useState<string | null>(null);
  const [experiments, setExperiments] = useState<Experiment[]>([]);
  const [detectorProfiles, setDetectorProfiles] = useState<DetectorProfileView[]>([]);
  const detectorProfilesRef = useRef<DetectorProfileView[]>([]);
  detectorProfilesRef.current = detectorProfiles;
  const [comparison, setComparison] = useState<ComparisonRun | null>(null);
  const [traces, setTraces] = useState<TraceRecord[]>([]);
  const [benchmark, setBenchmark] = useState<BenchResult[] | null>(null);
  const [clock, setClock] = useState(0);
  void clock;
  const drawMeter = useMemo(() => new DrawMeter(), []);
  const freezeRef = useRef(false);
  const preferredDeviceRef = useRef("");
  const savingRef = useRef(false);
  const opRef = useRef(false);
  const analyzeGen = useRef(0);
  const reanalyzeTimer = useRef(0);
  const commitTimer = useRef(0);
  const revisionRef = useRef(0);
  const pendingHopRestart = useRef(false);
  const replayRef = useRef<{ source: AudioBufferSourceNode; ctx: AudioContext; startedAt: number; offsetMs: number } | null>(null);
  const replayOffsetRef = useRef(0);
  const finishTakeRef = useRef<(msg: RecordingMessage) => Promise<void>>(async () => {});

  const { ring, events, pitches, dispatch, setTrace, setDetector, setBasicPitch, traceRef, detectorRef, basicPitchRef } = store;

  const displayedSummary = (): FrameSummary | undefined => {
    const current = stateRef.current;
    if (current.mode === "trace") {
      const trace = traceRef.current;
      if (!trace || trace.summaries.length === 0) return undefined;
      if (current.selectedFrame === undefined) return trace.summaries[0];
      return trace.summaries.find((frame) => frame.frameIndex === current.selectedFrame) ?? trace.summaries[0];
    }
    if (freezeRef.current && current.selectedFrame !== undefined) {
      return ring.get(current.selectedFrame) ?? ring.latest();
    }
    return ring.latest();
  };

  const refreshTraces = async () => {
    setTraces(await repo.listTraces());
  };

  const rememberDictionary = (next: CompiledDictionary | null) => {
    dictionaryRef.current = next;
    setDictionary(next);
    if (next) ring.resize(next.positionKeys.length);
  };

  const rememberProfile = (next: ProfileRecord | null) => {
    profileRef.current = next;
    setProfile(next);
    dispatch({ type: "setProfile", profileId: next?.id });
  };

  const installProfile = async (next: ProfileRecord) => {
    const client = sessionRef.current.client;
    const feature = configRef.current.feature;
    const fingerprint = await featureFingerprint(feature);
    const dict = await repo.getDictionary(next.id, fingerprint);
    rememberProfile(next);
    rememberDictionary(dict ?? null);
    writeLastProfileId(next.id);
    sessionRef.current.setInputGain(next.inputGain > 0 ? next.inputGain : 1);
    const pointer = readSessionPointer();
    const sessionRow = pointer?.profileId === next.id ? await repo.getSession(pointer.sessionId) : undefined;
    const gate = strictStatus({
      profileStatus: next.status,
      fingerprintMatches: next.featureFingerprint === fingerprint,
      session: sessionRow ?? null,
    });
    if (!client) return;
    await client.init({ config: configRef.current });
    const detector = detectorRef.current;
    if (detector) {
      const status = await detector.loadProfile(next.id);
      dispatch({ type: "setStatus", status });
      return;
    }
    if (!dict) {
      dispatch({
        type: "setStatus",
        status: {
          state: "error",
          profileId: next.id,
          profileStatus: next.status,
          strict: false,
          strictBlockers: gate.strictBlockers.length > 0 ? gate.strictBlockers : ["incompatible-fingerprint"],
          unrefreshed: gate.unrefreshed,
        },
      });
      dispatch({ type: "patch", patch: { error: "This profile has no dictionary for the current feature settings." } });
      return;
    }
    const loaded = await client.loadDictionary(dict);
    await client.loadProfileSession(
      { id: next.id, strings: next.strings, referenceA4Hz: next.referenceA4Hz },
      toEngineSession(sessionRow ?? null),
    );
    dispatch({
      type: "setStatus",
      status: {
        state: "ready",
        profileId: next.id,
        profileStatus: next.status,
        strict: gate.strict,
        strictBlockers: gate.strictBlockers,
        backend: loaded.backend,
        unrefreshed: gate.unrefreshed,
      },
    });
    dispatch({ type: "patch", patch: { error: undefined } });
  };

  const selectProfile = async (id: string) => {
    const next = await repo.getProfile(id);
    if (!next) {
      dispatch({ type: "patch", patch: { error: "Profile not found." } });
      return;
    }
    await installProfile(next);
    const preferred = typeof localStorage === "undefined" ? undefined : readDetectorForGuitar(localStorage, next.id);
    if (preferred && preferred !== stateRef.current.detectorProfileId) {
      const row = await repo.getDetectorProfile(preferred);
      if (row) adoptDetector(row.id, row.settings, next.id);
    }
  };

  const stopReplay = () => {
    const play = replayRef.current;
    if (!play) return;
    const elapsed = (play.ctx.currentTime - play.startedAt) * 1000;
    replayOffsetRef.current = play.offsetMs + elapsed;
    try {
      play.source.stop();
    } catch {
      /* Already stopped. */
    }
    replayRef.current = null;
  };

  const teardownLive = () => {
    basicPitchRef.current?.dispose();
    setBasicPitch(null);
    pitches.clear();
    detectorRef.current?.dispose();
    setDetector(null);
    sessionRef.current.stop();
    freezeRef.current = false;
  };

  const adoptTrace = (view: TraceView) => {
    traceRef.current = view;
    setTrace(view);
    modeRef.current = "trace";
    dispatch({
      type: "patch",
      patch: {
        mode: "trace",
        traceId: view.id,
        runState: "offline",
        selectedFrame: view.summaries[0]?.frameIndex ?? 0,
        selection: { from: 0, to: view.frames },
        progress: undefined,
        error: undefined,
        config: view.config,
        backend: view.config.solver.backend,
        detectorDirty: true,
      },
    });
    configRef.current = view.config;
  };

  const analyzePcm = async (opts: {
    pcm: Float32Array;
    sampleRate: number;
    traceKey: string;
    config: DetectorConfig;
    backend?: SolverBackendName;
    int16: Int16Array;
    name: string;
    source: TraceView["source"];
    liveEvents: DetectorEvent[];
    id?: string;
    createdAt?: string;
  }): Promise<TraceView | null> => {
    const client = sessionRef.current.client;
    if (!client) throw new Error("NNLS worker is not ready");
    const gen = ++analyzeGen.current;
    dispatch({ type: "setRunState", runState: "analyzing" });
    dispatch({ type: "setProgress", progress: { done: 0, total: 1 } });
    const backend = opts.backend ?? concreteBackend(opts.config, stateRef.current.status);
    try {
      const result = await client.analyzeOffline(opts.pcm, opts.sampleRate, {
        traceKey: opts.traceKey,
        configOverride: opts.config,
        backend,
        captureSpectra: stateRef.current.captureSpectra,
        onProgress: (done, total) => {
          if (analyzeGen.current === gen) dispatch({ type: "setProgress", progress: { done, total } });
        },
      });
      if (analyzeGen.current !== gen) return null;
      const range = await client.getTraceRange({ traceKey: opts.traceKey }, 0, Math.max(result.frames, 1));
      if (analyzeGen.current !== gen) return null;
      const frames = result.frames;
      const dict = dictionaryRef.current;
      const K = dict?.K ?? (frames > 0 ? Math.round(range.activations.length / frames) : 0);
      const P = dict?.positionKeys.length ?? (frames > 0 ? Math.round(range.positionActivations.length / frames) : 0);
      const view: TraceView = {
        id: opts.id,
        name: opts.name,
        source: opts.source,
        summaries: result.summaries,
        positionActivations: range.positionActivations,
        activations: range.activations,
        events: result.events,
        liveEvents: opts.liveEvents,
        pcm: opts.int16,
        sourceSampleRate: opts.sampleRate,
        frames,
        K,
        P,
        durationMs: opts.sampleRate > 0 ? (opts.int16.length / opts.sampleRate) * 1000 : 0,
        config: opts.config,
        backend,
        profileId: profileRef.current?.id,
        dictionaryId: dict?.id,
        guitarProfileId: profileRef.current?.id,
        detectorProfileId: stateRef.current.detectorProfileId,
        detectorRevision: stateRef.current.configRevision,
        traceKey: opts.traceKey,
        createdAt: opts.createdAt,
      };
      return view;
    } catch (err) {
      if (isCancelled(err) || analyzeGen.current !== gen) return null;
      dispatch({ type: "setError", error: errorText(err) });
      dispatch({ type: "setProgress", progress: undefined });
      return null;
    }
  };

  const finishTake = async (msg: RecordingMessage) => {
    if (!msg.pcm || msg.pcm.length === 0 || savingRef.current) return;
    savingRef.current = true;
    detectorRef.current?.stop();
    sessionRef.current.stop();
    try {
      const config = configRef.current;
      const view = await analyzePcm({
        pcm: int16ToFloat(msg.pcm),
        sampleRate: msg.sampleRate,
        traceKey: `rec-${crypto.randomUUID()}`,
        config,
        int16: msg.pcm,
        name: `Take ${new Date().toLocaleString()}`,
        source: "live",
        liveEvents: msg.liveEvents,
      });
      if (!view) return;
      view.id = crypto.randomUUID();
      view.createdAt = new Date().toISOString();
      adoptTrace(view);
      await persistTrace(view);
    } finally {
      savingRef.current = false;
    }
  };
  finishTakeRef.current = finishTake;

  const persistTrace = async (view: TraceView) => {
    const id = view.id ?? crypto.randomUUID();
    const record: TraceRecord = {
      id,
      name: view.name,
      createdAt: view.createdAt ?? new Date().toISOString(),
      source: view.source,
      profileId: view.profileId,
      guitarProfileId: view.guitarProfileId ?? view.profileId,
      detectorProfileId: view.detectorProfileId,
      detectorRevision: view.detectorRevision,
      dictionaryId: view.dictionaryId,
      sourceSampleRate: view.sourceSampleRate,
      pcm: view.pcm,
      durationMs: view.durationMs,
      config: view.config,
      backend: view.backend,
      frames: view.frames,
      K: view.K,
      activations: view.activations,
      summaries: view.summaries,
      events: view.events,
      liveEvents: view.liveEvents,
      annotations: view.annotations,
    };
    try {
      await repo.saveTrace(record);
      view.id = id;
      view.createdAt = record.createdAt;
      if (traceRef.current?.traceKey === view.traceKey) {
        traceRef.current = { ...traceRef.current, id, createdAt: record.createdAt };
        setTrace(traceRef.current);
      }
      setQuota(null);
      if (stateRef.current.tracesOpen) await refreshTraces();
    } catch (err) {
      if (err instanceof StorageError && err.code === "quota") {
        setQuota("Storage is full. Delete a trace or export it and try again.");
        return;
      }
      dispatch({ type: "patch", patch: { error: errorText(err) } });
    }
  };

  useEffect(() => {
    const client = session.client;
    if (!client) return;
    let cancelled = false;
    const offSummary = client.on("frameSummary", (msg) => {
      if (modeRef.current !== "live") return;
      ring.push(msg.summary, msg.positionActivations);
    });
    const offEvent = client.on("event", (msg) => {
      if (modeRef.current !== "live") return;
      events.push(msg.event);
    });
    const offTelemetry = client.on("telemetry", (msg) => {
      if (!cancelled) setTelemetry(msg);
    });
    const offError = client.on("error", (msg) => {
      if (msg.message === "cancelled" || msg.stage === "getFrame" || msg.stage === "getTraceRange") return;
      dispatch({ type: "patch", patch: { error: `${msg.stage}: ${msg.message}` } });
    });
    const offRecording = client.on("recording", (msg) => {
      if (msg.requestId === 0) void finishTakeRef.current(msg);
    });
    void client.init({ config: configRef.current }).then((ready) => {
      if (!cancelled) setSimd(ready.simd);
    });
    const last = readLastProfileId();
    if (last) void selectProfile(last);
    return () => {
      cancelled = true;
      offSummary();
      offEvent();
      offTelemetry();
      offError();
      offRecording();
    };
    // Subscriptions follow the worker client. Profile install reads refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.client]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    setExperiments(loadExperiments(window.localStorage));
  }, []);

  useEffect(() => {
    if (!store.state.tracesOpen) return;
    void refreshTraces().catch((err: unknown) => dispatch({ type: "patch", patch: { error: errorText(err) } }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store.state.tracesOpen]);

  useEffect(() => {
    const disposeLive = () => {
      basicPitchRef.current?.dispose();
      detectorRef.current?.dispose();
    };
    return () => {
      window.clearTimeout(reanalyzeTimer.current);
      stopReplay();
      disposeLive();
    };
  }, [basicPitchRef, detectorRef]);

  const scheduleReanalyze = () => {
    window.clearTimeout(reanalyzeTimer.current);
    reanalyzeTimer.current = window.setTimeout(() => {
      void reanalyze();
    }, 500);
  };

  const reanalyze = async () => {
    const trace = traceRef.current;
    if (!trace?.pcm || modeRef.current !== "trace") return;
    const config = configRef.current;
    const view = await analyzePcm({
      pcm: int16ToFloat(trace.pcm),
      sampleRate: trace.sourceSampleRate,
      traceKey: trace.traceKey,
      config,
      int16: trace.pcm,
      name: trace.name,
      source: trace.source,
      liveEvents: trace.liveEvents,
      id: trace.id,
      createdAt: trace.createdAt,
    });
    if (!view) return;
    view.profileId = trace.profileId;
    view.dictionaryId = dictionaryRef.current?.id ?? trace.dictionaryId;
    adoptTrace(view);
  };

  const commitConfig = () => {
    window.clearTimeout(commitTimer.current);
    const config = configRef.current;
    const revision = ++revisionRef.current;
    dispatch({ type: "patch", patch: { configRevision: revision } });
    const live = stateRef.current.runState === "live" || stateRef.current.runState === "recording";
    if (live && detectorRef.current) {
      detectorRef.current.setConfig(config, revision);
      if (pendingHopRestart.current) {
        pendingHopRestart.current = false;
        detectorRef.current.stop();
        detectorRef.current.start();
      }
    } else {
      sessionRef.current.client?.setConfig(config, revision);
    }
  };

  const flushConfig = () => {
    if (!stateRef.current.autoApply) return;
    commitConfig();
  };

  const adoptDetector = (id: string, settings: DetectorConfig, guitarId?: string) => {
    const next = mergeDetectorConfig(settings, {});
    configRef.current = next;
    if (typeof localStorage !== "undefined") {
      writeSelectedDetectorId(localStorage, id);
      if (guitarId) writeDetectorForGuitar(localStorage, guitarId, id);
    }
    dispatch({ type: "setDetectorProfile", id, config: next });
    pendingHopRestart.current = next.feature.hop !== stateRef.current.config.feature.hop;
    commitConfig();
    if (modeRef.current === "trace") scheduleReanalyze();
  };

  const applyRuntime = (partial: DeepPartial<DetectorConfig>) => {
    let next: DetectorConfig;
    try {
      next = mergeDetectorConfig(configRef.current, partial);
    } catch (err) {
      dispatch({ type: "patch", patch: { error: errorText(err) } });
      return;
    }
    if (canonicalFeatureJson(next.feature) !== canonicalFeatureJson(configRef.current.feature)) {
      dispatch({ type: "patch", patch: { error: "Feature changes need a dictionary rebuild." } });
      return;
    }
    if (next.feature.hop !== configRef.current.feature.hop) pendingHopRestart.current = true;
    configRef.current = next;
    const dirty = JSON.stringify(next) !== JSON.stringify(stateRef.current.savedConfig);
    dispatch({ type: "setConfig", config: next, dirty });
    window.clearTimeout(commitTimer.current);
    if (!stateRef.current.autoApply) return;
    commitTimer.current = window.setTimeout(commitConfig, 150);
    if (modeRef.current === "trace") scheduleReanalyze();
  };

  const applyPending = () => {
    commitConfig();
    if (modeRef.current === "trace") scheduleReanalyze();
  };

  const selectDetectorProfile = async (id: string) => {
    const row = await repo.getDetectorProfile(id);
    if (!row) {
      dispatch({ type: "patch", patch: { error: "Detector profile not found." } });
      return;
    }
    adoptDetector(row.id, row.settings, profileRef.current?.id);
  };

  const duplicateDetectorProfile = async (name?: string) => {
    const current = stateRef.current;
    const source = detectorProfilesRef.current.find((row) => row.id === current.detectorProfileId);
    const chosen = name?.trim() || `${source?.name ?? "Detector"} copy`;
    const row = await repo.createDetectorProfile({
      name: chosen,
      settings: configRef.current,
      basedOnPreset: source?.builtin ? source.id : source?.basedOnPreset,
    });
    setDetectorProfiles(await repo.listDetectorProfiles());
    adoptDetector(row.id, row.settings, profileRef.current?.id);
  };

  const saveDetectorAs = async () => {
    const source = detectorProfilesRef.current.find((row) => row.id === stateRef.current.detectorProfileId);
    const name = window.prompt("Save detector profile as", `${source?.name ?? "Detector"} copy`);
    if (!name?.trim()) return;
    await duplicateDetectorProfile(name.trim());
  };

  const renameDetectorProfile = async () => {
    const current = detectorProfilesRef.current.find((row) => row.id === stateRef.current.detectorProfileId);
    if (!current || current.builtin) {
      dispatch({ type: "patch", patch: { error: "Duplicate a built-in preset before renaming it." } });
      return;
    }
    const name = window.prompt("Rename detector profile", current.name);
    if (!name?.trim()) return;
    try {
      await repo.renameDetectorProfile(current.id, name.trim());
      setDetectorProfiles(await repo.listDetectorProfiles());
    } catch (err) {
      dispatch({ type: "patch", patch: { error: errorText(err) } });
    }
  };

  const deleteDetectorProfile = async () => {
    const current = detectorProfilesRef.current.find((row) => row.id === stateRef.current.detectorProfileId);
    if (!current || current.builtin) {
      dispatch({ type: "patch", patch: { error: "Built-in presets cannot be deleted." } });
      return;
    }
    if (!window.confirm(`Delete detector profile “${current.name}”?`)) return;
    try {
      await repo.deleteDetectorProfile(current.id);
      setDetectorProfiles(await repo.listDetectorProfiles());
      await selectDetectorProfile(LEGACY_PRESET_ID);
    } catch (err) {
      dispatch({ type: "patch", patch: { error: errorText(err) } });
    }
  };

  const resetDetectorProfile = async () => {
    const id = stateRef.current.detectorProfileId;
    try {
      const row = await repo.resetDetectorProfile(id);
      setDetectorProfiles(await repo.listDetectorProfiles());
      adoptDetector(row.id, row.settings, profileRef.current?.id);
    } catch (err) {
      dispatch({ type: "patch", patch: { error: errorText(err) } });
    }
  };

  const exportDetectorProfileFile = async () => {
    const id = stateRef.current.detectorProfileId;
    try {
      const json = await repo.exportDetectorProfile(id);
      const source = detectorProfilesRef.current.find((row) => row.id === id);
      const safe = (source?.name ?? "detector").replace(/[^\w.-]+/g, "-");
      downloadText(json, `${safe}.detector.json`, "application/json");
    } catch (err) {
      dispatch({ type: "patch", patch: { error: errorText(err) } });
    }
  };

  const importDetectorProfileFile = async (json: string) => {
    try {
      const row = await repo.importDetectorProfile(json);
      setDetectorProfiles(await repo.listDetectorProfiles());
      adoptDetector(row.id, row.settings, profileRef.current?.id);
    } catch (err) {
      dispatch({ type: "patch", patch: { error: errorText(err) } });
    }
  };

  const saveDetectorProfile = async () => {
    const current = stateRef.current;
    if (isBuiltinDetectorId(current.detectorProfileId)) {
      await duplicateDetectorProfile();
      return;
    }
    const row = await repo.saveDetectorProfile(current.detectorProfileId, configRef.current);
    setDetectorProfiles(await repo.listDetectorProfiles());
    adoptDetector(row.id, row.settings, profileRef.current?.id);
  };

  const revertDetector = () => {
    const saved = stateRef.current.savedConfig;
    configRef.current = saved;
    dispatch({ type: "setConfig", config: saved, dirty: false });
    commitConfig();
    if (modeRef.current === "trace") scheduleReanalyze();
  };

  const setBackend = (backend: SolverConfig["backend"]) => {
    applyRuntime({ solver: { backend } });
  };

  const startBasicPitch = async () => {
    const opened = sessionRef.current.liveRef.current;
    if (!opened || !stateRef.current.compareBasicPitch) return;
    basicPitchRef.current?.dispose();
    const adapter = new BasicPitchAdapter({ ctx: opened.ctx, stream: opened.stream });
    adapter.on("note_on", (note) => pitches.pushOn(note.id, note.pitchMidi, note.startMs));
    adapter.on("note_off", (note) => pitches.pushOff(note.id, note.endMs ?? note.startMs));
    try {
      await adapter.init();
      adapter.start();
      setBasicPitch(adapter);
    } catch (err) {
      adapter.dispose();
      dispatch({ type: "patch", patch: { error: errorText(err) } });
    }
  };

  const setBasicPitchEnabled = async (enabled: boolean) => {
    dispatch({ type: "setCompareBasicPitch", compareBasicPitch: enabled });
    if (!enabled) {
      basicPitchRef.current?.dispose();
      setBasicPitch(null);
      pitches.clear();
      return;
    }
    if (stateRef.current.runState === "live" || stateRef.current.runState === "recording") {
      await startBasicPitch();
    }
  };

  const start = async () => {
    if (opRef.current) return;
    const client = sessionRef.current.client;
    const currentProfile = profileRef.current;
    const dict = dictionaryRef.current;
    if (!client || !currentProfile || !dict) {
      dispatch({ type: "setError", error: "Load a profile with a dictionary before starting." });
      return;
    }
    opRef.current = true;
    stopReplay();
    dispatch({ type: "setRunState", runState: "starting" });
    try {
      detectorRef.current?.dispose();
      setDetector(null);
      await client.init({ config: configRef.current });
      const audio = sessionRef.current;
      const started = await audio.start({
        deviceId: preferredDeviceRef.current || audio.deviceId,
        channel: audio.channel,
        inputGain: currentProfile.inputGain > 0 ? currentProfile.inputGain : 1,
        attachToWorker: false,
        config: configRef.current,
      });
      const opened = audio.liveRef.current;
      if (!started || !opened) {
        dispatch({ type: "setRunState", runState: "idle" });
        return;
      }
      const detector = new NnlsDetector({
        ctx: opened.ctx,
        stream: opened.stream,
        channel: audio.channel,
        repo,
        client,
        config: configRef.current,
      });
      setDetector(detector);
      await detector.init();
      const status = await detector.loadProfile(currentProfile.id);
      dispatch({ type: "setStatus", status });
      const fresh = await repo.getDictionary(currentProfile.id, await featureFingerprint(configRef.current.feature));
      if (fresh) rememberDictionary(fresh);
      detector.subscribeFrames({ summaries: true, positionActivations: true });
      events.clear();
      pitches.clear();
      freezeRef.current = false;
      modeRef.current = "live";
      dispatch({ type: "patch", patch: { mode: "live", runState: "live", selectedFrame: undefined, error: undefined } });
      detector.start();
      if (stateRef.current.compareBasicPitch) await startBasicPitch();
    } catch (err) {
      dispatch({ type: "setError", error: errorText(err) });
    } finally {
      opRef.current = false;
    }
  };

  const stop = async () => {
    const recording = stateRef.current.runState === "recording";
    let take: RecordingMessage | null = null;
    if (recording && sessionRef.current.client) {
      try {
        take = await sessionRef.current.client.stopRecording();
      } catch (err) {
        if (!isCancelled(err)) dispatch({ type: "patch", patch: { error: errorText(err) } });
      }
    }
    stopReplay();
    teardownLive();
    if (take && take.pcm.length > 0) await finishTake(take);
    else if (stateRef.current.runState !== "analyzing" && stateRef.current.runState !== "offline") {
      dispatch({ type: "setRunState", runState: "idle" });
    }
  };

  const toggleRecord = async () => {
    const client = sessionRef.current.client;
    if (!client) return;
    if (stateRef.current.runState === "recording") {
      const take = await client.stopRecording();
      await finishTake(take);
      return;
    }
    if (stateRef.current.runState !== "live") {
      dispatch({ type: "patch", patch: { error: "Start the input before recording." } });
      return;
    }
    client.startRecording(RECORD_MAX_SEC);
    dispatch({ type: "setRunState", runState: "recording" });
  };

  const importWav = async (file: File) => {
    const client = sessionRef.current.client;
    if (!client || !dictionaryRef.current) {
      dispatch({ type: "setError", error: "Load a profile with a dictionary before importing audio." });
      return;
    }
    const decoded = decodeWav(await file.arrayBuffer());
    const channel: ChannelSelect = sessionRef.current.channel;
    const mono = toMono(decoded, channel);
    if (decoded.sampleRate > 0 && mono.length / decoded.sampleRate > RECORD_MAX_SEC) {
      dispatch({ type: "patch", patch: { error: "This file is longer than 5 minutes." } });
      return;
    }
    detectorRef.current?.stop();
    const view = await analyzePcm({
      pcm: mono.slice(),
      sampleRate: decoded.sampleRate,
      traceKey: `wav-${crypto.randomUUID()}`,
      config: configRef.current,
      int16: floatToInt16(mono),
      name: file.name.replace(/\.wav$/i, "") || "Import",
      source: "offline",
      liveEvents: [],
    });
    if (view) adoptTrace(view);
  };

  const saveCurrentTrace = async (name: string) => {
    const trace = traceRef.current;
    if (!trace) return;
    trace.name = name || trace.name;
    if (!trace.id) trace.id = crypto.randomUUID();
    if (!trace.createdAt) trace.createdAt = new Date().toISOString();
    setTrace({ ...trace });
    await persistTrace(trace);
  };

  const openTrace = async (id: string) => {
    const record = await repo.getTrace(id);
    if (!record) {
      dispatch({ type: "patch", patch: { error: "Trace not found." } });
      return;
    }
    const pcm = record.pcm ?? new Int16Array();
    const view: TraceView = {
      id: record.id,
      name: record.name,
      source: record.source,
      summaries: record.summaries ?? [],
      positionActivations: new Float32Array(),
      activations: record.activations ?? new Float32Array(),
      events: record.events,
      liveEvents: record.liveEvents ?? [],
      pcm,
      sourceSampleRate: record.sourceSampleRate,
      frames: record.frames,
      K: record.K,
      P: dictionaryRef.current?.positionKeys.length ?? 0,
      durationMs: record.durationMs,
      config: record.config,
      backend: record.backend,
      profileId: record.profileId,
      dictionaryId: record.dictionaryId,
      traceKey: `idb-${record.id}`,
      createdAt: record.createdAt,
      annotations: record.annotations,
    };
    adoptTrace(view);
    if (pcm.length === 0) return;
    const refreshed = await analyzePcm({
      pcm: int16ToFloat(pcm),
      sampleRate: record.sourceSampleRate,
      traceKey: view.traceKey,
      config: record.config,
      backend: record.backend,
      int16: pcm,
      name: record.name,
      source: record.source,
      liveEvents: record.liveEvents ?? [],
      id: record.id,
      createdAt: record.createdAt,
    });
    if (refreshed) adoptTrace(refreshed);
  };

  const deleteTrace = async (id: string) => {
    await repo.deleteTrace(id);
    if (traceRef.current?.id === id) {
      traceRef.current = null;
      setTrace(null);
      modeRef.current = "live";
      dispatch({ type: "patch", patch: { mode: "live", traceId: undefined, runState: "idle" } });
    }
    await refreshTraces();
  };

  const renameTrace = async (id: string, name: string) => {
    const record = await repo.getTrace(id);
    if (!record) return;
    await repo.saveTrace({ ...record, name });
    if (traceRef.current?.id === id) {
      traceRef.current = { ...traceRef.current, name };
      setTrace(traceRef.current);
    }
    await refreshTraces();
  };

  const replay = async () => {
    const trace = traceRef.current;
    if (!trace?.pcm || trace.pcm.length === 0) return;
    stopReplay();
    const ctx = new AudioContext();
    const floats = Float32Array.from(int16ToFloat(trace.pcm));
    const buffer = ctx.createBuffer(1, floats.length, trace.sourceSampleRate);
    buffer.copyToChannel(floats, 0);
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);
    const summary = displayedSummary();
    const offsetMs = summary?.timeMs ?? replayOffsetRef.current;
    source.onended = () => {
      if (replayRef.current?.source !== source) return;
      replayRef.current = null;
      dispatch({ type: "setRunState", runState: "offline" });
    };
    source.start(0, Math.max(0, offsetMs / 1000));
    replayRef.current = { source, ctx, startedAt: ctx.currentTime, offsetMs };
    dispatch({ type: "setRunState", runState: "replay" });
  };

  const pauseReplay = () => {
    stopReplay();
    if (stateRef.current.runState === "replay") dispatch({ type: "setRunState", runState: "offline" });
  };

  const selectFrame = (frameIndex: number) => {
    if (replayRef.current) pauseReplay();
    dispatch({ type: "setSelectedFrame", selectedFrame: frameIndex });
  };

  const freezeAt = (frameIndex: number | undefined) => {
    freezeRef.current = frameIndex !== undefined;
    dispatch({ type: "setSelectedFrame", selectedFrame: frameIndex });
  };

  const stepFrame = (delta: number) => {
    if (replayRef.current) pauseReplay();
    const trace = traceRef.current;
    if (modeRef.current === "trace" && trace && trace.summaries.length > 0) {
      const current = stateRef.current.selectedFrame ?? trace.summaries[0].frameIndex;
      const index = Math.max(0, trace.summaries.findIndex((frame) => frame.frameIndex === current));
      const next = trace.summaries[Math.min(trace.summaries.length - 1, Math.max(0, index + delta))];
      dispatch({ type: "setSelectedFrame", selectedFrame: next.frameIndex });
      return;
    }
    const span = ring.range();
    if (span.last < span.first) return;
    freezeRef.current = true;
    const current = stateRef.current.selectedFrame ?? span.last;
    const next = Math.min(span.last, Math.max(span.first, current + delta));
    dispatch({ type: "setSelectedFrame", selectedFrame: next });
  };

  const rebuildFeature = async (feature: FeatureConfig) => {
    const current = profileRef.current;
    const client = sessionRef.current.client;
    if (!current || !client) {
      dispatch({ type: "patch", patch: { error: "Load a profile before rebuilding." } });
      return;
    }
    if (stateRef.current.runState === "recording") return;
    dispatch({ type: "setProgress", progress: { done: 0, total: 1 } });
    try {
      const fingerprint = await featureFingerprint(feature);
      let dict = await repo.getDictionary(current.id, fingerprint);
      if (!dict) {
        const rebuilt = await rebuildProfile(repo, client, current.id, feature, DEFAULT_CALIBRATION_CONFIG, (stage, done, total) => {
          dispatch({ type: "setProgress", progress: { done, total: Math.max(total, 1) } });
          if (stage === "extract" && done === 0) dispatch({ type: "patch", patch: { error: undefined } });
        });
        dict = rebuilt.dictionary;
        if (rebuilt.needsRecapture.length > 0) {
          dispatch({
            type: "patch",
            patch: { error: `Rebuild finished. ${rebuilt.needsRecapture.length} positions need a new capture.` },
          });
        }
      }
      const next = mergeDetectorConfig(configRef.current, { feature });
      configRef.current = next;
      dispatch({ type: "setConfig", config: next });
      await client.loadDictionary(dict);
      rememberDictionary(dict);
      if (detectorRef.current) commitConfig();
      const updated = await repo.getProfile(current.id);
      if (updated) await installProfile(updated);
      dispatch({ type: "setProgress", progress: undefined });
      if (modeRef.current === "trace") await reanalyze();
    } catch (err) {
      dispatch({ type: "setProgress", progress: undefined });
      dispatch({ type: "patch", patch: { error: errorText(err) } });
    }
  };

  const applyLoadedConfig = (next: DetectorConfig) => {
    const featureChanged = canonicalFeatureJson(next.feature) !== canonicalFeatureJson(configRef.current.feature);
    pendingHopRestart.current = next.feature.hop !== stateRef.current.config.feature.hop;
    configRef.current = next;
    dispatch({
      type: "setConfig",
      config: next,
      dirty: JSON.stringify(next) !== JSON.stringify(stateRef.current.savedConfig),
    });
    commitConfig();
    if (featureChanged) {
      dispatch({ type: "patch", patch: { error: "Feature settings differ. Rebuild the dictionary to use them." } });
      return;
    }
    if (modeRef.current === "trace") scheduleReanalyze();
  };

  const resetConfig = () => {
    applyLoadedConfig(DEFAULT_DETECTOR_CONFIG);
  };

  const writeExperiments = (next: Experiment[]) => {
    setExperiments(next);
    if (typeof window !== "undefined") saveExperiments(window.localStorage, next);
  };

  const saveExperiment = (name: string) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    writeExperiments(
      upsertExperiment(experiments, { name: trimmed, config: configRef.current, savedAt: new Date().toISOString() }),
    );
  };

  const loadExperiment = (name: string) => {
    const found = experiments.find((item) => item.name === name);
    if (found) applyLoadedConfig(found.config);
  };

  const deleteExperiment = (name: string) => {
    writeExperiments(experiments.filter((item) => item.name !== name));
  };

  const exportExperimentsFile = () => {
    downloadText(exportExperiments(experiments), "nnls-experiments.json", "application/json");
  };

  const importExperimentsFile = (json: string) => {
    const incoming = importExperiments(json);
    let next = experiments;
    for (const item of incoming) next = upsertExperiment(next, item);
    writeExperiments(next);
  };

  const resolvePick = (pick: ComparePick): { config: DetectorConfig; backend?: SolverBackendName; label: string } => {
    if (pick.kind === "current") {
      return { config: configRef.current, label: "Current" };
    }
    if (pick.kind === "backend") {
      return {
        config: mergeDetectorConfig(configRef.current, { solver: { backend: pick.backend } }),
        backend: pick.backend,
        label: pick.backend,
      };
    }
    if (pick.kind === "detector") {
      const found = detectorProfilesRef.current.find((row) => row.id === pick.id);
      if (!found) throw new Error(`Missing detector profile ${pick.id}`);
      const backend = found.settings.solver.backend === "auto" ? undefined : found.settings.solver.backend;
      return { config: found.settings, backend, label: found.name };
    }
    const found = experiments.find((item) => item.name === pick.name);
    if (!found) throw new Error(`Missing experiment ${pick.name}`);
    const backend = found.config.solver.backend === "auto" ? undefined : found.config.solver.backend;
    return { config: found.config, backend, label: found.name };
  };

  const runComparison = async (a: ComparePick, b: ComparePick) => {
    const trace = traceRef.current;
    const client = sessionRef.current.client;
    if (!trace?.pcm || trace.pcm.length === 0 || !client) {
      dispatch({ type: "patch", patch: { error: "Import or record audio before comparing." } });
      return;
    }
    const left = resolvePick(a);
    const right = resolvePick(b);
    dispatch({ type: "setRunState", runState: "analyzing" });
    const base = int16ToFloat(trace.pcm);
    const run = (pcm: Float32Array, traceKey: string, pick: { config: DetectorConfig; backend?: SolverBackendName }) =>
      client.analyzeOffline(pcm, trace.sourceSampleRate, {
        traceKey,
        configOverride: pick.config,
        backend: pick.backend,
        onProgress: (done, total) => dispatch({ type: "setProgress", progress: { done, total } }),
      });
    try {
      const resultA = await run(base.slice(), "cmpA", left);
      const resultB = await run(base.slice(), "cmpB", right);
      const rangeA = await client.getTraceRange({ traceKey: "cmpA" }, 0, Math.max(resultA.frames, 1));
      const rangeB = await client.getTraceRange({ traceKey: "cmpB" }, 0, Math.max(resultB.frames, 1));
      const frames = Math.min(resultA.frames, resultB.frames);
      const K = dictionaryRef.current?.K ?? trace.K;
      setComparison({
        labelA: left.label,
        labelB: right.label,
        frames,
        diff: diffActivations(rangeA.activations, rangeB.activations, frames, K),
        events: diffEvents(resultA.events, resultB.events),
        timingA: timingStats(resultA.summaries),
        timingB: timingStats(resultB.summaries),
        summariesA: resultA.summaries,
        summariesB: resultB.summaries,
      });
      dispatch({ type: "patch", patch: { compareOpen: true, runState: "offline", progress: undefined, error: undefined } });
    } catch (err) {
      if (!isCancelled(err)) dispatch({ type: "setError", error: errorText(err) });
    }
  };

  const clearComparison = async () => {
    setComparison(null);
    dispatch({ type: "patch", patch: { compareOpen: false } });
    const trace = traceRef.current;
    const client = sessionRef.current.client;
    if (!trace?.pcm || trace.pcm.length === 0 || !client) return;
    dispatch({ type: "setRunState", runState: "analyzing" });
    try {
      await client.analyzeOffline(int16ToFloat(trace.pcm), trace.sourceSampleRate, {
        traceKey: trace.traceKey,
        configOverride: trace.config,
        backend: trace.backend,
        onProgress: (done, total) => dispatch({ type: "setProgress", progress: { done, total } }),
      });
      dispatch({ type: "patch", patch: { runState: "offline", progress: undefined } });
    } catch (err) {
      if (!isCancelled(err)) dispatch({ type: "setError", error: errorText(err) });
    }
  };

  const runBenchmark = async () => {
    const client = sessionRef.current.client;
    const dict = dictionaryRef.current;
    if (!client || !dict) {
      dispatch({ type: "patch", patch: { error: "Load a dictionary before benchmarking." } });
      return;
    }
    try {
      const results = await client.benchmark({ K: dict.K, F: dict.F, frames: 32, backends: ["ts", "wasm-scalar", "wasm-simd"] });
      setBenchmark(results);
    } catch (err) {
      dispatch({ type: "patch", patch: { error: errorText(err) } });
    }
  };

  const exportTrace = async (kind: "json" | "long-csv" | "frames-csv" | "wav") => {
    const trace = traceRef.current;
    if (!trace) return;
    const range = stateRef.current.selection ?? { from: 0, to: trace.frames };
    const safe = trace.name.replace(/[^\w.-]+/g, "-") || "trace";
    try {
      if (kind === "json") {
        const json = await buildTraceExport(trace, dictionaryRef.current, range, {
          includeActivations: true,
          exportedAt: new Date().toISOString(),
        });
        downloadText(json, `${safe}.json`, "application/json");
        return;
      }
      if (kind === "long-csv") {
        downloadText(buildLongCsv(trace, dictionaryRef.current, range, trace.annotations), `${safe}-positions.csv`, "text/csv");
        return;
      }
      if (kind === "frames-csv") {
        downloadText(buildFramesCsv(trace, range), `${safe}-frames.csv`, "text/csv");
        return;
      }
      downloadBlob(buildWav(trace, range), `${safe}.wav`);
    } catch (err) {
      dispatch({ type: "patch", patch: { error: errorText(err) } });
    }
  };

  const getFrame = (source: "live" | { traceKey: string }, frameIndex: number) => {
    const client = sessionRef.current.client;
    if (!client) return Promise.reject(new Error("NNLS worker is not ready"));
    return client.getFrame(source, frameIndex, 6);
  };

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      if (typeof localStorage === "undefined") return;
      if (!localStorage.getItem(EXPERIMENTS_MIGRATED_KEY)) {
        for (const item of loadExperiments(localStorage)) {
          try {
            await repo.createDetectorProfile({ name: item.name, settings: item.config });
          } catch {
            /* The original experiment key stays in place. */
          }
        }
        localStorage.setItem(EXPERIMENTS_MIGRATED_KEY, "1");
      }
      const rows = await repo.listDetectorProfiles();
      if (cancelled) return;
      setDetectorProfiles(rows);
      const selected = rows.find((row) => row.id === readSelectedDetectorId(localStorage)) ?? rows[0];
      if (selected) adoptDetector(selected.id, selected.settings);
    })();
    return () => {
      cancelled = true;
      window.clearTimeout(commitTimer.current);
    };
    // Load the saved detector once. adoptDetector is recreated each render and must not retrigger this.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repo]);

  useEffect(() => {
    const client = session.client;
    if (!client) return;
    return client.on("configApplied", (msg) => {
      if (msg.revision < revisionRef.current) return;
      dispatch({ type: "patch", patch: { appliedRevision: msg.revision } });
    });
  }, [session.client, dispatch]);

  useEffect(() => {
    let raf = 0;
    let last = 0;
    const loop = (now: number) => {
      raf = requestAnimationFrame(loop);
      const run = stateRef.current.runState;
      const moving = run === "live" || run === "recording" || run === "replay";
      if (!moving || (typeof document !== "undefined" && document.hidden)) return;
      if (now - last < 1000 / 12) return;
      last = now;
      setClock((value) => value + 1);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, []);

  useEffect(() => {
    let raf = 0;
    let last = 0;
    const loop = (now: number) => {
      raf = requestAnimationFrame(loop);
      if (stateRef.current.runState !== "replay" || !replayRef.current || !traceRef.current) return;
      if (now - last < 1000 / 12) return;
      last = now;
      const play = replayRef.current;
      const elapsed = (play.ctx.currentTime - play.startedAt) * 1000;
      const index = frameIndexAtTime(traceRef.current.summaries, play.offsetMs + elapsed);
      if (index !== stateRef.current.selectedFrame) dispatch({ type: "setSelectedFrame", selectedFrame: index });
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [dispatch, traceRef]);

  const api: PlaygroundApi = {
    state: store.state,
    stateRef,
    dispatch,
    ring,
    events,
    pitches,
    trace: store.trace,
    traceRef,
    dictionary,
    dictionaryRef,
    profile,
    repo,
    session,
    telemetry,
    simd,
    drawMeter,
    freezeRef,
    quota,
    clearQuota: () => setQuota(null),
    experiments,
    detectorProfiles,
    comparison,
    traces,
    benchmark,
    detectorRef,
    preferredDeviceRef,
    setChannel: (channel: ChannelSelect) => {
      sessionRef.current.setChannel(channel);
      detectorRef.current?.setChannel(channel);
    },
    selectProfile,
    skipRefresh: async () => {
      const current = profileRef.current;
      if (!current) return;
      const record: SessionRecord = {
        id: crypto.randomUUID(),
        profileId: current.id,
        createdAt: new Date().toISOString(),
        skipped: true,
        persisted: false,
        warnings: [],
      };
      await repo.saveSession(record);
      writeSessionPointer({ profileId: current.id, sessionId: record.id });
      await installProfile(current);
    },
    setBackend,
    setBasicPitchEnabled,
    start,
    stop,
    toggleRecord,
    importWav,
    saveCurrentTrace,
    openTrace,
    deleteTrace,
    renameTrace,
    refreshTraces,
    replay,
    pauseReplay,
    stepFrame,
    selectFrame,
    freezeAt,
    applyRuntime,
    flushConfig,
    selectDetectorProfile,
    duplicateDetectorProfile,
    saveDetectorProfile,
    saveDetectorAs,
    renameDetectorProfile,
    deleteDetectorProfile,
    resetDetectorProfile,
    exportDetectorProfile: exportDetectorProfileFile,
    importDetectorProfile: importDetectorProfileFile,
    revertDetector,
    applyPending,
    rebuildFeature,
    resetConfig,
    saveExperiment,
    loadExperiment,
    deleteExperiment,
    exportExperimentsFile,
    importExperimentsFile,
    runComparison,
    clearComparison,
    runBenchmark,
    exportTrace,
    displayedSummary,
    getFrame,
  };

  return <PlaygroundContext.Provider value={api}>{children}</PlaygroundContext.Provider>;
}
