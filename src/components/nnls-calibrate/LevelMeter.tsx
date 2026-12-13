"use client";

import type { MeterReading } from "@/lib/audio-detection/capture/pcm-stream-capture";

function dbLabel(amplitude: number): string {
  if (!(amplitude > 0)) return "-∞";
  return (20 * Math.log10(amplitude)).toFixed(1);
}

function dbRatio(amplitude: number): number {
  if (!(amplitude > 0)) return 0;
  const db = 20 * Math.log10(amplitude);
  return Math.min(1, Math.max(0, (db + 60) / 60));
}

/** Peak and RMS in dBFS after software gain. The clip light stays on the raw input. */
export function LevelMeter({ meter, gain }: { meter: MeterReading | null; gain: number }) {
  const scaledPeak = (meter?.peak ?? 0) * gain;
  const scaledRms = (meter?.rms ?? 0) * gain;
  const rmsDb = scaledRms > 0 ? 20 * Math.log10(scaledRms) : -120;
  const inBand = rmsDb >= -30 && rmsDb <= -6;
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between text-xs text-zinc-400">
        <span>
          Peak {dbLabel(scaledPeak)} dBFS · RMS {dbLabel(scaledRms)} dBFS
        </span>
        <span className={meter?.clipped ? "text-red-400" : "text-zinc-500"}>{meter?.clipped ? "Clipping" : "No clip"}</span>
      </div>
      <div className="relative h-3 overflow-hidden rounded bg-zinc-800">
        <div
          className="absolute inset-y-0 bg-emerald-950/80"
          style={{ left: `${((-30 + 60) / 60) * 100}%`, width: `${(((-6 + 60) - (-30 + 60)) / 60) * 100}%` }}
        />
        <div
          className={`absolute inset-y-0 left-0 ${inBand ? "bg-emerald-500" : "bg-amber-500"}`}
          style={{ width: `${dbRatio(scaledRms) * 100}%` }}
        />
      </div>
      <p className="text-xs text-zinc-500">Target band on plucks: −30…−6 dBFS. The green region is that band.</p>
    </div>
  );
}
