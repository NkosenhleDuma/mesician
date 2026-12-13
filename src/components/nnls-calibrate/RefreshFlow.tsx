"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import type { ChannelSelect } from "@/lib/audio-detection/capture/pcm-stream-capture";
import { chime } from "./chime";
import { LevelMeter } from "./LevelMeter";
import { reasonTexts } from "./reasonText";
import { useAudioSession } from "./useAudioSession";
import { fieldClass, ghostButtonClass, primaryButtonClass } from "./ui";
import { readChimeEnabled, readLastProfileId, writeChimeEnabled, writeLastProfileId, writeSessionPointer } from "@/lib/audio-detection/calibration/session-keys";
import {
  dictionarySustainColumn,
  medianGainRatio,
  REFRESH_SUGGESTIONS,
  refreshWarnings,
  stringGainRatio,
  sustainSimilarity,
} from "@/lib/audio-detection/calibration/refresh-rules";
import { expectedPluckHz } from "@/lib/audio-detection/calibration/quality";
import { createProfileRepository } from "@/lib/audio-detection/profiles/repository";
import type { ProfileRecord, SessionRecord } from "@/lib/audio-detection/profiles/schema";
import { DEFAULT_CALIBRATION_CONFIG, DEFAULT_FEATURE_CONFIG } from "@/lib/audio-detection/shared/config";
import { featureBinRange, featureFingerprint } from "@/lib/audio-detection/shared/fingerprint";
import { midiAt, noteName } from "@/lib/audio-detection/shared/tuning";
import type { StringNumber } from "@/lib/audio-detection/shared/types";

type Phase = "pick" | "silence" | "strings" | "review";

type StringMeasure = { cents: number | null; similarity: number | null; ratio: number | null };

const EMPTY_MEASURE: StringMeasure = { cents: null, similarity: null, ratio: null };

function isCancel(err: unknown): boolean {
  return err instanceof Error && err.message === "Calibration cancelled";
}

export function RefreshFlow({ initialProfileId }: { initialProfileId?: string }) {
  const repo = useMemo(() => createProfileRepository(), []);
  const session = useAudioSession();
  const [profiles, setProfiles] = useState<ProfileRecord[]>([]);
  const [profileId, setProfileId] = useState(initialProfileId ?? "");
  const [profile, setProfile] = useState<ProfileRecord | null>(null);
  const [phase, setPhase] = useState<Phase>("pick");
  const [noiseRms, setNoiseRms] = useState<number | undefined>();
  const [noiseFloor, setNoiseFloor] = useState<Float32Array | undefined>();
  const [measures, setMeasures] = useState<StringMeasure[]>(() => Array.from({ length: 6 }, () => ({ ...EMPTY_MEASURE })));
  const [stringIndex, setStringIndex] = useState(0);
  const [status, setStatus] = useState("Choose a profile and start audio.");
  const [saved, setSaved] = useState<SessionRecord | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sound, setSound] = useState(true);
  const [strict, setStrict] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const stopRef = useRef(false);
  const F = featureBinRange(DEFAULT_FEATURE_CONFIG).F;

  useEffect(() => {
    setSound(readChimeEnabled());
    let alive = true;
    void repo.listProfiles().then((list) => {
      if (!alive) return;
      setProfiles(list);
      setProfileId((current) => current || initialProfileId || readLastProfileId() || list[0]?.id || "");
    });
    return () => {
      alive = false;
    };
  }, [initialProfileId, repo]);

  useEffect(() => {
    if (!profileId) {
      setProfile(null);
      return;
    }
    let alive = true;
    void (async () => {
      const record = await repo.getProfile(profileId);
      if (!alive || !record) return;
      setProfile(record);
      writeLastProfileId(record.id);
      const fingerprint = await featureFingerprint(DEFAULT_FEATURE_CONFIG);
      if (record.featureFingerprint !== fingerprint) {
        setStrict("This profile was built with a different feature setup. Strict mode will not use it until you rebuild.");
      } else if (record.status !== "ready") {
        setStrict("This profile is not ready. Strict mode needs a complete dictionary. The playground can still open a draft.");
      } else {
        setStrict(null);
      }
    })();
    return () => {
      alive = false;
    };
  }, [profileId, repo]);

  const startAudio = () => {
    if (!profile) return;
    void session.start({
      deviceId: profile.input.deviceId,
      channel: profile.input.channel,
      inputGain: profile.inputGain,
    });
  };

  const measureSilence = async () => {
    if (!session.client || session.state !== "running") return;
    setBusy(true);
    setError(null);
    setPhase("silence");
    try {
      const result = await session.client.measureNoise(2000);
      setNoiseFloor(result.spectrum);
      setNoiseRms(result.rms);
      setStatus(result.rms > 0.02 ? "Noisy input. Check cable, gain, and hum." : "Silence captured.");
      setPhase("strings");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const runStrings = async () => {
    const client = session.client;
    if (!client || !profile || session.state !== "running") return;
    stopRef.current = false;
    setBusy(true);
    setError(null);
    setPhase("strings");
    const dictionary = await repo.getDictionary(profile.id, profile.featureFingerprint);
    const plucks = await repo.listPlucks(profile.id);
    const next = measures.map((row) => ({ ...row }));
    try {
      for (let index = stringIndex; index < 6; index++) {
        if (stopRef.current) return;
        setStringIndex(index);
        const string = (6 - index) as StringNumber;
        const expectedHz = expectedPluckHz(profile, string, 0);
        let done = false;
        while (!done && !stopRef.current) {
          setStatus(`String ${string} · open · NORMAL`);
          const result = await client.beginCalibration({
            position: { string, fret: 0, pitchMidi: midiAt(profile, string, 0) },
            intensity: "normal",
            expectedHz,
            armDelayMs: 350,
            noiseRms: noiseRms ?? profile.noiseRms ?? 0,
            noiseFloor: noiseFloor ?? profile.noiseFloor ?? null,
            cfg: DEFAULT_CALIBRATION_CONFIG,
          });
          if (stopRef.current) return;
          if (result.verdict !== "accept") {
            chime(result.verdict === "flag" ? "flag" : "reject", session.audioContext, sound);
            setStatus(reasonTexts(result.reasons) || "Try that string again.");
            continue;
          }
          chime("accept", session.audioContext, sound);
          const history = plucks
            .filter(
              (pluck) =>
                pluck.string === string &&
                pluck.fret === 0 &&
                pluck.intensity === "normal" &&
                pluck.accepted &&
                !pluck.needsRecapture,
            )
            .map((pluck) => pluck.quality.sustainRms);
          const column = dictionary ? dictionarySustainColumn(dictionary, `${string}:0`) : null;
          const similarity = column
            ? sustainSimilarity(
                result.sustain,
                result.sustainCount,
                F,
                column,
                DEFAULT_FEATURE_CONFIG,
                dictionary?.noiseFloor ?? null,
                dictionary?.weights ?? null,
              )
            : null;
          next[index] = {
            cents: result.quality.centsErr,
            similarity,
            ratio: stringGainRatio(result.quality.sustainRms, history),
          };
          setMeasures(next.map((row) => ({ ...row })));
          done = true;
        }
      }
      if (stopRef.current) return;
      const gainRatio = medianGainRatio(next.map((row) => row.ratio));
      const warnings = refreshWarnings({
        cents: next.map((row) => row.cents),
        similarity: next.map((row) => row.similarity),
        gainRatio,
      });
      const record: SessionRecord = {
        id: crypto.randomUUID(),
        profileId: profile.id,
        createdAt: new Date().toISOString(),
        skipped: false,
        persisted: false,
        noiseFloor: noiseFloor ?? profile.noiseFloor,
        noiseRms: noiseRms ?? profile.noiseRms,
        gainRatio: gainRatio ?? undefined,
        openStringCents: next.map((row) => row.cents ?? 0),
        similarity: next.map((row) => row.similarity ?? 0),
        warnings,
      };
      await repo.saveSession(record);
      writeSessionPointer({ profileId: profile.id, sessionId: record.id });
      setSaved(record);
      setPhase("review");
      setStatus("Refresh saved for this session.");
    } catch (err) {
      if (!isCancel(err) && !stopRef.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const stop = () => {
    stopRef.current = true;
    try {
      session.client?.cancelCalibration();
    } catch {
      /* Not armed. */
    }
    setBusy(false);
    setStatus("Paused. Start the open strings again to continue.");
  };

  const skip = async () => {
    if (!profile) return;
    const record: SessionRecord = {
      id: crypto.randomUUID(),
      profileId: profile.id,
      createdAt: new Date().toISOString(),
      skipped: true,
      persisted: false,
      warnings: [],
    };
    await repo.saveSession(record);
    writeSessionPointer({ profileId: profile.id, sessionId: record.id });
    setSaved(record);
    setPhase("review");
    setStatus("Refresh skipped. The playground will show this session as unrefreshed.");
  };

  const persist = async () => {
    if (!profile || !saved || saved.skipped) return;
    const ok = window.confirm("Copy this refresh's noise floor and open-string cents onto the profile?");
    if (!ok) return;
    const fingerprint = await featureFingerprint(DEFAULT_FEATURE_CONFIG);
    await repo.updateProfile(profile.id, {
      noiseFloor: saved.noiseFloor,
      noiseRms: saved.noiseRms,
      openStringCents: saved.openStringCents,
      noiseFeatureFingerprint: saved.noiseFloor ? fingerprint : profile.noiseFeatureFingerprint,
    });
    const updatedSession = { ...saved, persisted: true };
    await repo.saveSession(updatedSession);
    const updated = await repo.getProfile(profile.id);
    if (updated) setProfile(updated);
    setSaved(updatedSession);
    setStatus("Copied onto the profile.");
  };

  const gain = session.state === "running" ? session.inputGain : (profile?.inputGain ?? 1);
  const channel = session.state === "running" ? session.channel : (profile?.input.channel ?? 0);

  return (
    <div className="space-y-4">
      <h1 className="text-xl font-medium text-white">Refresh</h1>
      {strict ? (
        <p className="rounded-lg border border-amber-800 bg-amber-950/50 p-3 text-sm text-amber-100">{strict}</p>
      ) : null}
      <label className="block space-y-1 text-sm text-zinc-300">
        Profile
        <select className={fieldClass} value={profileId} onChange={(event) => setProfileId(event.target.value)}>
          <option value="">Select a profile</option>
          {profiles.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name} ({item.status})
            </option>
          ))}
        </select>
      </label>
      <div className="flex flex-wrap gap-2">
        <button type="button" className={primaryButtonClass} disabled={!profile} onClick={startAudio}>
          {session.state === "opening" ? "Starting…" : session.state === "running" ? "Audio running" : "Start audio"}
        </button>
        <button
          type="button"
          className={ghostButtonClass}
          onClick={() => {
            const next = !sound;
            setSound(next);
            writeChimeEnabled(next);
          }}
        >
          Sound {sound ? "on" : "off"}
        </button>
        <button type="button" className={ghostButtonClass} disabled={!profile || busy} onClick={() => void skip()}>
          Skip
        </button>
      </div>
      {session.state === "running" ? (
        <div className="space-y-2">
          <LevelMeter meter={session.meter} gain={gain} />
          <ChannelPicker
            channel={channel}
            onChannel={(next) => {
              session.setChannel(next);
            }}
          />
          <label className="block text-sm text-zinc-300">
            Input gain {gain.toFixed(2)}×
            <input
              className="w-full"
              type="range"
              min={0.5}
              max={4}
              step={0.05}
              value={gain}
              onChange={(event) => session.setInputGain(Number(event.target.value))}
            />
          </label>
        </div>
      ) : null}
      {session.warnings.length > 0 ? <p className="text-sm text-amber-300">{session.warnings.join(" ")}</p> : null}
      <p className="text-sm text-zinc-300">{status}</p>
      {error ? <p className="text-sm text-red-300">{error}</p> : null}
      {phase !== "review" ? (
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className={primaryButtonClass}
            disabled={busy || session.state !== "running"}
            onClick={() => void measureSilence()}
          >
            {busy && phase === "silence" ? "Listening…" : "Capture silence"}
          </button>
          <button
            type="button"
            className={primaryButtonClass}
            disabled={busy || session.state !== "running" || noiseRms === undefined}
            onClick={() => void runStrings()}
          >
            {busy && phase === "strings" ? `String ${Math.max(1, 6 - stringIndex)}…` : "Open strings"}
          </button>
          {busy ? (
            <button type="button" className={ghostButtonClass} onClick={stop}>
              Pause
            </button>
          ) : null}
        </div>
      ) : null}
      <ol className="grid gap-2 text-sm text-zinc-300 sm:grid-cols-3">
        {measures.map((row, index) => (
          <li key={index} className="rounded-lg border border-zinc-800 p-2">
            <p className="text-white">
              String {6 - index}
              {profile ? ` · ${noteName(midiAt(profile, (6 - index) as StringNumber, 0))}` : ""}
            </p>
            <p>Cents {row.cents === null ? "—" : row.cents.toFixed(1)}</p>
            <p>Similarity {row.similarity === null ? "—" : row.similarity.toFixed(2)}</p>
            <p>Gain {row.ratio === null ? "—" : row.ratio.toFixed(2)}</p>
          </li>
        ))}
      </ol>
      {saved && !saved.skipped && saved.warnings.length > 0 ? (
        <div className="space-y-1 text-sm text-amber-200">
          {saved.warnings.map((warning) => (
            <p key={warning}>{warning}</p>
          ))}
          <p>{REFRESH_SUGGESTIONS.join(" · ")}</p>
        </div>
      ) : null}
      {saved ? (
        <div className="flex flex-wrap gap-2">
          <button type="button" className={primaryButtonClass} disabled={saved.skipped || saved.persisted} onClick={() => void persist()}>
            {saved.persisted ? "Persisted" : "Persist to profile"}
          </button>
          {profile ? (
            <Link href={`/dev/detector/nnls?profile=${profile.id}`} className={ghostButtonClass}>
              Playground
            </Link>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function ChannelPicker({ channel, onChannel }: { channel: ChannelSelect; onChannel: (channel: ChannelSelect) => void }) {
  return (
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
      <span className="text-zinc-500">Use the channel your guitar is on (iRig: usually 0/left).</span>
    </label>
  );
}
