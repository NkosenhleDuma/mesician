"use client";

import { useEffect, useRef, useState } from "react";
import { AudioDiagnostics, type AudioDiagnosticsSnapshot } from "@/components/audio/AudioDiagnostics";
import {
  AudioInputError,
  describeAudioInputError,
  openAudioInput,
  type OpenedAudioInput,
} from "@/lib/audio/open-audio-input";
import {
  getRememberedInput,
  listAudioInputs,
  rememberInput,
  resolveRememberedInput,
  subscribeDeviceChanges,
  type AudioInputInfo,
} from "@/lib/audio-detection/capture/input-devices";
import { PcmStreamCapture, type ChannelSelect, type MeterReading } from "@/lib/audio-detection/capture/pcm-stream-capture";
import { probePitchWindow } from "@/lib/audio-detection/calibration/noise";
import { synthPluck } from "@/lib/audio-detection/dsp/__test-utils__/synth";
import { decodeWav, toMono } from "@/lib/audio-detection/dsp/wav";
import { formatBenchMarkdown } from "@/lib/audio-detection/nnls/benchmark";
import { requestPersistentStorage } from "@/lib/audio-detection/profiles/persistence";
import type { CompiledDictionary } from "@/lib/audio-detection/profiles/schema";
import { DEFAULT_CALIBRATION_CONFIG, DEFAULT_DETECTOR_CONFIG, type SolverConfig } from "@/lib/audio-detection/shared/config";
import { featureBinRange } from "@/lib/audio-detection/shared/fingerprint";
import type { SolverBackendName } from "@/lib/audio-detection/shared/types";
import { NnlsWorkerClient } from "@/lib/audio-detection/worker/nnls-worker-client";
import type { WorkerOutbound } from "@/lib/audio-detection/worker/protocol";

type Peak = { hz: number; mag: number };
type Telemetry = Extract<WorkerOutbound, { type: "telemetry" }>;
type InputView = {
  ctxState: AudioContextState;
  ctxSampleRate: number;
  baseLatency: number;
  trackLabel: string;
  trackSettings: MediaTrackSettings;
  warnings: string[];
};
type OfflineView = {
  frames: number;
  durationMs: number;
  samples: number;
  sampleRate: number;
};

const CHANNELS: ChannelSelect[] = [0, 1, "mix"];
const FEATURE_F = featureBinRange(DEFAULT_DETECTOR_CONFIG.feature).F;
const SOLVER_CHOICES: SolverConfig["backend"][] = ["auto", "wasm-simd", "wasm-scalar", "ts"];
const BENCH_BACKENDS: SolverBackendName[] = ["ts", "wasm-scalar", "wasm-simd"];
const BENCH_K = [264, 300];
const BENCH_FRAMES = 2000;

function dbLabel(amplitude: number): string {
  if (!(amplitude > 0)) return "-inf";
  return (20 * Math.log10(amplitude)).toFixed(1);
}

function deviceLabel(device: AudioInputInfo, index: number): string {
  return device.label || `Input ${index + 1}`;
}

function topPeaks(msg: Extract<WorkerOutbound, { type: "spectrumPeek" }>): Peak[] {
  const rows: Peak[] = [];
  for (let i = 0; i < msg.bins.length; i++) {
    rows.push({ hz: (msg.binLo + i) * msg.binHz, mag: msg.bins[i] ?? 0 });
  }
  rows.sort((a, b) => b.mag - a.mag);
  return rows.slice(0, 5);
}

function errorText(err: unknown): string {
  return err instanceof Error && err.message ? err.message : "Something went wrong.";
}

function startError(err: unknown): string {
  if (err instanceof AudioInputError) return describeAudioInputError(err);
  return errorText(err);
}

export function SmokePanel() {
  const clientRef = useRef<NnlsWorkerClient | null>(null);
  const captureRef = useRef<PcmStreamCapture | null>(null);
  const openedRef = useRef<OpenedAudioInput | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const aliveRef = useRef(true);
  const startLock = useRef(false);

  const [devices, setDevices] = useState<AudioInputInfo[]>([]);
  const [deviceId, setDeviceId] = useState("");
  const [channel, setChannel] = useState<ChannelSelect>(0);
  const [running, setRunning] = useState(false);
  const [starting, setStarting] = useState(false);
  const [meter, setMeter] = useState<MeterReading | null>(null);
  const [telemetry, setTelemetry] = useState<Telemetry | null>(null);
  const [peaks, setPeaks] = useState<Peak[]>([]);
  const [inputView, setInputView] = useState<InputView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [importProgress, setImportProgress] = useState(0);
  const [offline, setOffline] = useState<OfflineView | null>(null);
  const [ready, setReady] = useState<{ backend: string; simd: boolean } | null>(null);
  const [backendChoice, setBackendChoice] = useState<SolverConfig["backend"]>("auto");
  const [dictionaryLabel, setDictionaryLabel] = useState<string | null>(null);
  const [dictBusy, setDictBusy] = useState(false);
  const [benching, setBenching] = useState(false);
  const [benchMarkdown, setBenchMarkdown] = useState("");
  const [copyNote, setCopyNote] = useState<string | null>(null);
  const [probeOn, setProbeOn] = useState(false);
  const [pitch, setPitch] = useState<{ hz: number | null; confidence: number; rms: number } | null>(null);
  const [synthHz, setSynthHz] = useState<string | null>(null);
  const [captureNote, setCaptureNote] = useState<string | null>(null);
  const [calBusy, setCalBusy] = useState(false);

  const releaseInput = () => {
    const capture = captureRef.current;
    captureRef.current = null;
    if (capture) {
      capture.onDeviceLost = null;
      capture.onMeter = null;
      capture.disconnect();
    }
    const client = clientRef.current;
    try {
      client?.stopLive();
      client?.detachCapture();
    } catch {
      /* Init may still be in flight. */
    }
    const opened = openedRef.current;
    openedRef.current = null;
    return opened?.close() ?? Promise.resolve();
  };

  useEffect(() => {
    aliveRef.current = true;
    const client = new NnlsWorkerClient();
    clientRef.current = client;
    const offTel = client.on("telemetry", (msg) => {
      if (aliveRef.current) setTelemetry(msg);
    });
    const offSpec = client.on("spectrumPeek", (msg) => {
      if (aliveRef.current) setPeaks(topPeaks(msg));
    });
    const offErr = client.on("error", (msg) => {
      if (aliveRef.current) setError(msg.message);
    });
    const offPitch = client.on("pitch", (msg) => {
      if (!aliveRef.current) return;
      setPitch({ hz: msg.hz, confidence: msg.confidence, rms: msg.rms });
    });
    void requestPersistentStorage().then((state) => {
      console.log(`persistent storage: ${state}`);
    });
    void client
      .init({ config: DEFAULT_DETECTOR_CONFIG })
      .then((result) => {
        if (!aliveRef.current) return;
        setReady(result);
        client.subscribeSpectrum(true);
      })
      .catch((err: unknown) => {
        if (aliveRef.current) setError(errorText(err));
      });

    const refresh = () => {
      void listAudioInputs().then((list) => {
        if (!aliveRef.current) return;
        setDevices(list);
        const match = resolveRememberedInput(list);
        setDeviceId((current) => {
          if (current && list.some((device) => device.deviceId === current)) return current;
          return match?.deviceId ?? current;
        });
      });
    };
    const saved = getRememberedInput();
    if (saved) {
      setChannel(saved.channel);
      setDeviceId(saved.deviceId);
    }
    refresh();
    const unsub = subscribeDeviceChanges(refresh);

    return () => {
      aliveRef.current = false;
      unsub();
      offTel();
      offSpec();
      offErr();
      offPitch();
      void releaseInput();
      client.dispose();
      clientRef.current = null;
    };
  }, []);

  const stop = () => {
    void releaseInput();
    setRunning(false);
    setMeter(null);
    setInputView(null);
    setPeaks([]);
    setTelemetry(null);
  };

  const finishStart = async (
    opening: Promise<OpenedAudioInput>,
    selected: string,
    selectedChannel: ChannelSelect,
  ) => {
    try {
      const client = clientRef.current;
      if (!client) throw new Error("NNLS worker is not ready");
      await client.init({ config: DEFAULT_DETECTOR_CONFIG });
      const opened = await opening;
      if (!aliveRef.current) {
        await opened.close();
        return;
      }
      openedRef.current = opened;
      const capture = new PcmStreamCapture(opened.ctx);
      capture.onMeter = (reading) => {
        if (aliveRef.current) setMeter(reading);
      };
      capture.onDeviceLost = () => {
        if (!aliveRef.current) return;
        setError("Input device disconnected.");
        stop();
      };
      captureRef.current = capture;
      const channelPort = new MessageChannel();
      client.attachCapture(channelPort.port2, capture.sourceSampleRate, 1);
      await capture.connect(opened.stream, { channel: selectedChannel, workerPort: channelPort.port1 });
      client.subscribeSpectrum(true);
      client.startLive();
      rememberInput({
        deviceId: opened.settings.deviceId || selected,
        label: opened.track.label,
        channel: selectedChannel,
      });
      setInputView({
        ctxState: opened.ctx.state,
        ctxSampleRate: opened.ctx.sampleRate,
        baseLatency: opened.ctx.baseLatency ?? 0,
        trackLabel: opened.track.label,
        trackSettings: opened.settings,
        warnings: opened.warnings,
      });
      setRunning(true);
      const list = await listAudioInputs();
      if (aliveRef.current) setDevices(list);
    } catch (err) {
      captureRef.current?.disconnect();
      captureRef.current = null;
      try {
        clientRef.current?.detachCapture();
      } catch {
        /* The worker may not be ready. */
      }
      try {
        const opened = await opening;
        await opened.close();
      } catch {
        /* The original failure is the one to show. */
      }
      openedRef.current = null;
      if (aliveRef.current) setError(startError(err));
    } finally {
      startLock.current = false;
      if (aliveRef.current) setStarting(false);
    }
  };

  const chooseChannel = (next: ChannelSelect) => {
    setChannel(next);
    captureRef.current?.setChannel(next);
    if (running && inputView) {
      rememberInput({
        deviceId: inputView.trackSettings.deviceId || deviceId,
        label: inputView.trackLabel,
        channel: next,
      });
    }
  };

  const importWav = async (file: File) => {
    setError(null);
    setOffline(null);
    setImporting(true);
    setImportProgress(0);
    try {
      const client = clientRef.current;
      if (!client) throw new Error("NNLS worker is not ready");
      await client.init({ config: DEFAULT_DETECTOR_CONFIG });
      const decoded = decodeWav(await file.arrayBuffer());
      const mono = toMono(decoded, channel);
      const result = await client.analyzeOffline(mono, decoded.sampleRate, {
        onProgress: (done, total) => {
          if (aliveRef.current) setImportProgress(total > 0 ? done / total : 1);
        },
      });
      if (!aliveRef.current) return;
      setOffline({
        frames: result.frames,
        durationMs: result.durationMs,
        samples: mono.length,
        sampleRate: decoded.sampleRate,
      });
    } catch (err) {
      if (aliveRef.current) setError(errorText(err));
    } finally {
      if (aliveRef.current) setImporting(false);
    }
  };

  const chooseBackend = (value: SolverConfig["backend"]) => {
    setBackendChoice(value);
    setCopyNote(null);
    try {
      clientRef.current?.setConfig({ solver: { backend: value } });
    } catch (err) {
      setError(errorText(err));
    }
  };

  const loadDictionary = async () => {
    setError(null);
    setDictBusy(true);
    try {
      const client = clientRef.current;
      if (!client) throw new Error("NNLS worker is not ready");
      const result = await client.loadSyntheticDictionary(264, 1);
      if (!aliveRef.current) return;
      setDictionaryLabel(`K=${result.K} · ${result.backend}`);
    } catch (err) {
      if (aliveRef.current) setError(errorText(err));
    } finally {
      if (aliveRef.current) setDictBusy(false);
    }
  };

  const runBenchmark = async () => {
    setError(null);
    setCopyNote(null);
    setBenching(true);
    setBenchMarkdown("");
    try {
      const client = clientRef.current;
      if (!client) throw new Error("NNLS worker is not ready");
      const rows = [];
      for (const K of BENCH_K) {
        const part = await client.benchmark({
          K,
          F: FEATURE_F,
          frames: BENCH_FRAMES,
          backends: BENCH_BACKENDS,
        });
        rows.push(...part);
        if (aliveRef.current) setBenchMarkdown(formatBenchMarkdown(rows));
      }
    } catch (err) {
      if (aliveRef.current) setError(errorText(err));
    } finally {
      if (aliveRef.current) setBenching(false);
    }
  };

  const copyBenchmark = async () => {
    if (!benchMarkdown) return;
    try {
      await navigator.clipboard.writeText(benchMarkdown);
      if (aliveRef.current) setCopyNote("Copied");
    } catch {
      if (aliveRef.current) setCopyNote("Copy failed");
    }
  };

  const toggleProbe = () => {
    const next = !probeOn;
    setProbeOn(next);
    try {
      clientRef.current?.setPitchProbe(next);
    } catch (err) {
      setError(errorText(err));
    }
  };

  const readSyntheticA2 = () => {
    const pcm = synthPluck(45, 0, 0.5, 22050);
    const probed = probePitchWindow(pcm.subarray(2000, 2000 + 2048), 22050);
    const cents = probed.hz === null ? null : 1200 * Math.log2(probed.hz / 110);
    setSynthHz(
      probed.hz === null
        ? "no pitch"
        : `${probed.hz.toFixed(2)} Hz · ${cents?.toFixed(1)} cents · rms ${probed.rms.toFixed(3)}`,
    );
  };

  const captureOpenA = async () => {
    setError(null);
    setCaptureNote(null);
    if (!running) {
      setError("Start live capture before recording a pluck.");
      return;
    }
    const client = clientRef.current;
    if (!client) {
      setError("NNLS worker is not ready");
      return;
    }
    setCalBusy(true);
    try {
      const result = await client.beginCalibration({
        position: { string: 5, fret: 0, pitchMidi: 45 },
        intensity: "normal",
        expectedHz: 110,
        armDelayMs: 200,
        noiseRms: 1e-4,
        noiseFloor: null,
        cfg: DEFAULT_CALIBRATION_CONFIG,
      });
      if (!aliveRef.current) return;
      const reasons = result.reasons.length > 0 ? result.reasons.join(", ") : "none";
      const yin = result.quality.yinHz === null ? "—" : `${result.quality.yinHz.toFixed(1)} Hz`;
      setCaptureNote(
        `${result.verdict} · reasons ${reasons} · peak ${result.quality.peak.toFixed(3)} · snr ${result.quality.snrDb.toFixed(1)} dB · sustain ${result.quality.sustainMs.toFixed(0)} ms · yin ${yin}`,
      );
    } catch (err) {
      if (aliveRef.current) setError(errorText(err));
    } finally {
      if (aliveRef.current) setCalBusy(false);
    }
  };

  const loadToyDictionary = async () => {
    setError(null);
    setDictBusy(true);
    try {
      const client = clientRef.current;
      if (!client) throw new Error("NNLS worker is not ready");
      const range = featureBinRange(DEFAULT_DETECTOR_CONFIG.feature);
      const columns = new Float32Array(range.F * 2);
      columns[0] = 1;
      columns[range.F + 1] = 1;
      const dictionary: CompiledDictionary = {
        id: "toy",
        profileId: "toy",
        featureFingerprint: "f1-toy",
        builderVersion: 1,
        createdAt: "2026-01-01T00:00:00.000Z",
        F: range.F,
        K: 2,
        binLo: range.binLo,
        binHi: range.binHi,
        columns,
        columnNorms: new Float32Array([1, 1]),
        columnMap: [
          { string: 6, fret: 0, variant: "attack" },
          { string: 6, fret: 0, variant: "sustain" },
        ],
        positionKeys: ["6:0"],
        positionColumns: new Int32Array([0, 1]),
        weights: null,
        noiseFloor: null,
        noiseRms: 0,
        noiseNorm: 0,
        leakageThresholds: new Float32Array([0]),
        correlatedPairs: [],
        missingPositions: [],
        flaggedPositions: [],
        sourcePluckIds: [],
      };
      const result = await client.loadDictionary(dictionary);
      if (!aliveRef.current) return;
      setDictionaryLabel(`K=${result.K} · ${result.backend}`);
    } catch (err) {
      if (aliveRef.current) setError(errorText(err));
    } finally {
      if (aliveRef.current) setDictBusy(false);
    }
  };

  const peakDb = meter && meter.peak > 0 ? 20 * Math.log10(meter.peak) : -120;
  const meterWidth = Math.min(100, Math.max(0, ((peakDb + 60) / 60) * 100));
  const snapshot: AudioDiagnosticsSnapshot = {
    secureContext: typeof window !== "undefined" && window.isSecureContext,
    ctxState: inputView?.ctxState,
    ctxSampleRate: inputView?.ctxSampleRate,
    baseLatency: inputView?.baseLatency,
    trackLabel: inputView?.trackLabel,
    trackSettings: inputView?.trackSettings,
    inputWarnings: inputView?.warnings ?? [],
    lastRms: meter?.rms,
    detectorStatus: running ? "live" : "idle",
    lastError: error,
    userAgent: typeof navigator !== "undefined" ? navigator.userAgent : "",
  };
  const audioMs = offline ? (offline.samples / offline.sampleRate) * 1000 : 0;

  return (
    <div className="space-y-4 text-sm text-zinc-200">
      <div>
        <h1 className="text-lg font-medium text-white">NNLS smoke panel</h1>
        <p className="mt-1 text-zinc-400">
          Live capture and WAV import. With a synthetic dictionary loaded, every frame is solved.
        </p>
      </div>

      <div className="flex flex-wrap items-end gap-3">
        <label className="flex flex-col gap-1 text-xs text-zinc-400">
          Input
          <select
            value={deviceId}
            onChange={(ev) => setDeviceId(ev.target.value)}
            className="rounded-md border border-zinc-700 bg-zinc-900 px-3 py-2 text-sm text-zinc-200"
          >
            <option value="">Default</option>
            {devices.map((device, index) => (
              <option key={device.deviceId || index} value={device.deviceId}>
                {deviceLabel(device, index)}
              </option>
            ))}
          </select>
        </label>
        <div className="flex flex-col gap-1 text-xs text-zinc-400">
          Channel
          <div className="flex gap-1">
            {CHANNELS.map((item) => (
              <button
                key={String(item)}
                type="button"
                onClick={() => chooseChannel(item)}
                className={`rounded-md border px-3 py-2 text-sm ${
                  channel === item
                    ? "border-zinc-400 text-white"
                    : "border-zinc-700 text-zinc-300 hover:border-zinc-500"
                }`}
              >
                {item === "mix" ? "mix" : String(item)}
              </button>
            ))}
          </div>
        </div>
        {running ? (
          <button
            type="button"
            onClick={stop}
            className="rounded-md border border-zinc-700 px-5 py-2.5 text-sm text-zinc-300 hover:border-zinc-500 hover:text-white"
          >
            Stop
          </button>
        ) : (
          <button
            type="button"
            onClick={() => {
              const opening = openAudioInput({
                deviceId: deviceId ? deviceId : undefined,
                channelCount: 2,
              });
              if (startLock.current) {
                void opening.then((opened) => opened.close()).catch(() => {});
                return;
              }
              startLock.current = true;
              const selected = deviceId;
              const selectedChannel = channel;
              setStarting(true);
              setError(null);
              void finishStart(opening, selected, selectedChannel);
            }}
            disabled={starting}
            className="rounded-md border border-zinc-700 px-5 py-2.5 text-sm text-zinc-300 hover:border-zinc-500 hover:text-white disabled:cursor-not-allowed disabled:opacity-60"
          >
            {starting ? "Starting…" : "Start"}
          </button>
        )}
        <button
          type="button"
          onClick={() => fileRef.current?.click()}
          disabled={importing}
          className="rounded-md border border-zinc-700 px-5 py-2.5 text-sm text-zinc-300 hover:border-zinc-500 hover:text-white disabled:cursor-not-allowed disabled:opacity-60"
        >
          {importing ? `Importing ${Math.round(importProgress * 100)}%` : "Import WAV"}
        </button>
        <input
          ref={fileRef}
          type="file"
          accept=".wav,audio/wav,audio/wave,audio/x-wav"
          className="hidden"
          onChange={(ev) => {
            const file = ev.target.files?.[0];
            ev.target.value = "";
            if (file) void importWav(file);
          }}
        />
      </div>

      {error ? <p className="text-red-300">{error}</p> : null}

      <section className="rounded-lg border border-zinc-800 bg-zinc-950/60 p-3">
        <div className="mb-2 flex items-center justify-between gap-3">
          <h2 className="font-medium text-zinc-200">Level</h2>
          <span
            className={`rounded px-2 py-0.5 text-xs ${
              meter?.clipped ? "bg-red-500 text-white" : "bg-zinc-800 text-zinc-500"
            }`}
          >
            {meter?.clipped ? "clip" : "no clip"}
          </span>
        </div>
        <div className="h-2 overflow-hidden rounded bg-zinc-800">
          <div className="h-full bg-emerald-500" style={{ width: `${meterWidth}%` }} />
        </div>
        <p className="mt-2 text-xs text-zinc-400">
          peak {meter ? `${dbLabel(meter.peak)} dBFS` : "—"} · rms {meter ? `${dbLabel(meter.rms)} dBFS` : "—"}
        </p>
      </section>

      <section className="grid gap-2 rounded-lg border border-zinc-800 bg-zinc-950/60 p-3 text-xs text-zinc-300 sm:grid-cols-4">
        <Stat label="frames/s" value={telemetry ? telemetry.framesPerSec.toFixed(1) : "—"} />
        <Stat label="dropped" value={telemetry ? String(telemetry.framesDropped) : "—"} />
        <Stat label="gaps" value={telemetry ? String(telemetry.gaps) : "—"} />
        <Stat label="lag ms" value={telemetry ? telemetry.lagMs.toFixed(1) : "—"} />
        <Stat label="feature p95" value={telemetry ? `${telemetry.featureMsP95.toFixed(2)} ms` : "—"} />
        <Stat label="backend" value={telemetry?.backend ?? ready?.backend ?? "—"} />
        <Stat label="simd" value={ready ? (ready.simd ? "yes" : "no") : "—"} />
        <Stat label="solver p95" value={telemetry ? `${telemetry.solverMsP95.toFixed(2)} ms` : "—"} />
        <Stat label="maxIter" value={telemetry ? percent(telemetry.maxIterRate) : "—"} />
        <Stat label="budget" value={telemetry ? percent(telemetry.budgetRate) : "—"} />
        <Stat label="silent" value={telemetry ? percent(telemetry.silentRate) : "—"} />
      </section>

      <section className="rounded-lg border border-zinc-800 bg-zinc-950/60 p-3">
        <h2 className="mb-2 font-medium text-zinc-200">Solver</h2>
        <div className="flex flex-wrap items-end gap-3">
          <label className="flex flex-col gap-1 text-xs text-zinc-400">
            Backend
            <select
              value={backendChoice}
              disabled={!ready}
              onChange={(ev) => chooseBackend(ev.target.value as SolverConfig["backend"])}
              className="rounded-md border border-zinc-700 bg-zinc-900 px-3 py-2 text-sm text-zinc-200 disabled:opacity-60"
            >
              {SOLVER_CHOICES.map((choice) => (
                <option key={choice} value={choice}>
                  {choice}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            onClick={() => void loadDictionary()}
            disabled={!ready || dictBusy}
            className="rounded-md border border-zinc-700 px-5 py-2.5 text-sm text-zinc-300 hover:border-zinc-500 hover:text-white disabled:cursor-not-allowed disabled:opacity-60"
          >
            {dictBusy ? "Loading…" : "Load synthetic dictionary"}
          </button>
          <button
            type="button"
            onClick={() => void runBenchmark()}
            disabled={!ready || benching}
            className="rounded-md border border-zinc-700 px-5 py-2.5 text-sm text-zinc-300 hover:border-zinc-500 hover:text-white disabled:cursor-not-allowed disabled:opacity-60"
          >
            {benching ? "Benchmarking…" : "Solver benchmark"}
          </button>
          {benchMarkdown ? (
            <button
              type="button"
              onClick={() => void copyBenchmark()}
              className="rounded-md border border-zinc-700 px-5 py-2.5 text-sm text-zinc-300 hover:border-zinc-500 hover:text-white"
            >
              Copy
            </button>
          ) : null}
        </div>
        <p className="mt-2 text-xs text-zinc-400">
          {ready ? `ready ${ready.backend}${ready.simd ? " · simd" : ""}` : "Starting the worker…"}
          {dictionaryLabel ? ` · dictionary ${dictionaryLabel}` : ""}
          {copyNote ? ` · ${copyNote}` : ""}
        </p>
        {benchMarkdown ? (
          <pre className="mt-3 overflow-x-auto text-xs text-zinc-300">{benchMarkdown}</pre>
        ) : (
          <p className="mt-3 text-xs text-zinc-500">
            Benchmark runs {BENCH_FRAMES} frames at K = {BENCH_K.join(" and ")}, F = {FEATURE_F}.
          </p>
        )}
      </section>

      <section className="rounded-lg border border-zinc-800 bg-zinc-950/60 p-3">
        <h2 className="mb-2 font-medium text-zinc-200">Calibration</h2>
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={toggleProbe}
            disabled={!ready}
            className="rounded-md border border-zinc-700 px-5 py-2.5 text-sm text-zinc-300 hover:border-zinc-500 hover:text-white disabled:cursor-not-allowed disabled:opacity-60"
          >
            {probeOn ? "Pitch probe on" : "Pitch probe off"}
          </button>
          <button
            type="button"
            onClick={readSyntheticA2}
            className="rounded-md border border-zinc-700 px-5 py-2.5 text-sm text-zinc-300 hover:border-zinc-500 hover:text-white"
          >
            Synthetic A2
          </button>
          <button
            type="button"
            onClick={() => void captureOpenA()}
            disabled={!ready || calBusy}
            className="rounded-md border border-zinc-700 px-5 py-2.5 text-sm text-zinc-300 hover:border-zinc-500 hover:text-white disabled:cursor-not-allowed disabled:opacity-60"
          >
            {calBusy ? "Listening…" : "Capture 5:0 normal"}
          </button>
          <button
            type="button"
            onClick={() => void loadToyDictionary()}
            disabled={!ready || dictBusy}
            className="rounded-md border border-zinc-700 px-5 py-2.5 text-sm text-zinc-300 hover:border-zinc-500 hover:text-white disabled:cursor-not-allowed disabled:opacity-60"
          >
            Load toy dictionary
          </button>
        </div>
        <p className="mt-2 text-xs text-zinc-400">
          {pitch
            ? `live ${pitch.hz === null ? "—" : pitch.hz.toFixed(1)} Hz · conf ${pitch.confidence.toFixed(2)} · rms ${pitch.rms.toFixed(4)}`
            : "Pitch probe is idle."}
        </p>
        {synthHz ? <p className="mt-1 text-xs text-zinc-300">Synthetic A2: {synthHz}</p> : null}
        {captureNote ? <p className="mt-1 text-xs text-zinc-300">5:0 normal: {captureNote}</p> : null}
      </section>

      <section className="rounded-lg border border-zinc-800 bg-zinc-950/60 p-3">
        <h2 className="mb-2 font-medium text-zinc-200">Top peaks</h2>
        {peaks.length === 0 ? (
          <p className="text-xs text-zinc-500">Waiting for a spectrum.</p>
        ) : (
          <ul className="space-y-1 text-xs text-zinc-300">
            {peaks.map((peak, index) => (
              <li key={`${index}-${peak.hz.toFixed(2)}`}>
                {peak.hz.toFixed(1)} Hz · {peak.mag.toFixed(4)}
              </li>
            ))}
          </ul>
        )}
      </section>

      {offline ? (
        <section className="rounded-lg border border-zinc-800 bg-zinc-950/60 p-3 text-xs text-zinc-300">
          <h2 className="mb-1 font-medium text-zinc-200">WAV</h2>
          <p>
            {offline.frames} frames in {offline.durationMs.toFixed(0)} ms
            {audioMs > 0 && offline.durationMs > 0
              ? ` · ${(audioMs / offline.durationMs).toFixed(1)}× realtime`
              : ""}
          </p>
        </section>
      ) : null}

      <AudioDiagnostics snapshot={snapshot} />
    </div>
  );
}

function percent(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className="text-zinc-500">{label}</div>
      <div className="text-sm text-zinc-100">{value}</div>
    </div>
  );
}
