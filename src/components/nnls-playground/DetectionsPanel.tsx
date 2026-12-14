"use client";

import { useEffect, useState } from "react";
import type { CompactPosition, DetectorEvent, FrameSummary } from "@/lib/audio-detection/detector/detector";
import { medianEnvelopesByPosition } from "@/lib/audio-detection/nnls/sustain-display";
import { noteName } from "@/lib/audio-detection/shared/tuning";
import type { DetectorNote } from "@/lib/audio-detection/shared/types";
import { SCORE_CAPTION } from "@/lib/detection/display-score";
import {
  displayScoreForNote,
  formatChordEvent,
  noteNamesById,
  openDetectorNotes,
  toSoundingNote,
} from "@/lib/detection/sounding";
import { useDisplayScore } from "@/components/detection/useDisplayScore";
import { DetectionReadout } from "@/components/detection/DetectionReadout";
import { fmt } from "./colors";
import { usePlayground } from "./context";
import { Panel } from "./Panel";
import { useThrottledFrame } from "./useThrottledFrame";

function recentRms(frames: readonly FrameSummary[], selectedFrame: number | undefined, live: boolean): number[] {
  let end = frames.length;
  if (!live && selectedFrame !== undefined) {
    const index = frames.findIndex((frame) => frame.frameIndex === selectedFrame);
    if (index >= 0) end = index + 1;
  }
  return frames.slice(Math.max(0, end - 24), end).map((frame) => frame.rms);
}

export function DetectionsPanel() {
  const api = usePlayground();
  const [threshold] = useDisplayScore();
  const [envelopes, setEnvelopes] = useState<Map<string, Float32Array>>(() => new Map());
  const [tick, setTick] = useState(0);
  useThrottledFrame(12, () => {
    const run = api.state.runState;
    if (run !== "live" && run !== "recording" && run !== "replay") return;
    setTick((value) => value + 1);
  }, [api.state.mode, api.state.runState]);
  void tick;

  const profileId = api.profile?.id;
  useEffect(() => {
    if (!profileId) {
      setEnvelopes(new Map());
      return;
    }
    let cancelled = false;
    void api.repo.listPlucks(profileId).then((plucks) => {
      if (!cancelled) setEnvelopes(medianEnvelopesByPosition(plucks));
    }).catch(() => {
      if (!cancelled) setEnvelopes(new Map());
    });
    return () => {
      cancelled = true;
    };
  }, [api.repo, profileId]);

  const summary = api.displayedSummary();
  const events = api.state.mode === "trace" ? (api.trace?.events ?? []) : api.events.list();
  const frames = api.state.mode === "trace" ? (api.trace?.summaries ?? []) : api.ring.frames();
  const rms = recentRms(frames, api.state.selectedFrame, api.state.mode !== "trace");
  const nowMs = summary?.timeMs ?? 0;
  const named = noteNamesById(events);
  const open = openDetectorNotes(events);
  const sounding = open.map((note) =>
    toSoundingNote({
      ...note,
      score: displayScoreForNote(note, nowMs, rms, envelopes),
    }),
  );
  const visiblePositions = (summary?.positions ?? []).filter(
    (position) => positionDisplayScore(position, open, nowMs, rms, envelopes) >= threshold,
  );
  const visiblePitches = (summary?.pitches ?? []).filter((pitch) => pitch.pitchScore >= threshold);
  const recent = events.slice(-40).reverse();

  return (
    <Panel title="Detections">
      <DetectionReadout notes={sounding} caption={SCORE_CAPTION.nnls} />
      <div className="mt-3 max-h-64 overflow-auto">
        <table className="w-full text-left text-xs text-zinc-300">
          <thead className="text-zinc-500">
            <tr>
              <th>Key</th><th>Act</th><th>rel</th><th>Score</th><th>Margin</th><th>State</th>
            </tr>
          </thead>
          <tbody>
            {visiblePositions.map((position) => (
              <tr
                key={position.key}
                className={api.state.selectedCell === position.key ? "bg-zinc-800" : ""}
                onClick={() => api.dispatch({ type: "setSelectedCell", selectedCell: position.key })}
              >
                <td>{position.key}</td>
                <td>{fmt(position.activation, 2)}</td>
                <td>{fmt(position.rel, 2)}</td>
                <td>{fmt(position.score, 2)}</td>
                <td>{fmt(position.margin, 2)}</td>
                <td>{position.state}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {summary && visiblePositions.length === 0 ? <p className="text-xs text-zinc-500">No positions at this confidence.</p> : null}
      </div>
      <h3 className="mt-3 text-xs font-medium text-zinc-400">Pitch hypotheses</h3>
      <ul className="max-h-24 overflow-auto text-xs text-zinc-300">
        {visiblePitches.map((pitch) => (
          <li key={`${pitch.midi}-${pitch.pitchScore}`}>
            {noteName(pitch.midi)} {fmt(pitch.pitchScore, 2)} · {pitch.positions.join(", ") || "unresolved"}
            {pitch.resolved ? ` → ${pitch.resolved}` : ""}
          </li>
        ))}
        {summary && visiblePitches.length === 0 ? <li className="text-zinc-500">None</li> : null}
      </ul>
      <h3 className="mt-3 text-xs font-medium text-zinc-400">Events</h3>
      <ul className="max-h-40 overflow-auto text-xs text-zinc-300">
        {recent.map((event, index) => (
          <li key={`${index}-${eventLabel(event, named)}`}>
            {event.type === "chord"
              ? formatChordEvent(event.chord, named)
              : event.type === "detector_discontinuity"
                ? `discontinuity ${event.reason} ${event.timeMs.toFixed(0)} ms`
                : `${event.type} ${noteName(event.note.pitchMidi)} ${event.note.startMs.toFixed(0)} ms · ${event.note.position ? `${event.note.position.string}:${event.note.position.fret}` : "no position"} · ${event.note.positionStatus}`}
          </li>
        ))}
        {recent.length === 0 ? <li className="text-zinc-500">No events yet.</li> : null}
      </ul>
    </Panel>
  );
}

function eventLabel(event: DetectorEvent, notes: ReadonlyMap<string, DetectorNote>): string {
  if (event.type === "chord") return formatChordEvent(event.chord, notes);
  if (event.type === "detector_discontinuity") return `discontinuity:${event.reason}`;
  return `${event.type}:${event.note.id}`;
}

function positionDisplayScore(
  position: CompactPosition,
  open: readonly DetectorNote[],
  nowMs: number,
  rms: number[],
  envelopes: ReadonlyMap<string, Float32Array>,
): number {
  const note = open.find((item) => item.position && `${item.position.string}:${item.position.fret}` === position.key);
  if (!note) return position.score;
  return displayScoreForNote(
    {
      matchScore: position.score,
      startMs: note.startMs,
      sustainShare: position.sustainShare ?? note.sustainShare,
      position: note.position,
    },
    nowMs,
    rms,
    envelopes,
  );
}
