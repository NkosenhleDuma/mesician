"use client";

import { useRef, type MouseEvent } from "react";
import type { CellKey } from "@/lib/audio-detection/profiles/schema";
import { noteName, parsePositionKey } from "@/lib/audio-detection/shared/tuning";
import { prepareCanvas, timedDraw } from "./canvas";
import { usePlayground } from "./context";
import { clamp01, heatmapScale } from "./heatmap";
import { Panel } from "./Panel";
import { activeNotesAt } from "./store";
import { useThrottledFrame } from "./useThrottledFrame";

function summaryEvidence(evidence: Array<"silent" | "unresolved" | "selected"> | undefined): string {
  if (!evidence) return "";
  const parts: string[] = [];
  for (let string = 6; string >= 1; string--) {
    const state = evidence[string];
    if (state) parts.push(`${string} ${state}`);
  }
  return parts.length > 0 ? ` String evidence: ${parts.join(", ")}.` : "";
}

function heatColor(t: number): string {
  const clamped = clamp01(t);
  const r = Math.round(24 + clamped * (52 - 24));
  const g = Math.round(24 + clamped * (211 - 24));
  const b = Math.round(27 + clamped * (153 - 27));
  return `rgb(${r} ${g} ${b})`;
}

export function FretHeatmap() {
  const api = usePlayground();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const scaleRef = useRef({ value: 1, at: 0, token: "" });
  const { state, profile, dictionary } = api;

  useThrottledFrame(12, () => {
    const canvas = canvasRef.current;
    if (!canvas || !profile || !dictionary) return;
    const ctx = prepareCanvas(canvas);
    if (!ctx) return;
    timedDraw(api.drawMeter, "heatmap", () => {
      const summary = api.displayedSummary();
      const strings = [...profile.strings].sort((a, b) => a.string - b.string);
      const maxFret = Math.max(0, ...profile.strings.map((row) => row.maxFret));
      const cols = maxFret + 1;
      const rows = strings.length || 1;
      const width = canvas.clientWidth || 320;
      const height = canvas.clientHeight || 220;
      const labelW = 36;
      const labelH = 18;
      const cellW = (width - labelW) / cols;
      const cellH = (height - labelH) / rows;
      ctx.clearRect(0, 0, width, height);
      ctx.fillStyle = "#09090b";
      ctx.fillRect(0, 0, width, height);
      const known = new Set(dictionary.positionKeys);
      const missing = new Set(dictionary.missingPositions);
      const byKey = new Map(summary?.positions.map((position) => [position.key, position]) ?? []);
      const events = state.mode === "trace" ? (api.trace?.events ?? []) : api.events.list();
      const confirmed = new Set(summary ? activeNotesAt(events, summary.timeMs).map((note) => note.key) : []);
      let scale = scaleRef.current.value;
      if (state.heatmap.scale === "absolute") {
        const now = performance.now();
        const token = state.mode === "trace" ? api.trace?.traceKey ?? "" : "live";
        if (state.mode === "trace" && api.trace) {
          if (scaleRef.current.token !== token) {
            scale = heatmapScale(api.trace.positionActivations);
            scaleRef.current = { value: scale, at: now, token };
          }
        } else if (scaleRef.current.token !== token || now - scaleRef.current.at > 5000) {
          scale = heatmapScale(api.ring.activationSnapshot());
          scaleRef.current = { value: scale, at: now, token };
        }
      }
      ctx.font = "11px ui-sans-serif, system-ui, sans-serif";
      ctx.textBaseline = "middle";
      strings.forEach((row, rowIndex) => {
        const y = labelH + rowIndex * cellH;
        ctx.fillStyle = "#a1a1aa";
        ctx.textAlign = "right";
        ctx.fillText(String(row.string), labelW - 6, y + cellH / 2);
        for (let fret = 0; fret <= maxFret; fret++) {
          const key = `${row.string}:${fret}` as CellKey;
          const x = labelW + fret * cellW;
          const absent = !known.has(key) || missing.has(key) || fret > row.maxFret;
          const position = byKey.get(key);
          const index = dictionary.positionKeys.indexOf(key);
          let activation = 0;
          if (index >= 0 && summary) {
            if (state.heatmap.source === "raw") {
              if (state.mode === "trace" && api.trace && api.trace.P > 0) {
                const local = api.trace.summaries.findIndex((frame) => frame.frameIndex === summary.frameIndex);
                if (local >= 0) activation = api.trace.positionActivations[local * api.trace.P + index] ?? 0;
              } else {
                activation = api.ring.activationsAt(summary.frameIndex)?.[index] ?? 0;
              }
            } else {
              activation = summary.refitActivations?.[index] ?? 0;
            }
          }
          const tracked = summary?.tracked?.find((item) => item.string === row.string && item.fret === fret);
          const filteredOut =
            state.heatmap.layer === "filtered" &&
            !confirmed.has(key) &&
            position?.state !== "candidate" &&
            position?.state !== "ambiguous" &&
            position?.state !== "confirmed";
          const amount =
            state.heatmap.scale === "score"
              ? clamp01(position?.score ?? 0)
              : state.heatmap.scale === "relative"
                ? clamp01(position?.rel ?? 0)
                : clamp01(scale > 0 ? activation / scale : 0);
          ctx.fillStyle = absent || filteredOut ? "#18181b" : heatColor(amount);
          ctx.fillRect(x + 1, y + 1, Math.max(1, cellW - 2), Math.max(1, cellH - 2));
          if (absent) {
            ctx.strokeStyle = "#3f3f46";
            ctx.beginPath();
            ctx.moveTo(x + 2, y + cellH - 2);
            ctx.lineTo(x + cellW - 2, y + 2);
            ctx.stroke();
          }
          if (state.heatmap.source === "tracked" && tracked && tracked.phase !== "idle") {
            ctx.setLineDash(tracked.provisional || tracked.phase === "pending" ? [3, 2] : []);
            ctx.strokeStyle = tracked.provisional ? "#fbbf24" : tracked.phase === "releasing" ? "#fb923c" : "#34d399";
            ctx.lineWidth = 2;
            ctx.strokeRect(x + 2, y + 2, cellW - 4, cellH - 4);
            ctx.setLineDash([]);
          } else if (confirmed.has(key)) {
            ctx.strokeStyle = "#34d399";
            ctx.lineWidth = 2;
            ctx.strokeRect(x + 2, y + 2, cellW - 4, cellH - 4);
            ctx.fillStyle = "#d1fae5";
            ctx.textAlign = "center";
            ctx.fillText(noteName(row.openMidi + fret), x + cellW / 2, y + cellH / 2);
          } else if (position?.state === "ambiguous") {
            ctx.setLineDash([3, 2]);
            ctx.strokeStyle = "#fb923c";
            ctx.strokeRect(x + 2, y + 2, cellW - 4, cellH - 4);
            ctx.setLineDash([]);
          } else if (position?.state === "rejected") {
            ctx.strokeStyle = "#f87171";
            ctx.lineWidth = 1;
            ctx.strokeRect(x + 2, y + 2, cellW - 4, cellH - 4);
          }
          if (state.selectedCell === key) {
            ctx.strokeStyle = "#ffffff";
            ctx.lineWidth = 2;
            ctx.strokeRect(x + 1, y + 1, cellW - 2, cellH - 2);
          }
          ctx.lineWidth = 1;
        }
      });
      ctx.fillStyle = "#a1a1aa";
      ctx.textAlign = "center";
      for (let fret = 0; fret <= maxFret; fret++) {
        if (cols > 16 && fret % 2 !== 0) continue;
        ctx.fillText(String(fret), labelW + fret * cellW + cellW / 2, 9);
      }
    });
  }, [state.heatmap, state.mode, state.selectedCell, profile, dictionary, api.trace]);

  const onClick = (event: MouseEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas || !profile) return;
    const rect = canvas.getBoundingClientRect();
    const strings = [...profile.strings].sort((a, b) => a.string - b.string);
    const maxFret = Math.max(0, ...profile.strings.map((row) => row.maxFret));
    const labelW = 36;
    const labelH = 18;
    const cellW = (rect.width - labelW) / (maxFret + 1);
    const cellH = (rect.height - labelH) / Math.max(1, strings.length);
    const fret = Math.floor((event.clientX - rect.left - labelW) / cellW);
    const row = Math.floor((event.clientY - rect.top - labelH) / cellH);
    if (fret < 0 || row < 0 || row >= strings.length) return;
    const key = `${strings[row].string}:${fret}`;
    try {
      parsePositionKey(key);
    } catch {
      return;
    }
    api.dispatch({ type: "setSelectedCell", selectedCell: key });
  };

  return (
    <Panel
      title="Fret heatmap"
      extra={
        <div className="flex gap-2 text-xs text-zinc-300">
          <button type="button" className={state.heatmap.scale === "absolute" ? "text-white" : ""} onClick={() => api.dispatch({ type: "setHeatmap", heatmap: { scale: "absolute" } })}>
            Absolute
          </button>
          <button type="button" className={state.heatmap.scale === "relative" ? "text-white" : ""} onClick={() => { scaleRef.current.at = 0; api.dispatch({ type: "setHeatmap", heatmap: { scale: "relative" } }); }}>
            Relative
          </button>
          <button type="button" className={state.heatmap.scale === "score" ? "text-white" : ""} onClick={() => api.dispatch({ type: "setHeatmap", heatmap: { scale: "score" } })}>
            Score
          </button>
          <button type="button" className={state.heatmap.layer === "raw" ? "text-white" : ""} onClick={() => api.dispatch({ type: "setHeatmap", heatmap: { layer: "raw" } })}>
            Raw
          </button>
          <button type="button" className={state.heatmap.layer === "filtered" ? "text-white" : ""} onClick={() => api.dispatch({ type: "setHeatmap", heatmap: { layer: "filtered" } })}>
            Filtered
          </button>
          <button type="button" className={state.heatmap.source === "raw" ? "text-white" : ""} onClick={() => api.dispatch({ type: "setHeatmap", heatmap: { source: "raw" } })}>
            Raw z
          </button>
          <button type="button" className={state.heatmap.source === "refit" ? "text-white" : ""} onClick={() => api.dispatch({ type: "setHeatmap", heatmap: { source: "refit" } })}>
            Refit
          </button>
          <button type="button" className={state.heatmap.source === "tracked" ? "text-white" : ""} onClick={() => api.dispatch({ type: "setHeatmap", heatmap: { source: "tracked" } })}>
            Tracked
          </button>
        </div>
      }
    >
      <canvas ref={canvasRef} className="h-56 w-full" onClick={onClick} />
      <p className="mt-1 text-xs text-zinc-500">
        {state.heatmap.scale === "score"
          ? "Heuristic match score, from 0 to 1."
          : state.heatmap.scale === "relative"
            ? `Relative to ||b||. relRef ${state.config.decoder.relRef}.`
            : "Absolute activation, scaled by the 99th percentile."}{" "}
        Raw and refit share the raw-activation scale. Tracked outlines are green when verified, amber when held or provisional, and orange while releasing. Ambiguous cells stay dashed.
        {summaryEvidence(api.displayedSummary()?.stringEvidence)}
      </p>
    </Panel>
  );
}
