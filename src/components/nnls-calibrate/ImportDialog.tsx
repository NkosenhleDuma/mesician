"use client";

import type { ImportPreview } from "@/lib/audio-detection/profiles/import";
import { ghostButtonClass, primaryButtonClass } from "./ui";

export function ImportDialog({
  preview,
  error,
  busy,
  onImport,
  onCopy,
  onClose,
}: {
  preview: ImportPreview | null;
  error: string | null;
  busy: boolean;
  onImport: () => void;
  onCopy: () => void;
  onClose: () => void;
}) {
  const incompatible = preview ? !preview.compatible : false;
  const hasAudio = (preview?.counts.audio ?? 0) > 0;
  return (
    <div className="fixed inset-0 z-30 flex items-end justify-center bg-black/60 p-4 sm:items-center">
      <div className="w-full max-w-lg space-y-3 rounded-xl border border-zinc-700 bg-zinc-900 p-4 text-sm text-zinc-200">
        <h2 className="text-lg font-medium text-white">Import profile</h2>
        {error ? <p className="text-red-300">{error}</p> : null}
        {preview ? (
          <div className="space-y-1">
            <p>{preview.file.profile.name}</p>
            <p>
              {preview.counts.plucks} plucks · {preview.counts.audio} audio clips · K {preview.counts.K}
            </p>
            <p>{(preview.sizeBytes / (1024 * 1024)).toFixed(1)} MB</p>
            <p>{preview.compatible ? "Compatible with this build." : "Incompatible feature fingerprint."}</p>
            {preview.idConflict ? <p>A profile with this id is already stored.</p> : null}
            {incompatible && hasAudio ? (
              <p>Audio is included. After import, use Rebuild from audio.</p>
            ) : null}
          </div>
        ) : null}
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className={primaryButtonClass}
            disabled={busy || !preview || preview.idConflict}
            onClick={onImport}
          >
            Import
          </button>
          <button type="button" className={ghostButtonClass} disabled={busy || !preview} onClick={onCopy}>
            Import as copy
          </button>
          <button type="button" className={ghostButtonClass} onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
