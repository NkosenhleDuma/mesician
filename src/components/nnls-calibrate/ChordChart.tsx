"use client";

import { chartWindow } from "@/lib/audio-detection/calibration/chord-catalogue";

const TOP_TO_BOTTOM = ["e", "B", "G", "D", "A", "E"] as const;

/** High e at the top. Muted strings are an x, open strings an o, fretted notes a dot. */
export function ChordChart({ frets, label }: { frets: readonly (number | "x")[]; label: string }) {
  const frame = chartWindow(frets);
  const width = 168;
  const height = 148;
  const left = 36;
  const right = 10;
  const top = 18;
  const bottom = 10;
  const stringGap = (height - top - bottom) / 5;
  const fretW = (width - left - right) / frame.span;
  const gridRight = left + frame.span * fretW;
  const yOf = (stringFromLow: number) => top + (TOP_TO_BOTTOM.length - 1 - stringFromLow) * stringGap;

  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      className="h-44 w-44 shrink-0 text-zinc-400"
      role="img"
      aria-label={`${label}, frets ${frets.join(" ")}`}
    >
      {TOP_TO_BOTTOM.map((name, fromTop) => {
        const y = top + fromTop * stringGap;
        return (
          <text key={`name-${name}`} x="2" y={y + 3} className="fill-zinc-500" fontSize="9">
            {name}
          </text>
        );
      })}
      {!frame.showNut ? (
        <text x={left} y="12" className="fill-zinc-300" fontSize="10">
          {frame.firstFret}
        </text>
      ) : null}
      {frame.showNut ? (
        <line x1={left} y1={top} x2={left} y2={top + 5 * stringGap} stroke="currentColor" strokeWidth="3" />
      ) : (
        <line x1={left} y1={top} x2={left} y2={top + 5 * stringGap} stroke="currentColor" strokeWidth="1" />
      )}
      {Array.from({ length: frame.span }, (_, index) => {
        const x = left + (index + 1) * fretW;
        return <line key={index} x1={x} y1={top} x2={x} y2={top + 5 * stringGap} stroke="currentColor" strokeWidth="1" />;
      })}
      {TOP_TO_BOTTOM.map((name, fromTop) => {
        const y = top + fromTop * stringGap;
        return <line key={`string-${name}`} x1={left} y1={y} x2={gridRight} y2={y} stroke="currentColor" strokeWidth={fromTop >= 3 ? 1.4 : 1} />;
      })}
      {frets.map((fret, index) => {
        const y = yOf(index);
        if (fret === "x") {
          return (
            <text key={`x-${index}`} x={left - 14} y={y + 3} className="fill-zinc-300" fontSize="10" textAnchor="middle">
              x
            </text>
          );
        }
        if (fret === 0) {
          return <circle key={`o-${index}`} cx={left - 14} cy={y} r="4" fill="none" stroke="currentColor" strokeWidth="1.4" />;
        }
        const x = left + (fret - frame.firstFret + 0.5) * fretW;
        return <circle key={`f-${index}`} cx={x} cy={y} r="5" className="fill-emerald-400" />;
      })}
    </svg>
  );
}
