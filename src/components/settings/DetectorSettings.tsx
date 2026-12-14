"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { fieldClass } from "@/components/nnls-calibrate/ui";
import { isNnlsPlaygroundEnabled } from "@/lib/audio-detection/shared/flags";
import { createProfileRepository } from "@/lib/audio-detection/profiles/repository";
import type { ProfileRecord } from "@/lib/audio-detection/profiles/schema";
import {
  readDetectorRouting,
  writeDetectorRouting,
  type DetectorRouting,
  type NoteSelectionEngine,
  type PracticeEngine,
} from "@/lib/detection/detector-routing";

export function DetectorSettings() {
  const [routing, setRouting] = useState<DetectorRouting | null>(null);
  const [profiles, setProfiles] = useState<ProfileRecord[]>([]);
  const playground = isNnlsPlaygroundEnabled();

  useEffect(() => {
    setRouting(readDetectorRouting());
    const repo = createProfileRepository();
    void repo.listProfiles().then(setProfiles).catch(() => setProfiles([]));
  }, []);

  if (!routing) return <p className="text-sm text-zinc-400">Loading settings…</p>;

  const update = (patch: Partial<DetectorRouting>) => {
    setRouting(writeDetectorRouting({ ...routing, ...patch }));
  };

  const needsProfile = routing.practice === "nnls" || routing.noteSelection === "nnls";

  return (
    <div className="space-y-8">
      <div>
        <h1 className="text-3xl font-semibold text-white">Settings</h1>
        <p className="mt-2 max-w-2xl text-zinc-400">
          Choose which note detector each activity uses. The choice stays in this browser.
        </p>
      </div>

      <section className="space-y-4 rounded-xl border border-zinc-800 bg-zinc-900/40 p-5">
        <h2 className="text-lg font-medium text-white">Note detection</h2>
        <EngineField
          label="Practice"
          hint="Play-along pitch evidence. Open-string calibration in practice stays on its current check."
          value={routing.practice}
          options={[
            ["basic-pitch", "Basic Pitch"],
            ["nnls", "NNLS"],
          ]}
          onChange={(practice) => update({ practice: practice as PracticeEngine })}
        />
        <EngineField
          label="Note selection"
          hint="The exercise starts on this detector."
          value={routing.noteSelection}
          options={[
            ["yin", "YIN"],
            ["basic-pitch", "Basic Pitch"],
            ["nnls", "NNLS"],
          ]}
          onChange={(noteSelection) => update({ noteSelection: noteSelection as NoteSelectionEngine })}
        />
        <EngineField
          label="Tuner"
          hint="Cents come from the YIN period, not from a fret dictionary."
          value="yin"
          options={[["yin", "YIN"]]}
          disabled
          onChange={() => undefined}
        />
        <EngineField
          label="NNLS playground"
          hint="The playground always runs NNLS."
          value="nnls"
          options={[["nnls", "NNLS"]]}
          disabled
          onChange={() => undefined}
        />

        <label className="block space-y-1 text-sm text-zinc-300">
          <span className="font-medium text-white">NNLS profile</span>
          <select
            className={fieldClass}
            value={routing.nnlsProfileId ?? ""}
            onChange={(event) => update({ nnlsProfileId: event.target.value || null })}
          >
            <option value="">Last calibrated profile</option>
            {profiles.map((profile) => (
              <option key={profile.id} value={profile.id}>
                {profile.name || profile.id} · {profile.status}
              </option>
            ))}
          </select>
          <span className="block text-xs text-zinc-500">
            {needsProfile
              ? "Used when practice or note selection is set to NNLS."
              : "Saved for the next time an activity uses NNLS."}
            {profiles.length === 0 ? " No profiles are stored on this device yet." : ""}
          </span>
        </label>

        {needsProfile && playground ? (
          <p className="text-sm text-zinc-400">
            <Link href="/dev/detector/nnls/calibrate" className="text-sky-400 hover:text-sky-300">
              Calibrate a profile
            </Link>{" "}
            if NNLS has nothing to match against.
          </p>
        ) : null}
      </section>
    </div>
  );
}

function EngineField({
  label,
  hint,
  value,
  options,
  onChange,
  disabled = false,
}: {
  label: string;
  hint: string;
  value: string;
  options: Array<[string, string]>;
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  return (
    <label className="block space-y-1 text-sm text-zinc-300">
      <span className="font-medium text-white">{label}</span>
      <select className={fieldClass} value={value} disabled={disabled} onChange={(event) => onChange(event.target.value)}>
        {options.map(([id, name]) => (
          <option key={id} value={id}>
            {name}
          </option>
        ))}
      </select>
      <span className="block text-xs text-zinc-500">{hint}</span>
    </label>
  );
}
