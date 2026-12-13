"use client";

import { useEffect, useRef, useState } from "react";
import { TunerGauge } from "@/components/tuner/TunerGauge";
import type { ChannelSelect, MeterReading } from "@/lib/audio-detection/capture/pcm-stream-capture";
import { pushTuningReading } from "@/lib/audio-detection/calibration/tuning-stability";
import type { ProfileRepository } from "@/lib/audio-detection/profiles/repository";
import type { ProfileRecord } from "@/lib/audio-detection/profiles/schema";
import { DEFAULT_FEATURE_CONFIG } from "@/lib/audio-detection/shared/config";
import { featureFingerprint } from "@/lib/audio-detection/shared/fingerprint";
import { midiToHz, noteName, openMidi } from "@/lib/audio-detection/shared/tuning";
import type { StringNumber } from "@/lib/audio-detection/shared/types";
import type { NnlsWorkerClient } from "@/lib/audio-detection/worker/nnls-worker-client";
import { LevelMeter } from "./LevelMeter";
import type { AudioSessionState } from "./useAudioSession";
import { fieldClass, ghostButtonClass, primaryButtonClass } from "./ui";

const EMPTY_CENTS: Array<number | null> = [null, null, null, null, null, null];

export function InputCheckStep({
  profile,
  client,
  repo,
  sessionState,
  meter,
  gain,
  warnings,
  sessionError,
  channel,
  onChannel,
  onGain,
  onStart,
  onProfile,
  onContinue,
  onBack,
}: {
  profile: ProfileRecord;
  client: NnlsWorkerClient | null;
  repo: ProfileRepository;
  sessionState: AudioSessionState;
  meter: MeterReading | null;
  gain: number;
  warnings: string[];
  sessionError?: string;
  channel: ChannelSelect;
  onChannel: (channel: ChannelSelect) => void;
  onGain: (gain: number) => void;
  onStart: () => void;
  onProfile: (profile: ProfileRecord) => void;
  onContinue: () => void;
  onBack: () => void;
}) {
  const [noiseRms, setNoiseRms] = useState<number | undefined>(profile.noiseRms);
  const [measuring, setMeasuring] = useState(false);
  const [silenceError, setSilenceError] = useState<string | null>(null);
  const [cents, setCents] = useState<Array<number | null>>(
    profile.openStringCents?.length === 6 ? [...profile.openStringCents] : [...EMPTY_CENTS],
  );
  const [stringIndex, setStringIndex] = useState(() => {
    const saved = profile.openStringCents;
    if (!saved || saved.length !== 6) return 0;
    const missing = saved.findIndex((value) => !Number.isFinite(value));
    return missing === -1 ? 6 : missing;
  });
  const [liveCents, setLiveCents] = useState<number | null>(null);
  const [streak, setStreak] = useState(0);
  const [saving, setSaving] = useState(false);
  const bufferRef = useRef<number[]>([]);
  const savedKey = useRef(profile.openStringCents?.join(",") ?? "");

  const running = sessionState === "running";
  const stringNumber = (stringIndex >= 0 && stringIndex < 6 ? 6 - stringIndex : 6) as StringNumber;
  const expectedHz = midiToHz(openMidi(profile, stringNumber), profile.referenceA4Hz);
  const detuned = cents.some((value) => value !== null && Math.abs(value) > 20);
  const ready = noiseRms !== undefined && cents.every((value) => value !== null);

  useEffect(() => {
    if (!client || !running || stringIndex < 0 || stringIndex >= 6) {
      if (client && running) client.setPitchProbe(false);
      return;
    }
    bufferRef.current = [];
    setStreak(0);
    client.setPitchProbe(true);
    const index = stringIndex;
    const off = client.on("pitch", (msg) => {
      const hz = msg.hz;
      const reading = hz !== null && hz > 0 ? 1200 * Math.log2(hz / expectedHz) : null;
      setLiveCents(reading);
      const step = pushTuningReading(bufferRef.current, reading, msg.confidence);
      bufferRef.current = step.buffer;
      setStreak(step.buffer.length);
      if (step.locked === null) return;
      bufferRef.current = [];
      setCents((current) => {
        const next = current.slice();
        next[index] = step.locked;
        return next;
      });
      setStringIndex(index + 1);
    });
    return () => {
      off();
      client.setPitchProbe(false);
    };
  }, [client, running, stringIndex, expectedHz]);

  useEffect(() => {
    if (cents.some((value) => value === null)) return;
    const key = cents.join(",");
    if (key === savedKey.current) return;
    savedKey.current = key;
    let alive = true;
    void repo.updateProfile(profile.id, { openStringCents: cents as number[] }).then((updated) => {
      if (alive) onProfile(updated);
    });
    return () => {
      alive = false;
    };
  }, [cents, onProfile, profile.id, repo]);

  const measureSilence = async () => {
    if (!client || !running) return;
    setMeasuring(true);
    setSilenceError(null);
    try {
      const result = await client.measureNoise(2000);
      const fingerprint = await featureFingerprint(DEFAULT_FEATURE_CONFIG);
      const updated = await repo.updateProfile(profile.id, {
        noiseFloor: result.spectrum,
        noiseRms: result.rms,
        noiseFeatureFingerprint: fingerprint,
      });
      if (profile.storeAudio && result.pcm.length > 0) {
        await repo.saveAudio({
          id: crypto.randomUUID(),
          profileId: profile.id,
          pluckId: "noise",
          sampleRate: 22050,
          pcm: result.pcm,
          onsetIndex: 0,
          sustainEndIndex: result.pcm.length,
        });
      }
      onProfile(updated);
      setNoiseRms(result.rms);
    } catch (err) {
      setSilenceError(err instanceof Error ? err.message : String(err));
    } finally {
      setMeasuring(false);
    }
  };

  const finish = async () => {
    if (!ready) return;
    setSaving(true);
    try {
      const updated = await repo.updateProfile(profile.id, {
        openStringCents: cents as number[],
        inputGain: gain,
        input: { ...profile.input, channel },
      });
      onProfile(updated);
      onContinue();
    } catch (err) {
      setSilenceError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="space-y-3">
        <h2 className="text-lg font-medium text-white">Level</h2>
        {!running ? (
          <button type="button" className={primaryButtonClass} onClick={onStart}>
            {sessionState === "opening" ? "Starting…" : "Start audio"}
          </button>
        ) : null}
        <LevelMeter meter={meter} gain={gain} />
        <label className="block space-y-1 text-sm text-zinc-300">
          Channel
          <select
            className={fieldClass}
            value={String(channel)}
            onChange={(event) => {
              const raw = event.target.value;
              onChannel(raw === "mix" ? "mix" : raw === "1" ? 1 : 0);
            }}
          >
            <option value="0">0 / left</option>
            <option value="1">1 / right</option>
            <option value="mix">Mix</option>
          </select>
        </label>
        <p className="text-sm text-zinc-400">Use the channel your guitar is on (iRig: usually 0/left).</p>
        <label className="block space-y-1 text-sm text-zinc-300">
          Input gain {gain.toFixed(2)}×
          <input
            className="w-full"
            type="range"
            min={0.5}
            max={4}
            step={0.05}
            value={gain}
            onChange={(event) => onGain(Number(event.target.value))}
          />
        </label>
        {warnings.length > 0 ? (
          <ul className="space-y-1 text-sm text-amber-300">
            {warnings.map((warning) => (
              <li key={warning}>{warning}</li>
            ))}
          </ul>
        ) : null}
        {sessionError ? <p className="text-sm text-red-300">{sessionError}</p> : null}
      </div>

      <div className="space-y-2">
        <h2 className="text-lg font-medium text-white">Silence</h2>
        <p className="text-sm text-zinc-400">Mute strings and stay quiet: 2 s.</p>
        <button type="button" className={primaryButtonClass} disabled={!running || measuring} onClick={() => void measureSilence()}>
          {measuring ? "Listening…" : noiseRms === undefined ? "Capture silence" : "Capture silence again"}
        </button>
        {noiseRms !== undefined ? (
          <p className={noiseRms > 0.02 ? "text-sm text-amber-300" : "text-sm text-zinc-400"}>
            Noise RMS {noiseRms.toFixed(4)}
            {noiseRms > 0.02 ? " — Noisy input. Check cable, gain, hum." : ""}
          </p>
        ) : null}
        {silenceError ? <p className="text-sm text-red-300">{silenceError}</p> : null}
      </div>

      <div className="space-y-3">
        <h2 className="text-lg font-medium text-white">Open strings</h2>
        {stringIndex < 6 ? (
          <>
            <p className="text-2xl font-semibold text-white">String {stringNumber}</p>
            <TunerGauge
              cents={liveCents}
              noteName={noteName(openMidi(profile, stringNumber))}
              inTuneProgress={Math.min(1, streak / 5)}
            />
            <p className="text-sm text-zinc-400">{streak} / 5 stable readings</p>
          </>
        ) : (
          <p className="text-sm text-zinc-300">All six open strings recorded.</p>
        )}
        <ol className="grid grid-cols-2 gap-2 text-sm text-zinc-300 sm:grid-cols-6">
          {cents.map((value, index) => (
            <li key={index}>
              String {6 - index}: {value === null ? "—" : `${value.toFixed(1)} cents`}
            </li>
          ))}
        </ol>
        {detuned ? (
          <p className="text-sm text-amber-300">
            A string is more than 20 cents off. Tune and check again, or continue anyway.
          </p>
        ) : null}
        <button
          type="button"
          className={ghostButtonClass}
          onClick={() => {
            bufferRef.current = [];
            savedKey.current = "";
            setCents([...EMPTY_CENTS]);
            setStringIndex(0);
          }}
        >
          Re-check tuning
        </button>
      </div>

      <p className="text-sm text-zinc-400">
        Mute the other strings with your fretting hand, don&apos;t bend, pluck at a consistent spot, and include soft,
        normal, and hard dynamics.
      </p>

      <div className="flex flex-wrap gap-2">
        <button type="button" className={primaryButtonClass} disabled={!ready || saving} onClick={() => void finish()}>
          {saving ? "Saving…" : "Continue"}
        </button>
        <button type="button" className={ghostButtonClass} onClick={onBack}>
          Back to setup
        </button>
      </div>
    </div>
  );
}
