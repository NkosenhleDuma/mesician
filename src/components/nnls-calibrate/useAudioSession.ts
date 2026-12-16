"use client";

import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react";
import { AudioInputError, openAudioInput } from "@/lib/audio/open-audio-input";
import {
  getRememberedInput,
  listAudioInputs,
  rememberInput,
  subscribeDeviceChanges,
  type AudioInputInfo,
} from "@/lib/audio-detection/capture/input-devices";
import {
  PcmStreamCapture,
  type ChannelSelect,
  type MeterReading,
} from "@/lib/audio-detection/capture/pcm-stream-capture";
import { DEFAULT_DETECTOR_CONFIG, type DetectorConfig } from "@/lib/audio-detection/shared/config";
import { NnlsWorkerClient } from "@/lib/audio-detection/worker/nnls-worker-client";

export type AudioSessionState = "idle" | "opening" | "running" | "error" | "device-lost";

export type AudioSessionError = { code: string; message: string };

function sessionError(err: unknown): AudioSessionError {
  if (err instanceof AudioInputError) return { code: err.code, message: err.message };
  if (err instanceof Error) return { code: "unknown", message: err.message };
  return { code: "unknown", message: String(err) };
}

export function useAudioSession(): {
  state: AudioSessionState;
  error?: AudioSessionError;
  meter: MeterReading | null;
  client: NnlsWorkerClient | null;
  inputs: AudioInputInfo[];
  settings?: MediaTrackSettings;
  warnings: string[];
  channel: ChannelSelect;
  inputGain: number;
  deviceId: string;
  audioContext: AudioContext | null;
  stream: MediaStream | null;
  /** Set before `start` resolves, so callers can build a detector without waiting for a render. */
  liveRef: MutableRefObject<{ stream: MediaStream; ctx: AudioContext } | null>;
  start(opts: {
    deviceId?: string;
    channel: ChannelSelect;
    inputGain: number;
    /** Default true. The playground passes false and lets `NnlsDetector` own the worker capture. */
    attachToWorker?: boolean;
    config?: DetectorConfig;
  }): Promise<boolean>;
  setChannel(channel: ChannelSelect): void;
  setInputGain(gain: number): void;
  stop(): void;
} {
  const [state, setState] = useState<AudioSessionState>("idle");
  const [error, setError] = useState<AudioSessionError | undefined>();
  const [meter, setMeter] = useState<MeterReading | null>(null);
  const [client, setClient] = useState<NnlsWorkerClient | null>(null);
  const [inputs, setInputs] = useState<AudioInputInfo[]>([]);
  const [settings, setSettings] = useState<MediaTrackSettings | undefined>();
  const [warnings, setWarnings] = useState<string[]>([]);
  const [channel, setChannelState] = useState<ChannelSelect>(0);
  const [inputGain, setGainState] = useState(1);
  const [deviceId, setDeviceId] = useState("");
  const [audioContext, setAudioContext] = useState<AudioContext | null>(null);
  const [stream, setStream] = useState<MediaStream | null>(null);
  const liveRef = useRef<{ stream: MediaStream; ctx: AudioContext } | null>(null);

  const clientRef = useRef<NnlsWorkerClient | null>(null);
  const clientWaiters = useRef<Array<(client: NnlsWorkerClient) => void>>([]);
  const captureRef = useRef<PcmStreamCapture | null>(null);
  const openedRef = useRef<Awaited<ReturnType<typeof openAudioInput>> | null>(null);
  const aliveRef = useRef(true);
  const startLock = useRef(false);
  const runningRef = useRef(false);
  const channelRef = useRef<ChannelSelect>(0);
  const deviceIdRef = useRef("");
  const labelRef = useRef("");

  const release = useCallback(async () => {
    runningRef.current = false;
    liveRef.current = null;
    captureRef.current?.disconnect();
    captureRef.current = null;
    try {
      clientRef.current?.detachCapture();
    } catch {
      /* The worker may already be gone. */
    }
    const opened = openedRef.current;
    openedRef.current = null;
    if (opened) await opened.close();
    if (aliveRef.current) {
      setAudioContext(null);
      setStream(null);
    }
  }, []);

  useEffect(() => {
    aliveRef.current = true;
    const remembered = getRememberedInput();
    if (remembered) {
      channelRef.current = remembered.channel;
      deviceIdRef.current = remembered.deviceId;
      labelRef.current = remembered.label;
      setChannelState(remembered.channel);
      setDeviceId(remembered.deviceId);
    }
    const worker = new NnlsWorkerClient();
    clientRef.current = worker;
    setClient(worker);
    const waiters = clientWaiters.current.splice(0);
    for (const waiter of waiters) waiter(worker);
    void worker.init({ config: DEFAULT_DETECTOR_CONFIG }).catch(() => {
      /* start() and dictionary build call init() again and surface that error. */
    });
    const refresh = () => {
      void listAudioInputs().then((list) => {
        if (aliveRef.current) setInputs(list);
      });
    };
    refresh();
    const unsubscribe = subscribeDeviceChanges(refresh);
    return () => {
      aliveRef.current = false;
      unsubscribe();
      void release();
      worker.dispose();
      clientRef.current = null;
    };
  }, [release]);

  const currentClient = useCallback((): Promise<NnlsWorkerClient> => {
    const existing = clientRef.current;
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => {
        reject(new Error("NNLS worker is not ready"));
      }, 5000);
      clientWaiters.current.push((client) => {
        window.clearTimeout(timer);
        resolve(client);
      });
    });
  }, []);

  const stop = useCallback(() => {
    void release();
    setState("idle");
    setMeter(null);
    setWarnings([]);
    setSettings(undefined);
  }, [release]);

  const start = useCallback(
    async (opts: {
      deviceId?: string;
      channel: ChannelSelect;
      inputGain: number;
      attachToWorker?: boolean;
      config?: DetectorConfig;
    }) => {
      if (startLock.current) return false;
      startLock.current = true;
      setState("opening");
      setError(undefined);
      const device = opts.deviceId && opts.deviceId.length > 0 ? opts.deviceId : undefined;
      const opening = openAudioInput({ deviceId: device, channelCount: 2 });
      try {
        const opened = await opening;
        if (!aliveRef.current) {
          await opened.close();
          return false;
        }
        await release();
        if (!aliveRef.current) {
          await opened.close();
          return false;
        }
        await PcmStreamCapture.ensureModule(opened.ctx);
        let worker = clientRef.current ?? (await currentClient());
        if (!aliveRef.current) {
          await opened.close();
          return false;
        }
        await worker.init({ config: opts.config ?? DEFAULT_DETECTOR_CONFIG });
        if (clientRef.current && clientRef.current !== worker) {
          worker = clientRef.current;
          await worker.init({ config: opts.config ?? DEFAULT_DETECTOR_CONFIG });
        }
        if (!aliveRef.current) {
          await opened.close();
          return false;
        }
        const capture = new PcmStreamCapture(opened.ctx);
        capture.onMeter = (reading) => {
          if (aliveRef.current) setMeter(reading);
        };
        capture.onDeviceLost = () => {
          if (!aliveRef.current) return;
          runningRef.current = false;
          setState("device-lost");
          setError({ code: "device-lost", message: "Input device disconnected." });
        };
        const attachToWorker = opts.attachToWorker !== false;
        const ports = attachToWorker ? new MessageChannel() : null;
        captureRef.current = capture;
        openedRef.current = opened;
        liveRef.current = { stream: opened.stream, ctx: opened.ctx };
        await capture.connect(opened.stream, {
          channel: opts.channel,
          workerPort: ports?.port1,
        });
        if (ports) {
          worker.attachCapture(ports.port2, capture.sourceSampleRate, opts.inputGain);
          worker.startLive();
        }
        const savedId = opened.settings.deviceId || device || "";
        labelRef.current = opened.track.label;
        deviceIdRef.current = savedId;
        channelRef.current = opts.channel;
        rememberInput({ deviceId: savedId, label: opened.track.label, channel: opts.channel });
        const list = await listAudioInputs();
        if (!aliveRef.current) return false;
        runningRef.current = true;
        setInputs(list);
        setSettings(opened.settings);
        setWarnings(opened.warnings);
        setChannelState(opts.channel);
        setGainState(opts.inputGain);
        setDeviceId(savedId);
        setAudioContext(opened.ctx);
        setStream(opened.stream);
        setState("running");
        return true;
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
        liveRef.current = null;
        runningRef.current = false;
        if (aliveRef.current) {
          setState("error");
          setError(sessionError(err));
          setAudioContext(null);
          setStream(null);
        }
        return false;
      } finally {
        startLock.current = false;
      }
    },
    [currentClient, release],
  );

  const setChannel = useCallback((next: ChannelSelect) => {
    channelRef.current = next;
    setChannelState(next);
    captureRef.current?.setChannel(next);
    if (!runningRef.current) return;
    rememberInput({ deviceId: deviceIdRef.current, label: labelRef.current, channel: next });
  }, []);

  const setInputGain = useCallback((gain: number) => {
    setGainState(gain);
    if (!runningRef.current) return;
    try {
      clientRef.current?.setInputGain(gain);
    } catch {
      /* The worker is not ready yet. The next start() applies the gain. */
    }
  }, []);

  return {
    state,
    error,
    meter,
    client,
    inputs,
    settings,
    warnings,
    channel,
    inputGain,
    deviceId,
    audioContext,
    stream,
    liveRef,
    start,
    setChannel,
    setInputGain,
    stop,
  };
}
