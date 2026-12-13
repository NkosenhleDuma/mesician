"use client";

import { useState } from "react";
import { noteName } from "@/lib/audio-detection/shared/tuning";
import { fmt } from "./colors";
import { usePlayground } from "./context";
import { Panel } from "./Panel";
import { useThrottledFrame } from "./useThrottledFrame";

export function DetectionsPanel() {
  const api = usePlayground();
  const [tick, setTick] = useState(0);
  useThrottledFrame(12, () => {
    const run = api.state.runState;
    if (run !== "live" && run !== "recording" && run !== "replay") return;
    setTick((value) => value + 1);
  }, [api.state.mode, api.state.runState]);
  void tick;
  const summary = api.displayedSummary();
  const events = api.state.mode === "trace" ? (api.trace?.events ?? []) : api.events.list();
  const recent = events.slice(-40).reverse();

  return (
    <Panel title="Detections">
      <div className="max-h-64 overflow-auto">
        <table className="w-full text-left text-xs text-zinc-300">
          <thead className="text-zinc-500">
            <tr>
              <th>Key</th><th>Act</th><th>rel</th><th>Score</th><th>Margin</th><th>State</th>
            </tr>
          </thead>
          <tbody>
            {summary?.positions.map((position) => (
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
        {summary && summary.positions.length === 0 ? <p className="text-xs text-zinc-500">No positions above the inspection threshold.</p> : null}
      </div>
      <h3 className="mt-3 text-xs font-medium text-zinc-400">Pitch hypotheses</h3>
      <ul className="max-h-24 overflow-auto text-xs text-zinc-300">
        {summary?.pitches.map((pitch) => (
          <li key={`${pitch.midi}-${pitch.pitchScore}`}>
            {noteName(pitch.midi)} {fmt(pitch.pitchScore, 2)} · {pitch.positions.join(", ") || "unresolved"}
            {pitch.resolved ? ` → ${pitch.resolved}` : ""}
          </li>
        ))}
        {summary && summary.pitches.length === 0 ? <li className="text-zinc-500">None</li> : null}
      </ul>
      <h3 className="mt-3 text-xs font-medium text-zinc-400">Events</h3>
      <ul className="max-h-40 overflow-auto text-xs text-zinc-300">
        {recent.map((event, index) => (
          <li key={`${index}-${event.type}`}>
            {event.type === "chord"
              ? `chord ${event.chord.startMs.toFixed(0)} ms · ${event.chord.noteIds.length} notes`
              : `${event.type} ${noteName(event.note.pitchMidi)} ${event.note.startMs.toFixed(0)} ms · ${event.note.position ? `${event.note.position.string}:${event.note.position.fret}` : "no position"} · ${event.note.positionStatus}`}
          </li>
        ))}
        {recent.length === 0 ? <li className="text-zinc-500">No events yet.</li> : null}
      </ul>
    </Panel>
  );
}
