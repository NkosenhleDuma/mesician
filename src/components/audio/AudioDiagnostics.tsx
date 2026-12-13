"use client";

import { useState } from "react";

export type AudioDiagnosticsSnapshot = {
  secureContext: boolean;
  ctxState?: AudioContextState;
  ctxSampleRate?: number;
  baseLatency?: number;
  trackLabel?: string;
  trackSettings?: MediaTrackSettings;
  inputWarnings: string[];
  workletMessages?: number;
  lastRms?: number;
  bpStatus?: string;
  bpStage?: string | null;
  bpBackend?: string | null;
  detectorStatus?: string;
  lastError?: string | null;
  userAgent: string;
};

function cell(value: unknown): string {
  if (value == null || value === "") return "—";
  if (typeof value === "number") {
    return Number.isInteger(value) ? String(value) : value.toFixed(4);
  }
  if (typeof value === "boolean") return value ? "true" : "false";
  return String(value);
}

export function AudioDiagnostics({
  snapshot,
  onCopy,
}: {
  snapshot: AudioDiagnosticsSnapshot;
  onCopy?: () => void;
}) {
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(JSON.stringify(snapshot, null, 2));
      setCopied(true);
      onCopy?.();
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      /* clipboard can be denied; the panel is still readable */
    }
  };

  const rows: [string, string][] = [
    ["secureContext", cell(snapshot.secureContext)],
    ["ctxState", cell(snapshot.ctxState)],
    ["ctxSampleRate", cell(snapshot.ctxSampleRate)],
    ["baseLatency", cell(snapshot.baseLatency)],
    ["trackLabel", cell(snapshot.trackLabel)],
    ["trackSettings", snapshot.trackSettings ? JSON.stringify(snapshot.trackSettings) : "—"],
    ["inputWarnings", snapshot.inputWarnings.length > 0 ? snapshot.inputWarnings.join("; ") : "—"],
    ["workletMessages", cell(snapshot.workletMessages)],
    ["lastRms", cell(snapshot.lastRms)],
    ["bpStatus", cell(snapshot.bpStatus)],
    ["bpStage", cell(snapshot.bpStage)],
    ["bpBackend", cell(snapshot.bpBackend)],
    ["detectorStatus", cell(snapshot.detectorStatus)],
    ["lastError", cell(snapshot.lastError)],
    ["userAgent", cell(snapshot.userAgent)],
  ];

  return (
    <section className="rounded-lg border border-zinc-800 bg-zinc-950/60 p-3 text-xs text-zinc-300">
      <div className="mb-2 flex items-center justify-between gap-3">
        <h2 className="font-medium text-zinc-200">Audio diagnostics</h2>
        <button
          type="button"
          onClick={() => void copy()}
          className="rounded-md border border-zinc-700 px-2 py-1 text-zinc-300 hover:border-zinc-500 hover:text-white"
        >
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <dl className="space-y-1 font-mono">
        {rows.map(([key, value]) => (
          <div key={key} className="grid grid-cols-[9.5rem_1fr] gap-2">
            <dt className="text-zinc-500">{key}</dt>
            <dd className="break-all text-zinc-200">{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
