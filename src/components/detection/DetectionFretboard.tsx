"use client";

import type { MutableRefObject } from "react";
import { useEffect, useState } from "react";
import type { SoundingNote } from "@/lib/detection/sounding";

export type FretboardMark = {
  string: number;
  fret: number;
};

const STRING_LABELS = ["E", "A", "D", "G", "B", "e"] as const;

/** Low E at the top, nut on the left. Open strings sit on the nut. */
export function DetectionFretboard({ marks }: { marks: readonly FretboardMark[] }) {
  const frets = Math.max(12, ...marks.map((mark) => mark.fret), 0);
  const width = 320;
  const height = 104;
  const top = 10;
  const bottom = 18;
  const nutX = 28;
  const right = 8;
  const stringGap = (height - top - bottom) / 5;
  const fretW = (width - nutX - right) / frets;

  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      className="h-24 w-full max-w-md text-zinc-500"
      role="img"
      aria-label={marks.length === 0 ? "No verified frets" : "Detected fret positions"}
    >
      {STRING_LABELS.map((label, index) => {
        const y = top + index * stringGap;
        return (
          <text key={label + index} x="2" y={y + 3} className="fill-zinc-500" fontSize="8">
            {label}
          </text>
        );
      })}
      <line x1={nutX} y1={top} x2={nutX} y2={top + 5 * stringGap} stroke="currentColor" strokeWidth="3" />
      {Array.from({ length: frets }, (_, index) => {
        const x = nutX + (index + 1) * fretW;
        return (
          <line
            key={index}
            x1={x}
            y1={top}
            x2={x}
            y2={top + 5 * stringGap}
            stroke="currentColor"
            strokeWidth="1"
            opacity="0.55"
          />
        );
      })}
      {Array.from({ length: 6 }, (_, index) => {
        const y = top + index * stringGap;
        const stringNumber = 6 - index;
        return (
          <line
            key={stringNumber}
            x1={nutX}
            y1={y}
            x2={width - right}
            y2={y}
            stroke="currentColor"
            strokeWidth={stringNumber >= 4 ? 1.6 : 1}
          />
        );
      })}
      {marks.map((mark, index) => {
        if (mark.string < 1 || mark.string > 6 || mark.fret < 0) return null;
        const y = top + (6 - mark.string) * stringGap;
        const x = mark.fret === 0 ? nutX : nutX + (mark.fret - 0.5) * fretW;
        return <circle key={`${mark.string}-${mark.fret}-${index}`} cx={x} cy={y} r="4.5" className="fill-emerald-400" />;
      })}
    </svg>
  );
}

/** Polls sounding notes and draws the verified frets. */
export function LiveDetectionFretboard({
  readRef,
}: {
  readRef: MutableRefObject<() => SoundingNote[]>;
}) {
  const [marks, setMarks] = useState<FretboardMark[]>([]);
  useEffect(() => {
    const pull = () => {
      const next = readRef.current().flatMap((note) =>
        note.position ? [{ string: note.position.string, fret: note.position.fret }] : [],
      );
      setMarks(next);
    };
    pull();
    const id = window.setInterval(pull, 100);
    return () => window.clearInterval(id);
  }, [readRef]);
  return <DetectionFretboard marks={marks} />;
}
