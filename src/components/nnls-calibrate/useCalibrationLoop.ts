"use client";

import { useEffect, useRef } from "react";
import { cellCoverage } from "@/lib/audio-detection/profiles/status";
import { StorageError } from "@/lib/audio-detection/profiles/db";
import type { ProfileRepository } from "@/lib/audio-detection/profiles/repository";
import type { AudioRecord, PluckRecord, PluckVerdict, ProfileRecord } from "@/lib/audio-detection/profiles/schema";
import type { CalibrationConfig, FeatureConfig } from "@/lib/audio-detection/shared/config";
import { featureBinRange } from "@/lib/audio-detection/shared/fingerprint";
import { midiAt, parsePositionKey } from "@/lib/audio-detection/shared/tuning";
import type { StringNumber } from "@/lib/audio-detection/shared/types";
import type { CalibrationPluckResult, NnlsWorkerClient } from "@/lib/audio-detection/worker/nnls-worker-client";
import { expectedPluckHz } from "@/lib/audio-detection/calibration/quality";
import { FEEDBACK_MS, type Slot, type WizardEvent, type WizardState } from "@/lib/audio-detection/calibration/wizard-state";
import { useScreenWakeLock } from "@/lib/hooks/use-screen-wake-lock";
import { CHIME_MS, chime } from "./chime";

type LoopArgs = {
  state: WizardState;
  dispatch: (event: WizardEvent) => void;
  client: NnlsWorkerClient | null;
  repo: ProfileRepository;
  profile: ProfileRecord | null;
  cfg: CalibrationConfig;
  feature: FeatureConfig;
  audioCtx: AudioContext | null;
  sound: boolean;
  /** True only while the microphone capture is attached to the worker. */
  audioRunning: boolean;
  /** Cell key whose plucks are stored even when the quality check rejects them. */
  overrideCell: string | null;
  onQuota: () => void;
  onError: (message: string) => void;
  onProfile: (profile: ProfileRecord) => void;
};

function isCancel(err: unknown): boolean {
  return err instanceof Error && err.message === "Calibration cancelled";
}

function isQuota(err: unknown): boolean {
  return err instanceof StorageError && err.code === "quota";
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function gaugeOf(result: CalibrationPluckResult): { sustainMs: number; sustainRms: number; envelope: number[] } {
  return {
    sustainMs: result.quality.sustainMs,
    sustainRms: result.quality.sustainRms,
    envelope: Array.from(result.sustainEnvelope),
  };
}

/** How a measured pluck is stored. Override keeps a failed take and remembers why. */
export function storedPluck(verdict: PluckVerdict, override: boolean): { save: boolean; accepted: boolean; flagged: boolean } {
  if (verdict === "accept") return { save: true, accepted: true, flagged: false };
  if (override) return { save: true, accepted: true, flagged: true };
  if (verdict === "flag") return { save: true, accepted: false, flagged: true };
  return { save: false, accepted: false, flagged: false };
}

function recordsFor(
  profile: ProfileRecord,
  result: CalibrationPluckResult,
  feature: FeatureConfig,
  stored: { accepted: boolean; flagged: boolean },
): { pluck: PluckRecord; audio?: AudioRecord } {
  const id = crypto.randomUUID();
  const audioId = profile.storeAudio ? crypto.randomUUID() : undefined;
  const pluck: PluckRecord = {
    id,
    profileId: profile.id,
    string: result.position.string,
    fret: result.position.fret,
    intensity: result.intensity,
    accepted: stored.accepted,
    flagged: stored.flagged,
    flagReasons: stored.flagged ? result.reasons : [],
    quality: result.quality,
    F: featureBinRange(feature).F,
    featureFingerprint: result.featureFingerprint,
    attackFrames: result.attack,
    attackCount: result.attackCount,
    sustainFrames: result.sustain,
    sustainCount: result.sustainCount,
    createdAt: new Date().toISOString(),
  };
  if (result.sustainSpectrum.length > 0) pluck.sustainSpectrum = result.sustainSpectrum;
  if (result.sustainEnvelope.length > 0) pluck.sustainEnvelope = result.sustainEnvelope;
  if (audioId) pluck.audioId = audioId;
  const audio: AudioRecord | undefined = audioId
    ? {
        id: audioId,
        profileId: profile.id,
        pluckId: id,
        sampleRate: 22050,
        pcm: result.pcm,
        onsetIndex: result.onsetIndex,
        sustainEndIndex: result.sustainEndIndex,
      }
    : undefined;
  return { pluck, audio };
}

export function useCalibrationLoop(args: LoopArgs): {
  pause: () => void;
  resume: () => void;
  retake: () => Promise<void>;
  skip: () => Promise<void>;
  acceptFlagged: () => Promise<void>;
  keepRejected: () => Promise<void>;
} {
  const argsRef = useRef(args);
  argsRef.current = args;
  const tokenRef = useRef(0);
  const running = useRef(false);
  const runningSlot = useRef("");
  const handoff = useRef(false);
  const cancelDelay = useRef<(() => void) | null>(null);
  const clientRef = useRef(args.client);
  clientRef.current = args.client;
  const lastRejected = useRef<{ result: CalibrationPluckResult; slot: Slot } | null>(null);
  const captureRef = useRef<(token: number, slot: Slot) => Promise<void>>(async () => undefined);
  captureRef.current = capture;
  const client = args.client;
  const profile = args.profile;
  const step = args.state.step;
  const phase = args.state.phase;
  const slotKey = args.state.current?.key;
  const slotIntensity = args.state.current?.intensity;
  const audioRunning = args.audioRunning;

  useScreenWakeLock(args.state.step === "grid" && args.state.phase !== "paused");

  useEffect(() => {
    return () => {
      tokenRef.current += 1;
      running.current = false;
      handoff.current = false;
      cancelDelay.current?.();
      try {
        clientRef.current?.cancelCalibration();
      } catch {
        /* The worker may already be gone. */
      }
    };
  }, []);

  useEffect(() => {
    const stop = args.state.step !== "grid" || args.state.phase === "paused" || args.state.phase === "idle";
    if (!stop) return;
    if (!running.current && args.state.phase !== "paused") return;
    tokenRef.current += 1;
    running.current = false;
    runningSlot.current = "";
    handoff.current = false;
    cancelDelay.current?.();
    try {
      args.client?.cancelCalibration();
    } catch {
      /* Not armed. */
    }
  }, [args.state.step, args.state.phase, args.client]);

  useEffect(() => {
    if (!audioRunning || !client || step !== "grid" || phase !== "arming" || !slotKey || !slotIntensity || !profile) return;
    const slot = { key: slotKey, intensity: slotIntensity };
    const slotId = `${slot.key}:${slot.intensity}`;
    if (running.current && runningSlot.current === slotId) return;

    tokenRef.current += 1;
    try {
      client.cancelCalibration();
    } catch {
      /* Nothing was armed. */
    }
    const token = tokenRef.current;
    running.current = true;
    runningSlot.current = slotId;
    handoff.current = false;

    void captureRef.current(token, slot).finally(() => {
      if (tokenRef.current === token) {
        running.current = false;
        runningSlot.current = "";
        handoff.current = false;
      }
    });

    return () => {
      if (handoff.current) return;
      tokenRef.current += 1;
      running.current = false;
      runningSlot.current = "";
      try {
        client.cancelCalibration();
      } catch {
        /* The worker was not ready. */
      }
    };
  }, [audioRunning, client, profile, step, phase, slotKey, slotIntensity]);

  async function wait(ms: number, token: number): Promise<boolean> {
    if (ms <= 0) return token === tokenRef.current;
    return new Promise((resolve) => {
      const id = window.setTimeout(() => {
        cancelDelay.current = null;
        resolve(token === tokenRef.current);
      }, ms);
      cancelDelay.current = () => {
        window.clearTimeout(id);
        cancelDelay.current = null;
        resolve(false);
      };
    });
  }

  async function patchedCoverage(string: StringNumber, fret: number, skipped: boolean) {
    const { repo, profile, state } = argsRef.current;
    if (!profile) return state.coverage;
    const rows = await repo.listPlucksAt(profile.id, string, fret);
    const cell = cellCoverage(skipped, string, fret, rows);
    const coverage = new Map(argsRef.current.state.coverage);
    coverage.set(cell.key, cell);
    return coverage;
  }

  async function capture(token: number, slot: Slot): Promise<void> {
    const { client, profile, cfg, feature, dispatch } = argsRef.current;
    if (!client || !profile) return;
    let guard = 0;
    let first = true;
    while (token === tokenRef.current && guard < 40) {
      guard += 1;
      const currentProfile = argsRef.current.profile;
      if (!currentProfile) return;
      const parsed = parsePositionKey(slot.key);
      const position = {
        string: parsed.string,
        fret: parsed.fret,
        pitchMidi: midiAt(currentProfile, parsed.string, parsed.fret),
      };
      const expectedHz = expectedPluckHz(currentProfile, parsed.string, parsed.fret);
      let result: CalibrationPluckResult;
      try {
        const pending = client.beginCalibration({
          position,
          intensity: slot.intensity,
          expectedHz,
          armDelayMs: CHIME_MS + 150,
          noiseRms: currentProfile.noiseRms ?? 0,
          noiseFloor: currentProfile.noiseFloor ?? null,
          cfg,
        });
        if (first) {
          handoff.current = true;
          dispatch({ type: "ARMED" });
          first = false;
        }
        result = await pending;
      } catch (err) {
        if (token !== tokenRef.current || isCancel(err)) return;
        if (err instanceof Error && err.message.includes("already running")) {
          try {
            client.cancelCalibration();
          } catch {
            /* Already idle. */
          }
          continue;
        }
        argsRef.current.onError(messageOf(err));
        dispatch({ type: "PAUSE" });
        return;
      }
      if (token !== tokenRef.current) return;

      const override = argsRef.current.overrideCell === slot.key;
      const decision = storedPluck(result.verdict, override);
      if (!decision.save) {
        lastRejected.current = { result, slot };
        chime("reject", argsRef.current.audioCtx, argsRef.current.sound);
        dispatch({
          type: "PLUCK_RESULT",
          verdict: "reject",
          reasons: result.reasons,
          coverage: argsRef.current.state.coverage,
          gauge: gaugeOf(result),
        });
        const stay = await wait(FEEDBACK_MS.reject, token);
        if (stay) dispatch({ type: "FEEDBACK_DONE" });
        return;
      }

      try {
        const saved = recordsFor(currentProfile, result, feature, decision);
        await argsRef.current.repo.savePluck(saved.pluck, saved.audio);
        const skipped = currentProfile.skippedCells.includes(slot.key);
        const coverage = await patchedCoverage(result.position.string, result.position.fret, skipped);
        if (token !== tokenRef.current) return;
        lastRejected.current = null;
        if (decision.accepted) {
          chime("accept", argsRef.current.audioCtx, argsRef.current.sound);
          dispatch({
            type: "PLUCK_RESULT",
            verdict: "accept",
            reasons: decision.flagged ? result.reasons : [],
            pluckId: saved.pluck.id,
            coverage,
            gauge: gaugeOf(result),
          });
          const stay = await wait(FEEDBACK_MS.accept, token);
          if (stay) dispatch({ type: "FEEDBACK_DONE" });
          return;
        }
        chime("flag", argsRef.current.audioCtx, argsRef.current.sound);
        dispatch({
          type: "PLUCK_RESULT",
          verdict: "flag",
          reasons: result.reasons,
          pluckId: saved.pluck.id,
          coverage,
          gauge: gaugeOf(result),
        });
      } catch (err) {
        if (isQuota(err)) {
          argsRef.current.onQuota();
          dispatch({ type: "PAUSE" });
          return;
        }
        argsRef.current.onError(messageOf(err));
        dispatch({ type: "PAUSE" });
        return;
      }
    }
  }

  async function withQuota(task: () => Promise<void>): Promise<void> {
    try {
      await task();
    } catch (err) {
      if (isQuota(err)) {
        argsRef.current.onQuota();
        argsRef.current.dispatch({ type: "PAUSE" });
        return;
      }
      argsRef.current.onError(messageOf(err));
    }
  }

  const pause = () => {
    tokenRef.current += 1;
    running.current = false;
    handoff.current = false;
    cancelDelay.current?.();
    try {
      argsRef.current.client?.cancelCalibration();
    } catch {
      /* Not armed. */
    }
    argsRef.current.dispatch({ type: "PAUSE" });
  };

  const resume = () => {
    argsRef.current.dispatch({ type: "RESUME" });
  };

  const retake = () =>
    withQuota(async () => {
      const { state, repo, profile, dispatch } = argsRef.current;
      const id = state.last?.pluckId;
      const slot = state.last?.slot;
      if (!id || !slot || !profile) return;
      await repo.deletePluck(id);
      const parsed = parsePositionKey(slot.key);
      const coverage = await patchedCoverage(parsed.string, parsed.fret, profile.skippedCells.includes(slot.key));
      dispatch({ type: "RETAKE_LAST", coverage });
    });

  const skip = () =>
    withQuota(async () => {
      const { state, repo, profile, dispatch, onProfile } = argsRef.current;
      if (!state.current || !profile) return;
      const key = state.current.key;
      await repo.setSkippedCell(profile.id, key, true);
      const parsed = parsePositionKey(key);
      const coverage = await patchedCoverage(parsed.string, parsed.fret, true);
      dispatch({ type: "SKIP_CELL", coverage });
      const updated = await repo.getProfile(profile.id);
      if (updated) onProfile(updated);
    });

  const acceptFlagged = () =>
    withQuota(async () => {
      const { state, repo, profile, dispatch } = argsRef.current;
      const id = state.last?.pluckId;
      const slot = state.last?.slot;
      if (!id || !slot || state.last?.verdict !== "flag" || !profile) return;
      await repo.setPluckAccepted(id, true);
      const parsed = parsePositionKey(slot.key);
      const coverage = await patchedCoverage(parsed.string, parsed.fret, profile.skippedCells.includes(slot.key));
      dispatch({ type: "ACCEPT_FLAGGED", coverage });
    });

  const keepRejected = () =>
    withQuota(async () => {
      const pending = lastRejected.current;
      const { profile, feature, state, repo, dispatch } = argsRef.current;
      if (!pending || !profile || state.last?.verdict !== "reject") return;
      tokenRef.current += 1;
      running.current = false;
      runningSlot.current = "";
      handoff.current = false;
      cancelDelay.current?.();
      try {
        argsRef.current.client?.cancelCalibration();
      } catch {
        /* Not armed. */
      }
      try {
        const saved = recordsFor(profile, pending.result, feature, { accepted: true, flagged: true });
        await repo.savePluck(saved.pluck, saved.audio);
        const skipped = profile.skippedCells.includes(pending.slot.key);
        const coverage = await patchedCoverage(pending.result.position.string, pending.result.position.fret, skipped);
        lastRejected.current = null;
        chime("accept", argsRef.current.audioCtx, argsRef.current.sound);
        dispatch({
          type: "PLUCK_RESULT",
          verdict: "accept",
          reasons: pending.result.reasons,
          pluckId: saved.pluck.id,
          coverage,
          gauge: gaugeOf(pending.result),
        });
        await new Promise((resolve) => window.setTimeout(resolve, 0));
        const token = tokenRef.current;
        const stay = await wait(FEEDBACK_MS.accept, token);
        if (stay) argsRef.current.dispatch({ type: "FEEDBACK_DONE" });
      } catch (err) {
        dispatch({ type: "PAUSE" });
        throw err;
      }
    });

  return { pause, resume, retake, skip, acceptFlagged, keepRejected };
}
