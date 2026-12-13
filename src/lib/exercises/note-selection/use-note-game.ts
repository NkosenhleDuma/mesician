"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { AudioDiagnosticsSnapshot } from "@/components/audio/AudioDiagnostics";
import {
  AudioCaptureWorklet,
  DEFAULT_PREAMP_GAIN,
} from "@/lib/audio/audio-capture-worklet";
import {
  describeAudioInputError,
  openAudioInput,
  type OpenedAudioInput,
} from "@/lib/audio/open-audio-input";
import {
  BasicPitchDetector,
  disposeSharedBasicPitchClient,
  getSharedBasicPitchClient,
} from "@/lib/detection/basic-pitch-detector";

import { NoteGameEngine } from "./game-engine";
import { MonoPitchFallbackDetector } from "./mono-pitch-fallback";
import { NoteOnTracker } from "./note-on-tracker";
import type { NoteGameSessionConfig, NoteGameSessionResult, NoteGameState } from "./types";

const POLL_MS = 50;
const DIAGNOSTICS_MS = 500;

export type NoteDetectorStatus = "idle" | "loading" | "basic-pitch" | "yin-fallback" | "error";

type ActiveSource = "none" | "yin" | "basic-pitch";

const EMPTY_DIAGNOSTICS: AudioDiagnosticsSnapshot = {
  secureContext: false,
  inputWarnings: [],
  userAgent: "",
};

function pcmRms(buf: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
  return Math.sqrt(sum / buf.length);
}

export function useNoteGame() {
  const [state, setState] = useState<NoteGameState>(() => ({
    gameState: "idle",
    challengeState: "waiting",
    config: null,
    currentChallenge: null,
    score: 0,
    streak: 0,
    bestStreak: 0,
    wrongNotes: 0,
    sessionStartedAt: null,
    sessionRemainingMs: 0,
    challengeRemainingMs: 0,
    challengeResults: [],
    revealedPositions: [],
    lastDetectedPitchClass: null,
    detectorPaused: false,
    feedback: null,
  }));

  const [micError, setMicError] = useState<string | null>(null);
  const [detectorReady, setDetectorReady] = useState(false);
  const [detectorStatus, setDetectorStatusState] = useState<NoteDetectorStatus>("idle");
  const [diagnostics, setDiagnostics] = useState<AudioDiagnosticsSnapshot>(EMPTY_DIAGNOSTICS);

  const detectorStatusRef = useRef<NoteDetectorStatus>("idle");
  const engineRef = useRef<NoteGameEngine | null>(null);
  const inputRef = useRef<OpenedAudioInput | null>(null);
  const captureRef = useRef<AudioCaptureWorklet | null>(null);
  const detectorRef = useRef<BasicPitchDetector | null>(null);
  const fallbackRef = useRef<MonoPitchFallbackDetector | null>(null);
  const pollRef = useRef<number | null>(null);
  const noteOnTrackerRef = useRef(new NoteOnTracker());
  const lastResultRef = useRef<NoteGameSessionResult | null>(null);
  const activeSourceRef = useRef<ActiveSource>("none");
  const suppressMidiRef = useRef<number | null>(null);
  const audioGenRef = useRef(0);
  const bpGenRef = useRef(0);
  const pausedRef = useRef(false);
  const lastErrorRef = useRef<string | null>(null);
  const rmsRef = useRef<number | undefined>(undefined);
  const extraPcmRepliesRef = useRef(0);
  const diagInFlightRef = useRef(false);

  const setDetectorStatus = useCallback((next: NoteDetectorStatus) => {
    detectorStatusRef.current = next;
    setDetectorStatusState(next);
  }, []);

  const cleanupAudio = useCallback(() => {
    audioGenRef.current += 1;
    bpGenRef.current += 1;
    if (pollRef.current != null) {
      window.clearInterval(pollRef.current);
      pollRef.current = null;
    }
    activeSourceRef.current = "none";
    extraPcmRepliesRef.current += fallbackRef.current?.pcmReplies ?? 0;
    fallbackRef.current?.stop();
    fallbackRef.current = null;
    detectorRef.current?.dispose();
    detectorRef.current = null;
    captureRef.current?.disconnect();
    captureRef.current = null;
    const input = inputRef.current;
    inputRef.current = null;
    if (input) void input.close();
    suppressMidiRef.current = null;
    setDetectorReady(false);
  }, []);

  const startPolling = useCallback(() => {
    if (pollRef.current != null) return;

    pollRef.current = window.setInterval(() => {
      const engine = engineRef.current;
      const detector = detectorRef.current;
      if (!engine || !detector?.started || activeSourceRef.current !== "basic-pitch") return;

      const nowMs = Date.now();
      const active = detector.snapshotActiveNotes();
      const events = noteOnTrackerRef.current.poll(active, nowMs);
      for (const ev of events) {
        if (suppressMidiRef.current != null && ev.pitchMidi === suppressMidiRef.current) {
          suppressMidiRef.current = null;
          continue;
        }
        engine.handleDetectedNote(ev);
      }
    }, POLL_MS);
  }, []);

  const beginBasicPitch = useCallback(
    (detector: BasicPitchDetector) => {
      const gen = ++bpGenRef.current;
      lastErrorRef.current = null;
      setDetectorStatus("loading");
      void detector
        .init()
        .then(() => {
          if (bpGenRef.current !== gen || detectorRef.current !== detector) return;
          const held = fallbackRef.current?.heldMidi ?? null;
          activeSourceRef.current = "basic-pitch";
          suppressMidiRef.current = held;
          fallbackRef.current?.stop();
          if (!pausedRef.current) detector.start();
          setDetectorStatus("basic-pitch");
          setDetectorReady(true);
        })
        .catch((err: unknown) => {
          if (bpGenRef.current !== gen) return;
          console.error("[NoteGame] Basic Pitch init failed:", err);
          if (fallbackRef.current && activeSourceRef.current === "yin") {
            setDetectorStatus("yin-fallback");
            return;
          }
          setDetectorStatus("error");
        });
    },
    [setDetectorStatus],
  );

  const initDetector = useCallback(async () => {
    if (
      inputRef.current &&
      captureRef.current &&
      detectorRef.current &&
      activeSourceRef.current === "basic-pitch" &&
      (detectorRef.current.started || pausedRef.current)
    ) {
      return true;
    }

    if (inputRef.current && captureRef.current && detectorRef.current) {
      beginBasicPitch(detectorRef.current);
      return true;
    }

    if (inputRef.current) cleanupAudio();

    const gen = audioGenRef.current;
    pausedRef.current = false;
    lastErrorRef.current = null;
    setMicError(null);
    setDetectorStatus("loading");

    // First awaited call on the click path. openAudioInput creates the AudioContext
    // synchronously, before this await yields, so the gesture still applies.
    const opening = openAudioInput();
    try {
      const input = await opening;
      if (audioGenRef.current !== gen) {
        await input.close();
        return false;
      }
      inputRef.current = input;

      const capture = new AudioCaptureWorklet(input.ctx);
      captureRef.current = capture;
      try {
        await capture.connect(input.stream, { gain: DEFAULT_PREAMP_GAIN });
      } catch (err) {
        if (audioGenRef.current !== gen) return false;
        throw err;
      }
      if (audioGenRef.current !== gen) {
        capture.disconnect();
        return false;
      }

      const detector = new BasicPitchDetector(input.ctx, {
        client: getSharedBasicPitchClient(),
        ownsClient: false,
      });
      detector.attachCapture(capture);
      detectorRef.current = detector;

      const fallback = new MonoPitchFallbackDetector(capture, (ev) => {
        if (activeSourceRef.current !== "yin") return;
        engineRef.current?.handleDetectedNote(ev);
      });
      fallbackRef.current = fallback;
      activeSourceRef.current = "yin";
      fallback.start();

      noteOnTrackerRef.current.reset();
      suppressMidiRef.current = null;
      setDetectorReady(true);
      startPolling();
      beginBasicPitch(detector);
      return true;
    } catch (err) {
      if (audioGenRef.current !== gen) return false;
      console.error("[NoteGame] Mic init failed:", err);
      const message = describeAudioInputError(err);
      lastErrorRef.current = message;
      setMicError(message);
      setDetectorStatus("error");
      cleanupAudio();
      return false;
    }
  }, [beginBasicPitch, cleanupAudio, setDetectorStatus, startPolling]);

  const startSession = useCallback(
    async (config: NoteGameSessionConfig) => {
      const ok = await initDetector();
      if (!ok) return null;

      engineRef.current?.start(config);
      return engineRef.current;
    },
    [initDetector],
  );

  const stopSession = useCallback((): NoteGameSessionResult | null => {
    cleanupAudio();
    setDetectorStatus("idle");
    const result = engineRef.current?.stop() ?? null;
    lastResultRef.current = result;
    return result;
  }, [cleanupAudio, setDetectorStatus]);

  const pauseDetector = useCallback(() => {
    pausedRef.current = true;
    engineRef.current?.pauseDetector();
    fallbackRef.current?.stop();
    if (detectorRef.current?.started) detectorRef.current.stop();
  }, []);

  const resumeDetector = useCallback(async () => {
    pausedRef.current = false;
    if (!inputRef.current) {
      await initDetector();
    } else if (activeSourceRef.current === "basic-pitch") {
      if (detectorRef.current && !detectorRef.current.started) detectorRef.current.start();
      startPolling();
    } else if (fallbackRef.current) {
      fallbackRef.current.start();
    } else {
      await initDetector();
    }
    engineRef.current?.resumeDetector();
  }, [initDetector, startPolling]);

  useEffect(() => {
    const engine = new NoteGameEngine();
    engineRef.current = engine;
    const unsub = engine.subscribe(setState);
    let cancelled = false;

    const publish = () => {
      if (cancelled) return;
      const input = inputRef.current;
      const fallback = fallbackRef.current;
      if (fallback?.running) rmsRef.current = fallback.lastRms;

      let bpStatus: string | undefined;
      let bpStage: string | null = null;
      let bpBackend: string | null = null;
      let bpError: string | null = null;
      try {
        const client = getSharedBasicPitchClient();
        bpStatus = client.status;
        bpStage = client.lastStage;
        bpBackend = client.backend;
        bpError = client.lastError;
      } catch {
        /* shared client is browser-only */
      }

      setDiagnostics({
        secureContext: window.isSecureContext,
        ctxState: input?.ctx.state,
        ctxSampleRate: input?.ctx.sampleRate,
        baseLatency: input?.ctx.baseLatency,
        trackLabel: input?.track.label,
        trackSettings: input?.settings,
        inputWarnings: input?.warnings ?? [],
        workletMessages: (fallback?.pcmReplies ?? 0) + extraPcmRepliesRef.current,
        lastRms: rmsRef.current,
        bpStatus,
        bpStage,
        bpBackend,
        detectorStatus: detectorStatusRef.current,
        lastError: lastErrorRef.current ?? bpError,
        userAgent: navigator.userAgent,
      });
    };

    const sample = () => {
      const capture = captureRef.current;
      const fallback = fallbackRef.current;
      if (!capture || fallback?.running || diagInFlightRef.current) {
        publish();
        return;
      }
      diagInFlightRef.current = true;
      void capture
        .requestPcmTail(2048, 400)
        .then((tail) => {
          if (cancelled) return;
          rmsRef.current = pcmRms(tail.pcm);
          extraPcmRepliesRef.current += 1;
        })
        .catch(() => {
          /* capture may be between sessions */
        })
        .finally(() => {
          diagInFlightRef.current = false;
          publish();
        });
    };

    const client = getSharedBasicPitchClient();
    void client.ensureWorker().catch((err: unknown) => {
      if (cancelled) return;
      console.error("[NoteGame] Basic Pitch prewarm failed:", err);
    });

    publish();
    const interval = window.setInterval(sample, DIAGNOSTICS_MS);

    return () => {
      cancelled = true;
      window.clearInterval(interval);
      unsub();
      engine.dispose();
      cleanupAudio();
      disposeSharedBasicPitchClient();
    };
  }, [cleanupAudio]);

  return {
    state,
    micError,
    detectorReady,
    detectorStatus,
    diagnostics,
    lastResult: lastResultRef.current,
    startSession,
    stopSession,
    pauseDetector,
    resumeDetector,
    initDetector,
  };
}
