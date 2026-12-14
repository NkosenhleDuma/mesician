"use client";

import dynamic from "next/dynamic";
import type { AudioDiagnosticsSnapshot } from "@/components/audio/AudioDiagnostics";
import { AudioDiagnostics } from "@/components/audio/AudioDiagnostics";
import { getDifficulty, getRegion } from "@/lib/exercises/note-selection/config";
import { modeLabel } from "@/lib/exercises/note-selection/challenge-generator";
import type { MutableRefObject } from "react";
import { LiveDetectionStrip } from "@/components/detection/DetectionReadout";
import { LiveDetectionFretboard } from "@/components/detection/DetectionFretboard";
import type { SoundingNote } from "@/lib/detection/sounding";
import type { NoteDetectorStatus } from "@/lib/exercises/note-selection/use-note-game";
import type { NoteGameState } from "@/lib/exercises/note-selection/types";
import { ChallengeDisplay } from "./ChallengeDisplay";
import { GameHUD } from "./GameHUD";

const FretboardCanvas = dynamic(
  () => import("./FretboardCanvas").then((m) => m.FretboardCanvas),
  {
    ssr: false,
    loading: () => (
      <div className="w-full h-48 sm:h-56 rounded-lg border border-zinc-800 bg-zinc-950/60" />
    ),
  },
);

export type NoteGamePlayProps = {
  state: NoteGameState;
  onStop: () => void;
  detectorStatus: NoteDetectorStatus;
  detectorNotice?: string | null;
  scoreCaption: string;
  readNotesRef: MutableRefObject<() => SoundingNote[]>;
  onRetryDetector: () => void;
  showDiagnostics?: boolean;
  diagnostics?: AudioDiagnosticsSnapshot;
};

function DetectorStatusPill({
  status,
  onRetry,
}: {
  status: NoteDetectorStatus;
  onRetry: () => void;
}) {
  if (status === "idle") return null;
  if (status === "loading") {
    return (
      <span className="rounded-full border border-sky-800 bg-sky-950/40 px-2 py-0.5 text-xs text-sky-200">
        Loading pitch model…
      </span>
    );
  }
  if (status === "basic-pitch") {
    return (
      <span className="rounded-full border border-emerald-800 bg-emerald-950/40 px-2 py-0.5 text-xs text-emerald-200">
        Detector: Basic Pitch
      </span>
    );
  }
  if (status === "nnls") {
    return (
      <span className="rounded-full border border-emerald-800 bg-emerald-950/40 px-2 py-0.5 text-xs text-emerald-200">
        Detector: NNLS
      </span>
    );
  }
  if (status === "yin") {
    return (
      <span className="rounded-full border border-sky-800 bg-sky-950/40 px-2 py-0.5 text-xs text-sky-200">
        Detector: YIN
      </span>
    );
  }
  if (status === "yin-fallback") {
    return (
      <span className="rounded-full border border-amber-800 bg-amber-950/40 px-2 py-0.5 text-xs text-amber-200">
        Detector: basic (YIN)
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-2 rounded-full border border-red-800 bg-red-950/40 px-2 py-0.5 text-xs text-red-200">
      Detector error
      <button type="button" onClick={onRetry} className="underline hover:text-red-100">
        Retry
      </button>
    </span>
  );
}

export function NoteGamePlay({
  state,
  onStop,
  detectorStatus,
  detectorNotice,
  scoreCaption,
  readNotesRef,
  onRetryDetector,
  showDiagnostics = false,
  diagnostics,
}: NoteGamePlayProps) {
  const challenge = state.currentChallenge;
  const config = state.config;
  if (!config) return null;

  const regionName =
    config.mode === "region" && config.regionId
      ? getRegion(config.regionId).name
      : undefined;

  const difficultyLabel = getDifficulty(config.difficulty).label;
  const showReveal =
    state.feedback === "timeout" ||
    state.feedback === "correct" ||
    state.gameState === "revealing";

  return (
    <div className="space-y-6">
      <GameHUD
        score={state.score}
        streak={state.streak}
        sessionRemainingMs={state.sessionRemainingMs}
      />

      {state.challengeState === "gap" || challenge ? (
        <ChallengeDisplay
          blank={state.challengeState === "gap"}
          showRing={state.challengeState === "waiting"}
          displayName={challenge?.displayName ?? ""}
          modeLabel={challenge ? modeLabel(challenge.mode) : modeLabel(config.mode)}
          stringNumber={challenge?.string}
          regionName={regionName}
          challengeRemainingMs={state.challengeRemainingMs}
          difficulty={config.difficulty}
          feedback={state.feedback}
        />
      ) : null}

      <LiveDetectionStrip readRef={readNotesRef} caption={scoreCaption} notice={detectorNotice} />

      <FretboardCanvas
        fretboardLength={config.fretboardLength}
        mode={config.mode}
        highlightString={challenge?.string}
        regionId={config.regionId}
        revealedPositions={state.revealedPositions}
        showReveal={showReveal}
      />

      <div className="flex flex-wrap items-center justify-between gap-3 text-sm text-zinc-500">
        <span className="flex flex-wrap items-center gap-2">
          <span>
            {difficultyLabel} · {modeLabel(config.mode)} ·{" "}
            {config.accidentalMode === "naturals" ? "Naturals" : "All notes"}
          </span>
          <DetectorStatusPill status={detectorStatus} onRetry={onRetryDetector} />
        </span>
        <button
          type="button"
          onClick={onStop}
          className="rounded-md border border-zinc-700 px-3 py-1.5 text-zinc-300 hover:border-zinc-500 hover:text-white"
        >
          End session
        </button>
      </div>
      {showDiagnostics && detectorStatus === "nnls" ? (
        <section className="space-y-1">
          <h2 className="text-xs font-medium text-zinc-400">NNLS frets</h2>
          <LiveDetectionFretboard readRef={readNotesRef} />
        </section>
      ) : null}
      {showDiagnostics && diagnostics ? <AudioDiagnostics snapshot={diagnostics} /> : null}

      {state.detectorPaused && (
        <div className="rounded-lg border border-amber-900/50 bg-amber-950/20 px-4 py-3 text-sm text-amber-200">
          Detector paused — session timers are frozen.
        </div>
      )}
    </div>
  );
}
