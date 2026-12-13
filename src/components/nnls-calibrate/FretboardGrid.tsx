"use client";

import { useRef } from "react";
import type { CellCoverage, CellState } from "@/lib/audio-detection/profiles/status";
import type { ProfileString } from "@/lib/audio-detection/shared/types";

const CELL: Record<CellState, string> = {
  empty: "bg-zinc-800",
  partial: "bg-amber-600",
  complete: "bg-emerald-600",
  flagged: "bg-zinc-800 outline outline-2 outline-orange-400",
  skipped: "bg-zinc-700",
};

function acceptedCount(cell: CellCoverage | undefined): number {
  if (!cell) return 0;
  return (["soft", "normal", "hard"] as const).filter((intensity) => cell.slots[intensity] === "accepted").length;
}

export function FretboardGrid({
  strings,
  coverage,
  currentKey,
  onSelect,
  onInspect,
}: {
  strings: ProfileString[];
  coverage: Map<string, CellCoverage>;
  currentKey?: string;
  onSelect: (key: string) => void;
  onInspect: (key: string) => void;
}) {
  const maxFret = strings.reduce((max, row) => Math.max(max, row.maxFret), 0);
  const byString = new Map(strings.map((row) => [row.string, row]));
  const rows = [1, 2, 3, 4, 5, 6] as const;
  const press = useRef<{ key: string; x: number; y: number; timer: number } | null>(null);

  const clearPress = () => {
    if (!press.current) return;
    window.clearTimeout(press.current.timer);
    press.current = null;
  };

  return (
    <div className="h-full overflow-auto">
      <div
        className="inline-grid gap-1 p-1"
        style={{ gridTemplateColumns: `2.5rem repeat(${maxFret + 1}, minmax(28px, 1.75rem))` }}
      >
        <div />
        {Array.from({ length: maxFret + 1 }, (_, fret) => (
          <div key={fret} className="text-center text-[10px] text-zinc-500">
            {fret}
          </div>
        ))}
        {rows.map((string) => {
          const row = byString.get(string);
          return (
            <div key={string} className="contents">
              <div className="sticky left-0 z-10 flex items-center bg-zinc-950 text-xs text-zinc-400">{string}</div>
              {Array.from({ length: maxFret + 1 }, (_, fret) => {
                if (!row || fret > row.maxFret) return <div key={fret} />;
                const key = `${string}:${fret}`;
                const cell = coverage.get(key);
                const state = cell?.state ?? "empty";
                const dots = acceptedCount(cell);
                const current = key === currentKey;
                return (
                  <button
                    key={fret}
                    type="button"
                    aria-label={`String ${string} fret ${fret} ${state}`}
                    className={`relative h-7 min-h-7 w-7 min-w-7 rounded-sm ${CELL[state]} ${current ? "ring-2 ring-white animate-pulse" : ""}`}
                    style={
                      state === "skipped"
                        ? {
                            backgroundImage:
                              "repeating-linear-gradient(45deg, #3f3f46, #3f3f46 2px, #27272a 2px, #27272a 6px)",
                          }
                        : undefined
                    }
                    onPointerDown={(event) => {
                      clearPress();
                      const timer = window.setTimeout(() => {
                        press.current = null;
                        onInspect(key);
                      }, 500);
                      press.current = { key, x: event.clientX, y: event.clientY, timer };
                    }}
                    onPointerMove={(event) => {
                      const active = press.current;
                      if (!active || active.key !== key) return;
                      if (Math.hypot(event.clientX - active.x, event.clientY - active.y) > 8) clearPress();
                    }}
                    onPointerUp={() => {
                      const active = press.current;
                      if (!active || active.key !== key) return;
                      clearPress();
                      onSelect(key);
                    }}
                    onPointerCancel={clearPress}
                    onPointerLeave={clearPress}
                  >
                    {state === "partial" ? (
                      <span className="absolute bottom-0.5 left-0 right-0 text-center text-[9px] leading-none text-amber-100">
                        {"●".repeat(dots)}
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          );
        })}
      </div>
    </div>
  );
}
