"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { ProfileManager } from "@/components/nnls-calibrate/ProfileManager";
import { fieldClass, ghostButtonClass, primaryButtonClass } from "@/components/nnls-calibrate/ui";
import type { ProfileRecord } from "@/lib/audio-detection/profiles/schema";
import { usePlayground } from "./context";

export function ProfileBar() {
  const api = usePlayground();
  const router = useRouter();
  const [profiles, setProfiles] = useState<ProfileRecord[]>([]);
  const { state, profile, dictionary } = api;
  const importRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let cancelled = false;
    void api.repo.listProfiles().then((rows) => {
      if (!cancelled) setProfiles(rows);
    });
    return () => {
      cancelled = true;
    };
  }, [api.repo, state.profilesOpen, state.profileId]);

  const blockers = state.status?.strictBlockers.join(", ") || "Strict mode is on.";

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-end gap-3">
        <label className="min-w-48 flex-1 text-xs text-zinc-400">
          Profile
          <select
            className={`${fieldClass} mt-1`}
            value={state.profileId ?? ""}
            onChange={(event) => void api.selectProfile(event.target.value)}
          >
            <option value="">Select a profile</option>
            {profiles.map((row) => (
              <option key={row.id} value={row.id}>
                {row.name} ({row.status})
              </option>
            ))}
          </select>
        </label>
        <label className="min-w-48 flex-1 text-xs text-zinc-400">
          Detector
          <select
            className={`${fieldClass} mt-1`}
            value={state.detectorProfileId}
            onChange={(event) => void api.selectDetectorProfile(event.target.value)}
          >
            {api.detectorProfiles.map((row) => (
              <option key={row.id} value={row.id}>
                {row.name}
                {row.builtin ? "" : ` r${row.revision}`}
              </option>
            ))}
          </select>
        </label>
        <button type="button" className={ghostButtonClass} onClick={() => void api.duplicateDetectorProfile()}>
          Duplicate
        </button>
        <button type="button" className={primaryButtonClass} onClick={() => void api.saveDetectorProfile()}>
          {state.detectorDirty ? "Save" : "Saved"}
        </button>
        <button type="button" className={ghostButtonClass} disabled={!state.detectorDirty} onClick={() => api.revertDetector()}>
          Revert
        </button>
        <button type="button" className={ghostButtonClass} onClick={() => void api.saveDetectorAs()}>
          Save as
        </button>
        <button type="button" className={ghostButtonClass} onClick={() => void api.renameDetectorProfile()}>
          Rename
        </button>
        <button type="button" className={ghostButtonClass} onClick={() => void api.resetDetectorProfile()}>
          Reset
        </button>
        <button type="button" className={ghostButtonClass} onClick={() => void api.exportDetectorProfile()}>
          Export
        </button>
        <button type="button" className={ghostButtonClass} onClick={() => importRef.current?.click()}>
          Import
        </button>
        <button type="button" className={ghostButtonClass} onClick={() => void api.deleteDetectorProfile()}>
          Delete
        </button>
        <input
          ref={importRef}
          type="file"
          accept="application/json,.json"
          className="hidden"
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            if (!file) return;
            void file.text().then((json) => api.importDetectorProfile(json));
          }}
        />
        <label className="flex min-h-11 items-center gap-2 text-sm text-zinc-200">
          <input
            type="checkbox"
            checked={state.compareBasicPitch}
            onChange={(event) => void api.setBasicPitchEnabled(event.target.checked)}
          />
          Basic Pitch
        </label>
        <button type="button" className={ghostButtonClass} onClick={() => api.dispatch({ type: "patch", patch: { profilesOpen: !state.profilesOpen } })}>
          Profiles
        </button>
        <button type="button" className={ghostButtonClass} disabled={!profile} onClick={() => void api.skipRefresh()}>
          Skip refresh
        </button>
        <Link className={ghostButtonClass} href="/dev/detector/nnls/calibrate">
          Calibrate
        </Link>
        <Link className={ghostButtonClass} href={`/dev/detector/nnls/refresh${profile ? `?profile=${profile.id}` : ""}`}>
          Refresh
        </Link>
      </div>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="text-zinc-400">{profile?.name ?? "No profile"}</span>
        <span className="text-zinc-500">{dictionary ? `${dictionary.K} columns · ${dictionary.positionKeys.length} positions` : "No dictionary"}</span>
        <span
          title={blockers}
          className={`rounded px-2 py-1 ${state.status?.strict ? "bg-emerald-950 text-emerald-200" : "bg-amber-950 text-amber-100"}`}
        >
          {state.status?.strict ? "Strict" : "Not strict"}
        </span>
        {state.status?.unrefreshed ? <span className="rounded bg-zinc-800 px-2 py-1 text-zinc-200">Unrefreshed</span> : null}
        {state.status?.backend ? <span className="text-zinc-500">Solver {state.status.backend}</span> : null}
        {state.detectorDirty ? <span className="rounded bg-amber-950 px-2 py-1 text-amber-100">Unsaved detector</span> : null}
      </div>
      {state.profilesOpen ? (
        <div className="rounded-xl border border-zinc-800 bg-zinc-950 p-3">
          <div className="mb-3 flex justify-end">
            <button type="button" className={primaryButtonClass} onClick={() => api.dispatch({ type: "patch", patch: { profilesOpen: false } })}>
              Close
            </button>
          </div>
          <ProfileManager repo={api.repo} onCreate={() => router.push("/dev/detector/nnls/calibrate")} />
        </div>
      ) : null}
    </div>
  );
}
