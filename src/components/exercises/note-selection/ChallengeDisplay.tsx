"use client";

import { getDifficulty } from "@/lib/exercises/note-selection/config";
import type { DifficultyId } from "@/lib/exercises/note-selection/types";

export type ChallengeDisplayProps = {
  displayName: string;
  modeLabel: string;
  stringNumber?: number;
  regionName?: string;
  challengeRemainingMs: number;
  difficulty: DifficultyId;
  feedback: "correct" | "incorrect" | "timeout" | null;
  /** Dead gap: no target, no ring. */
  blank?: boolean;
  /** Ring drains across the scoring window. */
  showRing?: boolean;
};

const RING_R = 46;
const RING_C = 2 * Math.PI * RING_R;

export function ChallengeDisplay({
  displayName,
  modeLabel,
  stringNumber,
  regionName,
  challengeRemainingMs,
  difficulty,
  feedback,
  blank = false,
  showRing = false,
}: ChallengeDisplayProps) {
  const answerWindowMs = getDifficulty(difficulty).answerWindowMs;
  const ratio = Math.max(0, Math.min(1, challengeRemainingMs / answerWindowMs));

  const feedbackClass =
    feedback === "correct"
      ? "text-emerald-400"
      : feedback === "incorrect"
        ? "text-red-400"
        : feedback === "timeout"
          ? "text-amber-400"
          : "text-white";

  if (blank) {
    return <div className="h-[13.75rem]" aria-hidden="true" />;
  }

  const note = feedback === "timeout" ? "Timeout" : displayName;

  return (
    <div className="text-center space-y-3">
      <div className="text-xs uppercase tracking-widest text-zinc-500">Find</div>
      <div className="relative mx-auto flex h-40 w-40 items-center justify-center">
        {showRing ? (
          <svg
            className="absolute inset-0 h-full w-full -rotate-90"
            viewBox="0 0 100 100"
            aria-hidden="true"
          >
            <circle cx="50" cy="50" r={RING_R} fill="none" stroke="currentColor" strokeWidth="3" className="text-zinc-800" />
            <circle
              cx="50"
              cy="50"
              r={RING_R}
              fill="none"
              stroke="currentColor"
              strokeWidth="3"
              strokeLinecap="round"
              className="text-sky-400"
              strokeDasharray={RING_C}
              strokeDashoffset={RING_C * (1 - ratio)}
            />
          </svg>
        ) : null}
        <div className={`text-5xl sm:text-6xl font-bold tracking-tight ${feedbackClass}`}>{note}</div>
      </div>
      <div className="text-sm text-zinc-400">
        {modeLabel}
        {stringNumber != null && ` · String ${stringNumber}`}
        {regionName && ` · ${regionName}`}
      </div>
    </div>
  );
}
