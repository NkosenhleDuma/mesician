"use client";

import { ghostButtonClass, primaryButtonClass } from "./ui";

export function CaptureControls({
  paused,
  canRetake,
  canAcceptFlag,
  canKeepRejected,
  highlightSkip,
  override,
  sound,
  onPause,
  onResume,
  onRetake,
  onSkip,
  onAcceptFlag,
  onKeepRejected,
  onToggleOverride,
  onToggleSound,
  onSummary,
  onInputCheck,
}: {
  paused: boolean;
  canRetake: boolean;
  canAcceptFlag: boolean;
  canKeepRejected: boolean;
  highlightSkip: boolean;
  override: boolean;
  sound: boolean;
  onPause: () => void;
  onResume: () => void;
  onRetake: () => void;
  onSkip: () => void;
  onAcceptFlag: () => void;
  onKeepRejected: () => void;
  onToggleOverride: () => void;
  onToggleSound: () => void;
  onSummary: () => void;
  onInputCheck: () => void;
}) {
  return (
    <div className="flex flex-wrap gap-2">
      {paused ? (
        <button type="button" className={primaryButtonClass} onClick={onResume}>
          Resume
        </button>
      ) : (
        <button type="button" className={ghostButtonClass} onClick={onPause}>
          Pause
        </button>
      )}
      <button type="button" className={ghostButtonClass} onClick={onRetake} disabled={!canRetake}>
        Retake last
      </button>
      <button
        type="button"
        className={`${ghostButtonClass} ${highlightSkip ? "ring-2 ring-amber-400" : ""}`}
        onClick={onSkip}
      >
        Skip cell
      </button>
      <button type="button" className={primaryButtonClass} onClick={onAcceptFlag} disabled={!canAcceptFlag}>
        Accept flagged
      </button>
      <button type="button" className={primaryButtonClass} onClick={onKeepRejected} disabled={!canKeepRejected}>
        Keep this take
      </button>
      <button
        type="button"
        className={`${ghostButtonClass} ${override ? "ring-2 ring-amber-400" : ""}`}
        onClick={onToggleOverride}
      >
        {override ? "Override on" : "Override"}
      </button>
      <button type="button" className={ghostButtonClass} onClick={onToggleSound}>
        Sound {sound ? "on" : "off"}
      </button>
      <button type="button" className={ghostButtonClass} onClick={onSummary}>
        Summary
      </button>
      <button type="button" className={ghostButtonClass} onClick={onInputCheck}>
        Input check
      </button>
    </div>
  );
}
