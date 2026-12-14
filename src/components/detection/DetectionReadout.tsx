"use client";

import type { MutableRefObject } from "react";
import { useEffect, useState } from "react";
import Link from "next/link";
import { isNnlsPlaygroundEnabled } from "@/lib/audio-detection/shared/flags";
import { noteName } from "@/lib/audio-detection/shared/tuning";
import { formatSoundingNote, possibleChordFromMidis, type SoundingNote } from "@/lib/detection/sounding";
import { useDisplayScore } from "./useDisplayScore";

export function DisplayScoreSlider({
  value,
  onChange,
  caption,
}: {
  value: number;
  onChange: (value: number) => void;
  caption: string;
}) {
  return (
    <label className="flex min-w-0 flex-1 flex-col gap-1 text-xs text-zinc-400">
      <span className="flex items-center justify-between gap-3">
        <span>Confidence</span>
        <span className="font-mono text-zinc-200">{value.toFixed(2)}</span>
      </span>
      <input
        type="range"
        min={0}
        max={1}
        step={0.05}
        value={value}
        aria-label="Confidence threshold"
        onChange={(event) => onChange(Number(event.target.value))}
        className="w-full accent-emerald-500"
      />
      <span className="text-[11px] leading-snug text-zinc-500">{caption}</span>
    </label>
  );
}

export function DetectionReadout({
  notes,
  caption,
  notice,
}: {
  notes: readonly SoundingNote[];
  caption: string;
  notice?: string | null;
}) {
  const [threshold, setThreshold] = useDisplayScore();
  const visible = notes.filter((note) => note.score >= threshold);
  const reading = possibleChordFromMidis(visible.map((note) => note.pitchMidi));
  const calibrate = isNnlsPlaygroundEnabled();

  return (
    <div className="space-y-2 rounded-lg border border-zinc-800 bg-zinc-950/70 px-3 py-2">
      <DisplayScoreSlider value={threshold} onChange={setThreshold} caption={caption} />
      <p className="text-sm text-zinc-100">
        <span className="text-zinc-500">Notes </span>
        {visible.length === 0
          ? "—"
          : visible.map((note) => formatSoundingNote(note)).join(" · ")}
      </p>
      <p className="text-sm text-zinc-100">
        <span className="text-zinc-500">Possible chord </span>
        {reading.primary ?? "—"}
        {reading.others.length > 0 ? (
          <span className="text-zinc-400"> · also {reading.others.slice(0, 3).join(", ")}</span>
        ) : null}
      </p>
      {visible.length === 1 && visible[0] ? (
        <p className="text-[11px] text-zinc-500">{noteName(Math.round(visible[0].pitchMidi))} alone is not a chord.</p>
      ) : null}
      {notice ? (
        <p className="text-xs text-amber-200/90">
          {notice}{" "}
          <Link href="/settings" className="underline hover:text-amber-100">
            Settings
          </Link>
          {calibrate ? (
            <>
              {" "}
              ·{" "}
              <Link href="/dev/detector/nnls/calibrate" className="underline hover:text-amber-100">
                Calibrate
              </Link>
            </>
          ) : null}
        </p>
      ) : null}
    </div>
  );
}

/** Polls a ref so a live detector can update notes without rendering the parent every frame. */
export function LiveDetectionStrip({
  readRef,
  caption,
  notice,
}: {
  readRef: MutableRefObject<() => SoundingNote[]>;
  caption: string;
  notice?: string | null;
}) {
  const [notes, setNotes] = useState<SoundingNote[]>([]);
  useEffect(() => {
    const pull = () => setNotes(readRef.current());
    pull();
    const id = window.setInterval(pull, 100);
    return () => window.clearInterval(id);
  }, [readRef]);
  return <DetectionReadout notes={notes} caption={caption} notice={notice} />;
}
