"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { recomputeNoise } from "@/lib/audio-detection/profiles/rebuild";
import type { ProfileRepository } from "@/lib/audio-detection/profiles/repository";
import type { ProfileRecord } from "@/lib/audio-detection/profiles/schema";
import type { BuildReport } from "@/lib/audio-detection/calibration/template-builder";
import { DEFAULT_CALIBRATION_CONFIG, DEFAULT_DETECTOR_CONFIG, DEFAULT_FEATURE_CONFIG } from "@/lib/audio-detection/shared/config";
import { featureFingerprint } from "@/lib/audio-detection/shared/fingerprint";
import type { CellCoverage } from "@/lib/audio-detection/profiles/status";
import type { NnlsWorkerClient } from "@/lib/audio-detection/worker/nnls-worker-client";
import { formatElapsed } from "./CapturePrompt";
import { ghostButtonClass, primaryButtonClass } from "./ui";

export function CoverageSummary({
  profile,
  coverage,
  activeMs,
  client,
  repo,
  audioRunning,
  onStartAudio,
  onSelect,
  onBack,
  onProfile,
}: {
  profile: ProfileRecord;
  coverage: Map<string, CellCoverage>;
  activeMs: number;
  client: NnlsWorkerClient | null;
  repo: ProfileRepository;
  audioRunning: boolean;
  onStartAudio: () => void;
  onSelect: (key: string) => void;
  onBack: () => void;
  onProfile: (profile: ProfileRecord) => void;
}) {
  const [building, setBuilding] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [report, setReport] = useState<BuildReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const counts = useMemo(() => {
    const tally = { complete: 0, partial: 0, flagged: 0, skipped: 0, empty: 0 };
    for (const cell of coverage.values()) tally[cell.state] += 1;
    return tally;
  }, [coverage]);
  const missing = [...coverage.values()].filter((cell) => cell.state === "empty" || cell.state === "partial");
  const flagged = [...coverage.values()].filter((cell) => cell.state === "flagged");
  const minutes = Math.max(1, Math.round(activeMs / 60000));

  const build = async () => {
    if (!client) {
      setError("Audio worker is not ready.");
      return;
    }
    setBuilding(true);
    setError(null);
    setReport(null);
    try {
      await client.init({ config: DEFAULT_DETECTOR_CONFIG });
      const plucks = await repo.listPlucks(profile.id);
      let floor = profile.noiseFloor ?? null;
      let rms = profile.noiseRms ?? 0;
      let frames: Float32Array | null = null;
      let n = 0;
      const stored = await repo.getNoiseAudio(profile.id);
      if (stored) {
        const measured = recomputeNoise(stored.pcm, DEFAULT_FEATURE_CONFIG);
        frames = measured.frames;
        n = measured.n;
        if (!floor) {
          floor = measured.spectrum;
          rms = measured.rms;
        }
      } else if (audioRunning) {
        const measured = await client.measureNoise(2000);
        floor = measured.spectrum;
        rms = measured.rms;
        frames = measured.frames;
        n = measured.n;
        const updated = await repo.updateProfile(profile.id, {
          noiseFloor: floor,
          noiseRms: rms,
          noiseFeatureFingerprint: await featureFingerprint(DEFAULT_FEATURE_CONFIG),
        });
        if (profile.storeAudio && measured.pcm.length > 0) {
          await repo.saveAudio({
            id: crypto.randomUUID(),
            profileId: profile.id,
            pluckId: "noise",
            sampleRate: 22050,
            pcm: measured.pcm,
            onsetIndex: 0,
            sustainEndIndex: measured.pcm.length,
          });
        }
        onProfile(updated);
      }
      const built = await client.buildDictionary(
        {
          profile: { id: profile.id, strings: profile.strings, skippedCells: profile.skippedCells },
          plucks,
          feature: DEFAULT_FEATURE_CONFIG,
          calibration: DEFAULT_CALIBRATION_CONFIG,
          noise: { floor, rms, frames, n },
        },
        (done, total) => setProgress({ done, total }),
      );
      await repo.saveDictionary(built.dictionary);
      const updated = await repo.getProfile(profile.id);
      if (updated) onProfile(updated);
      setReport(built.report);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBuilding(false);
    }
  };

  return (
    <div className="space-y-4">
      <h2 className="text-xl font-medium text-white">Coverage</h2>
      <p className="text-sm text-zinc-300">
        Calibrated in {activeMs >= 60000 ? `${minutes} min` : formatElapsed(activeMs)} · active time {formatElapsed(activeMs)}
      </p>
      <dl className="grid grid-cols-2 gap-2 text-sm text-zinc-200 sm:grid-cols-5">
        <div>Complete {counts.complete}</div>
        <div>Partial {counts.partial}</div>
        <div>Flagged {counts.flagged}</div>
        <div>Skipped {counts.skipped}</div>
        <div>Empty {counts.empty}</div>
      </dl>
      <p className="text-sm text-zinc-400">
        Status: <span className="text-white">{profile.status}</span>. A draft profile works in the playground, with a
        draft badge. Strict mode needs ready.
      </p>
      <CellList title="Missing" cells={missing} onSelect={onSelect} />
      <CellList title="Flagged" cells={flagged} onSelect={onSelect} />
      <div className="flex flex-wrap gap-2">
        <button type="button" className={primaryButtonClass} disabled={building || !client} onClick={() => void build()}>
          {building ? "Building…" : "Build dictionary"}
        </button>
        <button type="button" className={ghostButtonClass} onClick={onBack}>
          Back to grid
        </button>
        <Link href={`/dev/detector/nnls?profile=${profile.id}`} className={ghostButtonClass}>
          Playground
        </Link>
        {profile.status === "ready" && profile.dictionaryId ? (
          <Link href={`/dev/detector/nnls/calibrate?profile=${profile.id}&chord=1`} className={ghostButtonClass}>
            Chord calibration only
          </Link>
        ) : null}
      </div>
      {progress && building ? (
        <div className="space-y-1">
          <div className="h-2 overflow-hidden rounded bg-zinc-800">
            <div
              className="h-full bg-emerald-500"
              style={{ width: `${progress.total > 0 ? (progress.done / progress.total) * 100 : 0}%` }}
            />
          </div>
          <p className="text-sm text-zinc-400">
            {progress.done} / {progress.total}
          </p>
        </div>
      ) : null}
      {error ? <p className="text-sm text-red-300">{error}</p> : null}
      {!audioRunning && !profile.noiseFloor ? (
        <div className="space-y-2">
          <p className="text-sm text-amber-300">No stored silence. Start audio and the build will measure 2 s of noise.</p>
          <button type="button" className={ghostButtonClass} onClick={onStartAudio}>
            Start audio
          </button>
        </div>
      ) : null}
      {report ? (
        <div className="space-y-1 rounded-lg border border-zinc-800 p-3 text-sm text-zinc-200">
          <p>K {report.K}</p>
          <p>Missing columns {report.missing.length}</p>
          <p>Rejected columns {report.rejectedColumns.length}</p>
          <p>Correlated pairs {report.correlatedPairs}</p>
          {report.warnings.length > 0 ? <p>Warnings: {report.warnings.join(", ")}</p> : null}
        </div>
      ) : null}
    </div>
  );
}

function CellList({
  title,
  cells,
  onSelect,
}: {
  title: string;
  cells: CellCoverage[];
  onSelect: (key: string) => void;
}) {
  if (cells.length === 0) return null;
  return (
    <div className="space-y-2">
      <h3 className="text-sm font-medium text-zinc-300">{title}</h3>
      <ul className="flex flex-wrap gap-2">
        {cells.map((cell) => (
          <li key={cell.key}>
            <button type="button" className={ghostButtonClass} onClick={() => onSelect(cell.key)}>
              {cell.key} · Capture now
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
