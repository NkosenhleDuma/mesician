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
import { SCORE_CAPTION } from "@/lib/detection/display-score";
import { readDetectorRouting, resolveNnlsProfileId } from "@/lib/detection/detector-routing";
import { NnlsEvidenceLedger } from "@/lib/detection/nnls-evidence-ledger";
import type { SoundingNote } from "@/lib/detection/sounding";
import { createProfileRepository } from "@/lib/audio-detection/profiles/repository";

import { NoteGameEngine } from "./game-engine";
import { MonoPitchFallbackDetector } from "./mono-pitch-fallback";
import { NoteOnTracker } from "./note-on-tracker";
import type { NoteGameSessionConfig, NoteGameSessionResult, NoteGameState } from "./types";

const POLL_MS = 50;
const DIAGNOSTICS_MS = 500;

export type NoteDetectorStatus = "idle" | "loading" | "basic-pitch" | "yin" | "yin-fallback" | "nnls" | "error";

type ActiveSource = "none" | "yin" | "basic-pitch" | "nnls";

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
  const [detectorNotice, setDetectorNotice] = useState<string | null>(null);
  const [scoreCaption, setScoreCaption] = useState<string>(SCORE_CAPTION["basic-pitch"]);
  const [diagnostics, setDiagnostics] = useState<AudioDiagnosticsSnapshot>(EMPTY_DIAGNOSTICS);

  const detectorStatusRef = useRef<NoteDetectorStatus>("idle");
  const engineRef = useRef<NoteGameEngine | null>(null);
  const inputRef = useRef<OpenedAudioInput | null>(null);
  const captureRef = useRef<AudioCaptureWorklet | null>(null);
  const detectorRef = useRef<BasicPitchDetector | null>(null);
  const nnlsRef = useRef<NnlsEvidenceLedger | null>(null);
  const fallbackRef = useRef<MonoPitchFallbackDetector | null>(null);
  const readNotesRef = useRef<() => SoundingNote[]>(() => []);
  const pollRef = useRef<number | null>(null);
  const noteOnTrackerRef = useRef(new NoteOnTracker());
  const armedChallengeIdRef = useRef<string | null>(null);
  const lastActiveMidisRef = useRef<number[]>([]);
  /** YIN pitch held when the answer window opened. Ignored until that hold ends. */
  const yinSuppressRef = useRef<number | null>(null);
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
    nnlsRef.current?.dispose();
    nnlsRef.current = null;
    detectorRef.current?.dispose();
    detectorRef.current = null;
    readNotesRef.current = () => [];
    noteOnTrackerRef.current.reset();
    armedChallengeIdRef.current = null;
    lastActiveMidisRef.current = [];
    yinSuppressRef.current = null;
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

    const armAnswerWindow = (engine: NoteGameEngine, midis: number[]) => {
      const snap = engine.getState();
      const id = snap.challengeState === "waiting" ? snap.currentChallenge?.id ?? null : null;
      if (!id || id === armedChallengeIdRef.current) return;
      armedChallengeIdRef.current = id;
      noteOnTrackerRef.current.suppressUntilRelease(midis);
      yinSuppressRef.current = activeSourceRef.current === "yin" ? (fallbackRef.current?.heldMidi ?? null) : null;
    };

    const publishActive = (
      engine: NoteGameEngine,
      active: Array<{
        pitchMidi: number;
        mergedStartMs: number;
        confidenceEma: number;
        position?: { string: number; fret: number };
      }>,
    ) => {
      readNotesRef.current = () =>
        active.map((note) => {
          const sounding: SoundingNote = {
            id: `${note.pitchMidi}:${note.mergedStartMs}`,
            pitchMidi: note.pitchMidi,
            score: note.confidenceEma,
          };
          if (note.position) sounding.position = note.position;
          return sounding;
        });
      const midis = active.map((note) => Math.round(note.pitchMidi));
      lastActiveMidisRef.current = midis;
      armAnswerWindow(engine, midis);
      const nowMs = Date.now();
      const events = noteOnTrackerRef.current.poll(active, nowMs);
      for (const ev of events) {
        if (suppressMidiRef.current != null && ev.pitchMidi === suppressMidiRef.current) {
          suppressMidiRef.current = null;
          continue;
        }
        engine.handleDetectedNote(ev);
      }
    };

    pollRef.current = window.setInterval(() => {
      const engine = engineRef.current;
      const source = activeSourceRef.current;
      if (source === "yin") {
        const held = fallbackRef.current?.heldMidi ?? null;
        const score = fallbackRef.current?.heldScore ?? 0;
        if (held == null) yinSuppressRef.current = null;
        lastActiveMidisRef.current = held == null ? [] : [held];
        if (engine) armAnswerWindow(engine, lastActiveMidisRef.current);
        readNotesRef.current = () =>
          held == null ? [] : [{ id: `yin-${held}`, pitchMidi: held, score }];
        return;
      }
      if (!engine) return;
      if (source === "basic-pitch") {
        const detector = detectorRef.current;
        if (!detector?.started) return;
        publishActive(engine, detector.snapshotActiveNotes());
        return;
      }
      if (source === "nnls") {
        const ledger = nnlsRef.current;
        if (!ledger) return;
        publishActive(engine, ledger.snapshotActiveNotes());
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
          setScoreCaption(SCORE_CAPTION["basic-pitch"]);
          setDetectorReady(true);
        })
        .catch((err: unknown) => {
          if (bpGenRef.current !== gen) return;
          console.error("[NoteGame] Basic Pitch init failed:", err);
          if (fallbackRef.current && activeSourceRef.current === "yin") {
            setDetectorStatus("yin-fallback");
            setScoreCaption(SCORE_CAPTION.yin);
            return;
          }
          setDetectorStatus("error");
        });
    },
    [setDetectorStatus],
  );

  const initDetector = useCallback(async () => {
    const routingNow = readDetectorRouting();
    if (inputRef.current && captureRef.current && activeSourceRef.current === "nnls" && nnlsRef.current) {
      return true;
    }
    if (
      inputRef.current &&
      captureRef.current &&
      activeSourceRef.current === "yin" &&
      routingNow.noteSelection === "yin" &&
      fallbackRef.current
    ) {
      return true;
    }
    if (
      inputRef.current &&
      captureRef.current &&
      detectorRef.current &&
      activeSourceRef.current === "basic-pitch" &&
      (detectorRef.current.started || pausedRef.current)
    ) {
      return true;
    }

    if (
      inputRef.current &&
      captureRef.current &&
      routingNow.noteSelection === "nnls" &&
      nnlsRef.current
    ) {
      return true;
    }
    if (
      inputRef.current &&
      captureRef.current &&
      detectorRef.current &&
      routingNow.noteSelection === "basic-pitch" &&
      activeSourceRef.current !== "nnls"
    ) {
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
        const engine = engineRef.current;
        if (!engine) return;
        const snap = engine.getState();
        const id = snap.challengeState === "waiting" ? snap.currentChallenge?.id ?? null : null;
        if (id && id !== armedChallengeIdRef.current) {
          armedChallengeIdRef.current = id;
          yinSuppressRef.current = fallbackRef.current?.heldMidi ?? null;
          noteOnTrackerRef.current.suppressUntilRelease(
            yinSuppressRef.current == null ? [] : [yinSuppressRef.current],
          );
        }
        const heldNow = fallbackRef.current?.heldMidi ?? null;
        if (heldNow == null) yinSuppressRef.current = null;
        if (yinSuppressRef.current != null && ev.pitchMidi === yinSuppressRef.current) return;
        engine.handleDetectedNote(ev);
      });
      fallbackRef.current = fallback;
      activeSourceRef.current = "yin";
      fallback.start();

      noteOnTrackerRef.current.reset();
      armedChallengeIdRef.current = null;
      suppressMidiRef.current = null;
      setDetectorReady(true);
      startPolling();

      const routing = readDetectorRouting();
      if (routing.noteSelection === "yin") {
        setDetectorNotice(null);
        setScoreCaption(SCORE_CAPTION.yin);
        setDetectorStatus("yin");
        return true;
      }
      if (routing.noteSelection === "nnls") {
        setDetectorStatus("loading");
        setScoreCaption(SCORE_CAPTION.yin);
        const ledger = new NnlsEvidenceLedger({
          ctx: input.ctx,
          stream: input.stream,
          repo: createProfileRepository(),
        });
        nnlsRef.current = ledger;
        void ledger.start(resolveNnlsProfileId(routing)).then((ready) => {
          if (audioGenRef.current !== gen) {
            ledger.dispose();
            return;
          }
          if (!ready.ok) {
            ledger.dispose();
            if (nnlsRef.current === ledger) nnlsRef.current = null;
            setDetectorNotice(`${ready.reason} Using Basic Pitch instead.`);
            setScoreCaption(SCORE_CAPTION["basic-pitch"]);
            beginBasicPitch(detector);
            return;
          }
          if (pausedRef.current) ledger.stop();
          activeSourceRef.current = "nnls";
          fallbackRef.current?.stop();
          setDetectorNotice(null);
          setDetectorStatus("nnls");
          setScoreCaption(SCORE_CAPTION.nnls);
        }).catch((err: unknown) => {
          if (audioGenRef.current !== gen) return;
          ledger.dispose();
          if (nnlsRef.current === ledger) nnlsRef.current = null;
          const message = err instanceof Error ? err.message : "NNLS did not start.";
          setDetectorNotice(`${message} Using Basic Pitch instead.`);
          setScoreCaption(SCORE_CAPTION["basic-pitch"]);
          beginBasicPitch(detector);
        });
        return true;
      }

      setDetectorNotice(null);
      setScoreCaption(SCORE_CAPTION["basic-pitch"]);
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
    nnlsRef.current?.stop();
  }, []);

  const resumeDetector = useCallback(async () => {
    pausedRef.current = false;
    if (!inputRef.current) {
      await initDetector();
    } else if (activeSourceRef.current === "basic-pitch") {
      if (detectorRef.current && !detectorRef.current.started) detectorRef.current.start();
      startPolling();
    } else if (activeSourceRef.current === "nnls") {
      nnlsRef.current?.startLive();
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
    detectorNotice,
    scoreCaption,
    readNotesRef,
    diagnostics,
    lastResult: lastResultRef.current,
    startSession,
    stopSession,
    pauseDetector,
    resumeDetector,
    initDetector,
  };
}
