"use client";

import { useMemo } from "react";
import { envelope } from "@/components/nnls-playground/envelope";

const RATE = 22050;

/** Captured take, with the onset and the stable window marked. */
export function TakeWaveform({
  pcm,
  onsetSample,
  stableStartMs,
  stableEndMs,
}: {
  pcm: Int16Array;
  onsetSample: number;
  stableStartMs: number;
  stableEndMs: number;
}) {
  const drawn = useMemo(() => envelope(pcm, 180), [pcm]);
  const width = 360;
  const height = 72;
  const durationMs = pcm.length > 0 ? (pcm.length / RATE) * 1000 : 0;
  const place = (ms: number) => (durationMs > 0 ? Math.min(width, Math.max(0, (ms / durationMs) * width)) : 0);
  const start = place(stableStartMs);
  const end = place(stableEndMs);
  const onset = pcm.length > 0 ? Math.min(width, Math.max(0, (onsetSample / pcm.length) * width)) : 0;
  let peak = 1;
  for (let index = 0; index < drawn.max.length; index++) {
    peak = Math.max(peak, Math.abs(drawn.min[index] ?? 0), Math.abs(drawn.max[index] ?? 0));
  }
  const mid = height / 2;
  const scale = peak;

  return (
    <div className="space-y-1">
      <svg viewBox={`0 0 ${width} ${height}`} className="h-20 w-full rounded bg-zinc-950 text-emerald-300" role="img" aria-label="Captured waveform">
        <rect x={start} y="0" width={Math.max(0, end - start)} height={height} className="fill-emerald-900/70" />
        {Array.from(drawn.max, (high, index) => {
          const low = drawn.min[index] ?? 0;
          const x = (index / drawn.max.length) * width;
          const bar = width / drawn.max.length;
          const y1 = mid - (high / scale) * (mid - 4);
          const y2 = mid - (low / scale) * (mid - 4);
          return <line key={index} x1={x + bar / 2} x2={x + bar / 2} y1={y1} y2={y2} stroke="currentColor" strokeWidth={Math.max(1, bar * 0.7)} />;
        })}
        <line x1={onset} x2={onset} y1="0" y2={height} className="stroke-amber-300" strokeWidth="1.5" />
      </svg>
      <p className="text-xs text-zinc-400">
        Captured {(durationMs / 1000).toFixed(2)} s. The shaded region is the stable window. The amber line is the onset.
      </p>
    </div>
  );
}
