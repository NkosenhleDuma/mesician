"use client";

import { reasonTexts } from "./reasonText";
import type { LoopPhase, Slot } from "@/lib/audio-detection/calibration/wizard-state";

export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${seconds.toString().padStart(2, "0")}`;
}

export function CapturePrompt({
  slot,
  noteLabel,
  hz,
  phase,
  last,
  slotsDone,
  slotsTotal,
  activeMs,
}: {
  slot?: Slot;
  noteLabel: string;
  hz: number | null;
  phase: LoopPhase;
  last?: { verdict: "accept" | "flag" | "reject"; reasons: string[] };
  slotsDone: number;
  slotsTotal: number;
  activeMs: number;
}) {
  const [string, fret] = slot ? slot.key.split(":") : ["–", "–"];
  const intensity = slot ? slot.intensity.toUpperCase() : "—";
  let status = "Listening";
  if (phase === "paused") status = "Paused";
  else if (phase === "feedback" && last?.verdict === "accept") status = "✓ Accepted";
  else if (phase === "feedback" && last?.verdict === "reject") status = `✗ ${reasonTexts(last.reasons)}`;
  else if (last?.verdict === "flag" && (phase === "listening" || phase === "arming")) {
    status = `Flagged — ${reasonTexts(last.reasons)}. Pluck again, or accept it.`;
  } else if (phase === "feedback") status = "Checking";

  return (
    <div className="space-y-2">
      <p className="text-4xl font-semibold leading-none tracking-tight text-white sm:text-5xl">
        String {string} · Fret {fret} · {intensity}
      </p>
      <p className="text-lg text-zinc-300">
        {noteLabel}
        {hz !== null ? ` · ${hz.toFixed(1)} Hz` : ""}
      </p>
      <p className="min-h-11 text-base text-emerald-300">{status}</p>
      <p className="text-sm text-zinc-400">
        {slotsDone} / {slotsTotal} · {formatElapsed(activeMs)}
      </p>
    </div>
  );
}
