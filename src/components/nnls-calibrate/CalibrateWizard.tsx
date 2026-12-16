"use client";

import { useEffect, useMemo, useReducer, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { ChannelSelect } from "@/lib/audio-detection/capture/pcm-stream-capture";
import {
  formToProfileInput,
  plucksNeedingRecapture,
  profileToFormValues,
  type ProfileFormValues,
} from "@/lib/audio-detection/calibration/profile-form";
import { readChimeEnabled, writeChimeEnabled, writeLastProfileId } from "@/lib/audio-detection/calibration/session-keys";
import { cellOrder, initialWizardState, progress, wizardReducer } from "@/lib/audio-detection/calibration/wizard-state";
import { createProfileRepository, type ProfileRepository } from "@/lib/audio-detection/profiles/repository";
import type { PluckRecord, ProfileRecord } from "@/lib/audio-detection/profiles/schema";
import { cellCoverage, computeCoverage } from "@/lib/audio-detection/profiles/status";
import { DEFAULT_CALIBRATION_CONFIG, DEFAULT_FEATURE_CONFIG } from "@/lib/audio-detection/shared/config";
import { expectedPluckHz } from "@/lib/audio-detection/calibration/quality";
import { defaultProfileStrings, midiAt, noteName, parsePositionKey } from "@/lib/audio-detection/shared/tuning";
import { CaptureControls } from "./CaptureControls";
import { CapturePrompt } from "./CapturePrompt";
import { ChordCalibrateFlow } from "./ChordCalibrateFlow";
import { CoverageSummary } from "./CoverageSummary";
import { fixtureCoverage } from "./fixture-coverage";
import { FretboardGrid } from "./FretboardGrid";
import { InputCheckStep } from "./InputCheckStep";
import { ProfileManager } from "./ProfileManager";
import { ProfileSetupForm } from "./ProfileSetupForm";
import { useAudioSession } from "./useAudioSession";
import { useCalibrationLoop } from "./useCalibrationLoop";
import { dangerButtonClass, ghostButtonClass, primaryButtonClass } from "./ui";

export function CalibrateWizard({
  profileId,
  edit = false,
  create = false,
  fixture,
  chord = false,
}: {
  profileId?: string;
  edit?: boolean;
  create?: boolean;
  fixture?: string;
  chord?: boolean;
}) {
  const router = useRouter();
  const repo = useMemo(() => createProfileRepository(), []);
  const session = useAudioSession();
  const [profile, setProfile] = useState<ProfileRecord | null>(null);
  const [state, dispatch] = useReducer(wizardReducer, undefined, initialWizardState);
  const [sound, setSound] = useState(true);
  const [overrideCell, setOverrideCell] = useState<string | null>(null);
  const [banner, setBanner] = useState<{ kind: "quota" | "device" | "error"; message: string } | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [inspect, setInspect] = useState<{ key: string; plucks: PluckRecord[] } | null>(null);
  const hydrated = useRef<string | null>(null);
  const coverageRef = useRef(state.coverage);
  coverageRef.current = state.coverage;

  useEffect(() => {
    setSound(readChimeEnabled());
  }, []);

  const currentCellKey = state.current?.key;
  useEffect(() => {
    if (!currentCellKey) return;
    setOverrideCell((prev) => (prev && prev !== currentCellKey ? null : prev));
  }, [currentCellKey]);

  useEffect(() => {
    if (!profileId) return;
    const key = `${profileId}:${edit ? "edit" : "run"}`;
    if (hydrated.current === key) return;
    let alive = true;
    void (async () => {
      const record = await repo.getProfile(profileId);
      if (!alive) return;
      if (!record) {
        setLoadError("Profile not found.");
        return;
      }
      hydrated.current = key;
      setProfile(record);
      writeLastProfileId(record.id);
      if (edit) return;
      const plucks = await repo.listPlucks(record.id);
      if (!alive) return;
      dispatch({
        type: "HYDRATE",
        profileId: record.id,
        order: cellOrder(record),
        coverage: computeCoverage(record, plucks),
        hasNoise: typeof record.noiseRms === "number",
      });
    })().catch((err: unknown) => {
      if (alive) setLoadError(err instanceof Error ? err.message : String(err));
    });
    return () => {
      alive = false;
    };
  }, [edit, profileId, repo]);

  useEffect(() => {
    if (state.step !== "grid" || state.phase === "paused") return;
    const id = window.setInterval(() => dispatch({ type: "TICK", deltaMs: 1000 }), 1000);
    return () => window.clearInterval(id);
  }, [state.phase, state.step]);

  useEffect(() => {
    if (session.state !== "device-lost") return;
    dispatch({ type: "PAUSE" });
    setBanner({ kind: "device", message: "Input device disconnected." });
  }, [session.state]);

  useEffect(() => {
    const client = session.client;
    if (!client) return;
    return client.on("error", (msg) => {
      if (msg.message === "Calibration cancelled") return;
      if (msg.stage !== "calibration.begin" && msg.stage !== "worker" && msg.stage !== "setInputGain") return;
      dispatch({ type: "PAUSE" });
      setBanner({ kind: "error", message: msg.message });
    });
  }, [session.client]);

  const loop = useCalibrationLoop({
    state,
    dispatch,
    client: session.client,
    repo,
    profile,
    cfg: DEFAULT_CALIBRATION_CONFIG,
    feature: DEFAULT_FEATURE_CONFIG,
    audioCtx: session.audioContext,
    sound,
    audioRunning: session.state === "running",
    overrideCell,
    onQuota: () => setBanner({ kind: "quota", message: "Storage is full. Delete stored audio to keep going." }),
    onError: (message) => setBanner({ kind: "error", message }),
    onProfile: setProfile,
  });

  const saveForm = async (values: ProfileFormValues) => {
    setSubmitting(true);
    setFormError(null);
    try {
      const input = formToProfileInput(values);
      if (profile && (edit || profileId)) {
        const existing = await repo.listPlucks(profile.id);
        const stale = plucksNeedingRecapture(profile.strings, input.strings, existing);
        if (stale.length > 0) {
          const ok = window.confirm(
            `${stale.length} saved plucks no longer match this tuning or fret range. They stay stored, but those cells will not count until you recapture them.`,
          );
          if (!ok) return;
          for (const pluck of stale) await repo.savePluck({ ...pluck, needsRecapture: true });
        }
        const updated = await repo.updateProfile(profile.id, input);
        const plucks = await repo.listPlucks(updated.id);
        setProfile(updated);
        hydrated.current = `${updated.id}:run`;
        dispatch({
          type: "SETUP_DONE",
          profileId: updated.id,
          order: cellOrder(updated),
          coverage: computeCoverage(updated, plucks),
        });
        router.replace(`/dev/detector/nnls/calibrate?profile=${updated.id}`);
        return;
      }
      const created = await repo.createProfile(input);
      setProfile(created);
      writeLastProfileId(created.id);
      hydrated.current = `${created.id}:run`;
      dispatch({
        type: "SETUP_DONE",
        profileId: created.id,
        order: cellOrder(created),
        coverage: computeCoverage(created, []),
      });
      router.replace(`/dev/detector/nnls/calibrate?profile=${created.id}`);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const startFromProfile = () => {
    if (!profile) return;
    void session.start({
      deviceId: profile.input.deviceId,
      channel: profile.input.channel,
      inputGain: profile.inputGain,
    });
  };

  const selectCell = async (key: string) => {
    if (!profile) return;
    const cell = coverageRef.current.get(key);
    if (cell?.state === "skipped") {
      await repo.setSkippedCell(profile.id, key, false);
      const parsed = parsePositionKey(key);
      const rows = await repo.listPlucksAt(profile.id, parsed.string, parsed.fret);
      const next = cellCoverage(false, parsed.string, parsed.fret, rows);
      const coverage = new Map(coverageRef.current);
      coverage.set(key, next);
      const updated = await repo.getProfile(profile.id);
      if (updated) setProfile(updated);
      dispatch({ type: "SELECT_CELL", key, coverage });
      return;
    }
    dispatch({ type: "SELECT_CELL", key });
  };

  const openInspect = async (key: string) => {
    if (!profile) return;
    const parsed = parsePositionKey(key);
    const plucks = await repo.listPlucksAt(profile.id, parsed.string, parsed.fret);
    setInspect({ key, plucks });
  };

  const deleteInspected = async (pluck: PluckRecord) => {
    if (!profile || !inspect) return;
    await repo.deletePluck(pluck.id);
    const parsed = parsePositionKey(inspect.key);
    const rows = await repo.listPlucksAt(profile.id, parsed.string, parsed.fret);
    const next = cellCoverage(profile.skippedCells.includes(inspect.key), parsed.string, parsed.fret, rows);
    const coverage = new Map(coverageRef.current);
    coverage.set(next.key, next);
    dispatch({ type: "REPLACE_COVERAGE", coverage });
    setInspect({ key: inspect.key, plucks: rows.filter((row) => row.id !== pluck.id) });
  };

  if (fixture === "grid") return <FixtureGrid onSelect={() => undefined} onInspect={() => undefined} />;

  if (loadError) return <p className="text-sm text-red-300">{loadError}</p>;

  if (chord && profile) {
    return (
      <ChordCalibrateFlow
        profile={profile}
        repo={repo}
        client={session.client}
        audioRunning={session.state === "running"}
        meter={session.meter}
        gain={session.state === "running" ? session.inputGain : profile.inputGain}
        onStartAudio={startFromProfile}
        onExit={() => router.push(`/dev/detector/nnls/calibrate?profile=${profile.id}`)}
      />
    );
  }

  if (edit && profile) {
    return (
      <ProfileSetupForm
        initial={profileToFormValues(profile)}
        sessionState={session.state}
        inputs={session.inputs}
        error={formError ?? session.error?.message}
        submitting={submitting}
        onStartAudio={(deviceId, channel, gain) => {
          void session.start({ deviceId, channel, inputGain: gain });
        }}
        onSubmit={(values) => void saveForm(values)}
        onCancel={() => router.push(`/dev/detector/nnls/calibrate?profile=${profile.id}`)}
      />
    );
  }

  if (!profile && (create || !profileId)) {
    if (!create) return <ProfileManager repo={repo} onCreate={() => router.push("/dev/detector/nnls/calibrate?new=1")} />;
    return (
      <ProfileSetupForm
        sessionState={session.state}
        inputs={session.inputs}
        error={formError ?? session.error?.message}
        submitting={submitting}
        onStartAudio={(deviceId, channel, gain) => {
          void session.start({ deviceId, channel, inputGain: gain });
        }}
        onSubmit={(values) => void saveForm(values)}
        onCancel={() => router.push("/dev/detector/nnls/calibrate")}
      />
    );
  }

  if (!profile) return <p className="text-sm text-zinc-400">Loading profile…</p>;

  if (state.step === "setup") return <p className="text-sm text-zinc-400">Loading profile…</p>;

  if (state.step === "input-check") {
    return (
      <InputCheckStep
        profile={profile}
        client={session.client}
        repo={repo}
        sessionState={session.state}
        meter={session.meter}
        gain={session.state === "running" ? session.inputGain : profile.inputGain}
        warnings={session.warnings}
        sessionError={session.error?.message}
        channel={session.state === "running" ? session.channel : profile.input.channel}
        onChannel={(channel: ChannelSelect) => {
          session.setChannel(channel);
          setProfile({ ...profile, input: { ...profile.input, channel } });
        }}
        onGain={(gain) => {
          session.setInputGain(gain);
          setProfile({ ...profile, inputGain: gain });
        }}
        onStart={startFromProfile}
        onProfile={setProfile}
        onContinue={() => dispatch({ type: "INPUT_CHECK_DONE" })}
        onBack={() => router.push(`/dev/detector/nnls/calibrate?profile=${profile.id}&edit=1`)}
      />
    );
  }

  if (state.step === "summary") {
    return (
      <div className="space-y-4">
        <CoverageSummary
          profile={profile}
          coverage={state.coverage}
          activeMs={state.activeMs}
          client={session.client}
          repo={repo}
          audioRunning={session.state === "running"}
          onStartAudio={startFromProfile}
          onSelect={(key) => void selectCell(key)}
          onBack={() => dispatch({ type: "BACK_TO_GRID" })}
          onProfile={setProfile}
        />
        {banner ? (
          <Banner
            banner={banner}
            profile={profile}
            repo={repo}
            sessionStart={() => {
              void session
                .start({
                  deviceId: profile.input.deviceId,
                  channel: profile.input.channel,
                  inputGain: profile.inputGain,
                })
                .then((ok) => {
                  if (ok) setBanner(null);
                });
            }}
            dispatch={dispatch}
            onClear={() => setBanner(null)}
          />
        ) : null}
      </div>
    );
  }

  const counts = progress(state.coverage);
  const slot = state.current;
  const parsed = slot ? parsePositionKey(slot.key) : null;
  const hz = parsed && profile ? expectedPluckHz(profile, parsed.string, parsed.fret) : null;
  const note = parsed ? noteName(midiAt(profile, parsed.string, parsed.fret)) : "—";

  return (
    <div className="fixed inset-0 z-20 flex flex-col bg-zinc-950 text-white">
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden p-3 landscape:flex-row">
        <div className="flex min-w-0 flex-col gap-3 landscape:w-[46%] landscape:overflow-auto">
          <CapturePrompt
            slot={slot}
            noteLabel={note}
            hz={hz}
            phase={state.phase}
            last={state.last}
            slotsDone={counts.slotsDone}
            slotsTotal={counts.slotsTotal}
            activeMs={state.activeMs}
            audioRunning={session.state === "running"}
          />
          {session.state !== "running" ? (
            <button
              type="button"
              className={primaryButtonClass}
              disabled={session.state === "opening"}
              onClick={startFromProfile}
            >
              {session.state === "opening" ? "Starting audio…" : "Start audio"}
            </button>
          ) : null}
          <CaptureControls
            paused={state.phase === "paused"}
            canRetake={Boolean(state.last?.pluckId)}
            canAcceptFlag={state.last?.verdict === "flag"}
            canKeepRejected={state.last?.verdict === "reject"}
            highlightSkip={state.rejectStreak >= 3}
            override={overrideCell === slot?.key && Boolean(slot)}
            sound={sound}
            onPause={loop.pause}
            onResume={loop.resume}
            onRetake={() => void loop.retake()}
            onSkip={() => void loop.skip()}
            onAcceptFlag={() => void loop.acceptFlagged()}
            onKeepRejected={() => void loop.keepRejected()}
            onToggleOverride={() => {
              const key = slot?.key;
              if (!key) return;
              setOverrideCell((prev) => (prev === key ? null : key));
            }}
            onToggleSound={() => {
              const next = !sound;
              setSound(next);
              writeChimeEnabled(next);
            }}
            onSummary={() => dispatch({ type: "GO_SUMMARY" })}
            onInputCheck={() => dispatch({ type: "BACK_TO_INPUT_CHECK" })}
          />
          {banner ? (
            <Banner
              banner={banner}
              profile={profile}
              repo={repo}
              sessionStart={() => {
                void session
                  .start({
                    deviceId: profile.input.deviceId,
                    channel: profile.input.channel,
                    inputGain: profile.inputGain,
                  })
                  .then((ok) => {
                    if (ok) {
                      setBanner(null);
                      dispatch({ type: "RESUME" });
                    }
                  });
              }}
              dispatch={dispatch}
              onClear={() => setBanner(null)}
            />
          ) : null}
          {session.state === "error" && session.error ? <p className="text-sm text-red-300">{session.error.message}</p> : null}
        </div>
        <div className="min-h-0 min-w-0 flex-1">
          <FretboardGrid
            strings={profile.strings}
            coverage={state.coverage}
            currentKey={slot?.key}
            onSelect={(key) => void selectCell(key)}
            onInspect={(key) => void openInspect(key)}
          />
        </div>
      </div>
      {inspect ? (
        <div className="absolute inset-x-0 bottom-0 z-30 max-h-[50%] space-y-2 overflow-auto border-t border-zinc-700 bg-zinc-900 p-3">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-medium">Cell {inspect.key}</h2>
            <button type="button" className={ghostButtonClass} onClick={() => setInspect(null)}>
              Close
            </button>
          </div>
          {inspect.plucks.length === 0 ? <p className="text-sm text-zinc-400">No plucks stored.</p> : null}
          <ul className="space-y-2 text-sm">
            {inspect.plucks.map((pluck) => (
              <li key={pluck.id} className="flex flex-wrap items-center justify-between gap-2">
                <span>
                  {pluck.intensity} · {pluckStatus(pluck)} · peak{" "}
                  {pluck.quality.peak.toFixed(2)} · SNR {pluck.quality.snrDb.toFixed(1)} dB ·{" "}
                  {pluck.quality.sustainMs.toFixed(0)} ms
                  {pluck.quality.centsErr !== null ? ` · ${pluck.quality.centsErr.toFixed(0)} cents` : ""}
                  {pluck.needsRecapture ? " · needs recapture" : ""}
                </span>
                <button type="button" className={dangerButtonClass} onClick={() => void deleteInspected(pluck)}>
                  Delete
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}

function FixtureGrid({
  onSelect,
  onInspect,
}: {
  onSelect: (key: string) => void;
  onInspect: (key: string) => void;
}) {
  const fixture = fixtureCoverage();
  const counts = progress(fixture.coverage);
  return (
    <div className="fixed inset-0 z-20 flex flex-col bg-zinc-950 p-3 text-white landscape:flex-row landscape:gap-3">
      <CapturePrompt
        slot={fixture.current}
        noteLabel="C3"
        hz={130.8}
        phase="listening"
        slotsDone={counts.slotsDone}
        slotsTotal={counts.slotsTotal}
        activeMs={125000}
      />
      <div className="min-h-0 min-w-0 flex-1">
        <FretboardGrid
          strings={defaultProfileStrings()}
          coverage={fixture.coverage}
          currentKey={fixture.current.key}
          onSelect={onSelect}
          onInspect={onInspect}
        />
      </div>
    </div>
  );
}

function pluckStatus(pluck: PluckRecord): string {
  if (pluck.accepted && pluck.flagged) return "accepted (override)";
  if (pluck.accepted) return "accepted";
  if (pluck.flagged) return "flagged";
  return "stored";
}

function Banner({
  banner,
  profile,
  repo,
  sessionStart,
  dispatch,
  onClear,
}: {
  banner: { kind: "quota" | "device" | "error"; message: string };
  profile: ProfileRecord;
  repo: ProfileRepository;
  sessionStart: () => void;
  dispatch: (event: { type: "RESUME" }) => void;
  onClear: () => void;
}) {
  return (
    <div className="space-y-2 rounded-lg border border-amber-800 bg-amber-950/60 p-3 text-sm text-amber-100">
      <p>{banner.message}</p>
      <div className="flex flex-wrap gap-2">
        {banner.kind === "quota" ? (
          <button
            type="button"
            className={ghostButtonClass}
            onClick={() => {
              void repo.deleteStoredAudio(profile.id).then(() => {
                onClear();
                dispatch({ type: "RESUME" });
              });
            }}
          >
            Delete stored audio
          </button>
        ) : null}
        {banner.kind === "device" ? (
          <button type="button" className={ghostButtonClass} onClick={sessionStart}>
            Reconnect
          </button>
        ) : null}
        {banner.kind === "error" ? (
          <>
            <button type="button" className={ghostButtonClass} onClick={sessionStart}>
              Reconnect
            </button>
            <button type="button" className={ghostButtonClass} onClick={onClear}>
              Dismiss
            </button>
          </>
        ) : null}
      </div>
    </div>
  );
}
