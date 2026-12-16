"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { commitImport, previewImport, type ImportPreview } from "@/lib/audio-detection/profiles/import";
import { exportProfile } from "@/lib/audio-detection/profiles/export";
import { estimateProfileBytes, getStorageEstimate, requestPersistentStorage } from "@/lib/audio-detection/profiles/persistence";
import { rebuildProfile } from "@/lib/audio-detection/profiles/rebuild";
import type { ProfileRepository } from "@/lib/audio-detection/profiles/repository";
import type { ProfileRecord } from "@/lib/audio-detection/profiles/schema";
import { computeCoverage } from "@/lib/audio-detection/profiles/status";
import { DEFAULT_CALIBRATION_CONFIG, DEFAULT_DETECTOR_CONFIG, DEFAULT_FEATURE_CONFIG } from "@/lib/audio-detection/shared/config";
import { featureFingerprint } from "@/lib/audio-detection/shared/fingerprint";
import { NnlsWorkerClient } from "@/lib/audio-detection/worker/nnls-worker-client";
import { ImportDialog } from "./ImportDialog";
import { dangerButtonClass, fieldClass, ghostButtonClass, primaryButtonClass } from "./ui";

type Row = { profile: ProfileRecord; complete: number; total: number };

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function cellCount(profile: ProfileRecord): number {
  return profile.strings.reduce((sum, row) => sum + row.maxFret + 1, 0);
}

function badge(status: ProfileRecord["status"]): string {
  if (status === "ready") return "bg-emerald-900 text-emerald-200";
  if (status === "incompatible") return "bg-amber-900 text-amber-100";
  return "bg-zinc-800 text-zinc-200";
}

export function ProfileManager({
  repo,
  onCreate,
}: {
  repo: ProfileRepository;
  onCreate: () => void;
}) {
  const router = useRouter();
  const [rows, setRows] = useState<Row[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [storage, setStorage] = useState<{ usage: number; quota: number } | null>(null);
  const [persist, setPersist] = useState<"granted" | "denied" | "unsupported" | null>(null);
  const [renameId, setRenameId] = useState<string | null>(null);
  const [rename, setRename] = useState("");
  const [confirmDelete, setConfirmDelete] = useState<ProfileRecord | null>(null);
  const [exportId, setExportId] = useState<string | null>(null);
  const [includePlucks, setIncludePlucks] = useState(true);
  const [includeAudio, setIncludeAudio] = useState(false);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [rebuildNote, setRebuildNote] = useState<string | null>(null);

  const reload = async () => {
    const profiles = await repo.listProfiles();
    const next: Row[] = [];
    for (const profile of profiles) {
      const plucks = await repo.listPlucks(profile.id);
      const coverage = computeCoverage(profile, plucks);
      const complete = [...coverage.values()].filter((cell) => cell.state === "complete").length;
      next.push({ profile, complete, total: coverage.size });
    }
    setRows(next);
    setStorage(await getStorageEstimate());
  };

  useEffect(() => {
    let alive = true;
    void requestPersistentStorage().then((state) => {
      if (alive) setPersist(state);
    });
    void reload().catch((err: unknown) => {
      if (alive) setError(err instanceof Error ? err.message : String(err));
    });
    return () => {
      alive = false;
    };
    // The repository identity is stable for the page.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repo]);

  const openProfile = (id: string, edit = false) => {
    const query = edit ? `?profile=${id}&edit=1` : `?profile=${id}`;
    router.push(`/dev/detector/nnls/calibrate${query}`);
  };

  const run = async (task: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await task();
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-xl font-medium text-white">Profiles</h1>
        <button type="button" className={primaryButtonClass} onClick={onCreate}>
          New profile
        </button>
      </div>
      <p className="text-sm text-zinc-400">
        Storage {storage ? `${formatBytes(storage.usage)} of ${formatBytes(storage.quota)}` : "unavailable"} · persistence{" "}
        {persist ?? "…"}
      </p>
      <label className={ghostButtonClass}>
        Import
        <input
          className="sr-only"
          type="file"
          accept="application/json,.json"
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            if (!file) return;
            setImportOpen(true);
            setPreview(null);
            setImportError(null);
            void (async () => {
              try {
                const fingerprint = await featureFingerprint(DEFAULT_FEATURE_CONFIG);
                const next = await previewImport(file, repo, fingerprint);
                setPreview(next);
              } catch (err) {
                setImportError(err instanceof Error ? err.message : String(err));
              }
            })();
          }}
        />
      </label>
      {error ? <p className="text-sm text-red-300">{error}</p> : null}
      {rebuildNote ? <p className="text-sm text-amber-200">{rebuildNote}</p> : null}
      <ul className="space-y-3">
        {rows.map(({ profile, complete, total }) => (
          <li key={profile.id} className="space-y-2 rounded-xl border border-zinc-800 p-3">
            <div className="flex flex-wrap items-center gap-2">
              {renameId === profile.id ? (
                <form
                  className="flex flex-wrap gap-2"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void run(async () => {
                      await repo.renameProfile(profile.id, rename.trim() || profile.name);
                      setRenameId(null);
                    });
                  }}
                >
                  <input className={fieldClass} value={rename} onChange={(event) => setRename(event.target.value)} />
                  <button type="submit" className={primaryButtonClass}>
                    Save
                  </button>
                </form>
              ) : (
                <h2 className="text-base font-medium text-white">{profile.name}</h2>
              )}
              <span className={`rounded px-2 py-0.5 text-xs ${badge(profile.status)}`}>{profile.status}</span>
            </div>
            <p className="text-sm text-zinc-400">
              {complete} / {total} cells · updated {new Date(profile.updatedAt).toLocaleString()} · estimate{" "}
              {formatBytes(estimateProfileBytes(cellCount(profile), 3, profile.storeAudio))}
            </p>
            <div className="flex flex-wrap gap-2">
              <button type="button" className={primaryButtonClass} onClick={() => openProfile(profile.id)}>
                Open
              </button>
              {profile.status === "ready" && profile.dictionaryId ? (
                <button
                  type="button"
                  className={ghostButtonClass}
                  onClick={() => router.push(`/dev/detector/nnls/calibrate?profile=${profile.id}&chord=1`)}
                >
                  Chord calibration only
                </button>
              ) : null}
              <button type="button" className={ghostButtonClass} onClick={() => openProfile(profile.id, true)}>
                Edit setup
              </button>
              <button
                type="button"
                className={ghostButtonClass}
                onClick={() => {
                  setRenameId(profile.id);
                  setRename(profile.name);
                }}
              >
                Rename
              </button>
              <button
                type="button"
                className={ghostButtonClass}
                disabled={busy}
                onClick={() => void run(() => repo.duplicateProfile(profile.id).then(() => undefined))}
              >
                Duplicate
              </button>
              <button type="button" className={ghostButtonClass} onClick={() => setExportId(profile.id)}>
                Export
              </button>
              <button
                type="button"
                className={ghostButtonClass}
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    await repo.deleteStoredAudio(profile.id);
                  })
                }
              >
                Delete stored audio
              </button>
              {profile.status === "incompatible" ? (
                <button
                  type="button"
                  className={ghostButtonClass}
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      const worker = new NnlsWorkerClient();
                      try {
                        await worker.init({ config: DEFAULT_DETECTOR_CONFIG });
                        const result = await rebuildProfile(
                          repo,
                          worker,
                          profile.id,
                          DEFAULT_FEATURE_CONFIG,
                          DEFAULT_CALIBRATION_CONFIG,
                          (stage, done, total) => {
                            setRebuildNote(`${stage === "extract" ? "Extracting" : "Building"} ${done} / ${total}`);
                          },
                        );
                        setRebuildNote(
                          result.needsRecapture.length > 0
                            ? `Rebuild finished. Recapture ${result.needsRecapture.join(", ")}.`
                            : "Rebuild finished.",
                        );
                      } finally {
                        worker.dispose();
                      }
                    })
                  }
                >
                  Rebuild from audio
                </button>
              ) : null}
              <button type="button" className={dangerButtonClass} onClick={() => setConfirmDelete(profile)}>
                Delete
              </button>
            </div>
            {exportId === profile.id ? (
              <form
                className="space-y-2 rounded-lg bg-zinc-950 p-3"
                onSubmit={(event) => {
                  event.preventDefault();
                  void run(async () => {
                    const blob = await exportProfile(repo, profile.id, { includePlucks, includeAudio });
                    const url = URL.createObjectURL(blob);
                    const link = document.createElement("a");
                    link.href = url;
                    link.download = `${profile.name.replace(/[^\w.-]+/g, "_")}.mesician-profile.json`;
                    link.click();
                    URL.revokeObjectURL(url);
                    setExportId(null);
                  });
                }}
              >
                <label className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={includePlucks} onChange={(event) => setIncludePlucks(event.target.checked)} />
                  Include pluck features
                </label>
                <label className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={includeAudio} onChange={(event) => setIncludeAudio(event.target.checked)} />
                  Include raw audio
                </label>
                <button type="submit" className={primaryButtonClass} disabled={busy}>
                  Download
                </button>
              </form>
            ) : null}
            {confirmDelete?.id === profile.id ? (
              <div className="space-y-2 rounded-lg bg-zinc-950 p-3 text-sm">
                <p>
                  Delete {profile.name}? This removes its plucks, stored audio, dictionaries, and refresh sessions.
                </p>
                <div className="flex gap-2">
                  <button
                    type="button"
                    className={dangerButtonClass}
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        await repo.deleteProfile(profile.id);
                        setConfirmDelete(null);
                      })
                    }
                  >
                    Delete profile
                  </button>
                  <button type="button" className={ghostButtonClass} onClick={() => setConfirmDelete(null)}>
                    Cancel
                  </button>
                </div>
              </div>
            ) : null}
          </li>
        ))}
      </ul>
      {rows.length === 0 ? <p className="text-sm text-zinc-500">No profiles yet.</p> : null}
      {importOpen ? (
        <ImportDialog
          preview={preview}
          error={importError}
          busy={busy}
          onClose={() => setImportOpen(false)}
          onImport={() => {
            if (!preview) return;
            void run(async () => {
              await commitImport(preview, repo, { asCopy: false });
              setImportOpen(false);
            });
          }}
          onCopy={() => {
            if (!preview) return;
            void run(async () => {
              await commitImport(preview, repo, { asCopy: true });
              setImportOpen(false);
            });
          }}
        />
      ) : null}
    </div>
  );
}
