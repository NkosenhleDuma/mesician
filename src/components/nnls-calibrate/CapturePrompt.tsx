"use client";

import { reasonTexts } from "./reasonText";
import type { LoopPhase, Slot, WizardState } from "@/lib/audio-detection/calibration/wizard-state";

export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${seconds.toString().padStart(2, "0")}`;
}

function SustainSparkline({ envelope }: { envelope: number[] }) {
  if (envelope.length < 2) return null;
  const width = 160;
  const height = 36;
  const max = Math.max(...envelope, 1e-6);
  const path = envelope
    .map((value, index) => {
      const x = (index / (envelope.length - 1)) * width;
      const y = height - (value / max) * (height - 2) - 1;
      return `${index === 0 ? "M" : "L"}${x.toFixed(1)} ${y.toFixed(1)}`;
    })
    .join(" ");
  return (
    <svg viewBox={`0 0 ${width} ${height}`} className="h-9 w-40 text-emerald-300" aria-hidden="true">
      <path d={path} fill="none" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  );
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
  audioRunning = true,
}: {
  slot?: Slot;
  noteLabel: string;
  hz: number | null;
  phase: LoopPhase;
  last?: WizardState["last"];
  slotsDone: number;
  slotsTotal: number;
  activeMs: number;
  audioRunning?: boolean;
}) {
  const [string, fret] = slot ? slot.key.split(":") : ["–", "–"];
  const intensity = slot ? slot.intensity.toUpperCase() : "—";
  let status = "Listening";
  if (phase === "feedback" && last?.verdict === "accept" && last.reasons.length > 0) {
    status = `✓ Accepted (override) — ${reasonTexts(last.reasons)}`;
  } else if (phase === "feedback" && last?.verdict === "accept") status = "✓ Accepted";
  else if (last?.verdict === "reject" && phase !== "paused") {
    status = `✗ ${reasonTexts(last.reasons)}. Pluck again, or keep this take.`;
  } else if (last?.verdict === "flag" && (phase === "listening" || phase === "arming")) {
    status = `Flagged — ${reasonTexts(last.reasons)}. Pluck again, or accept it.`;
  } else if (!audioRunning) status = "Start audio to capture this cell.";
  else if (phase === "paused") status = "Paused";
  else if (phase === "feedback") status = "Checking";
  const gauge =
    last?.gauge &&
    slot &&
    last.slot.key === slot.key &&
    last.slot.intensity === slot.intensity &&
    (phase === "feedback" || last.verdict === "flag")
      ? last.gauge
      : null;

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
      {gauge ? (
        <div className="flex flex-wrap items-center gap-3 text-sm text-zinc-300">
          <SustainSparkline envelope={gauge.envelope} />
          <p>
            Rings {(gauge.sustainMs / 1000).toFixed(2)} s · sustain RMS {gauge.sustainRms.toFixed(3)}
          </p>
        </div>
      ) : null}
      <p className="text-sm text-zinc-400">
        {slotsDone} / {slotsTotal} · {formatElapsed(activeMs)}
      </p>
    </div>
  );
}
