"use client";

import { useEffect, useRef, useState } from "react";
import { fieldClass } from "@/components/nnls-calibrate/ui";
import { midiToHz } from "@/lib/audio-detection/shared/tuning";
import { parsePositionKey } from "@/lib/audio-detection/shared/tuning";
import type { FrameDetailMessage } from "@/lib/audio-detection/worker/nnls-worker-client";
import { prepareCanvas, timedDraw } from "./canvas";
import { fmt } from "./colors";
import { usePlayground } from "./context";
import { Panel } from "./Panel";

const HUES = ["#38bdf8", "#a78bfa", "#f472b6", "#facc15", "#fb923c", "#22d3ee"];

type Axis = "log" | "linear";
type Presentation = "linear" | "db";

function yValue(value: number, presentation: Presentation): number {
  if (presentation === "linear") return value;
  const magnitude = Math.max(Math.abs(value), 1e-12);
  return Math.sign(value || 1) * 20 * Math.log10(magnitude);
}

export function SpectrumView({
  sourceKey,
  frameIndex,
  title = "Spectrum",
}: {
  /** `"live"`, an offline trace key, or null when there is nothing to query. */
  sourceKey: string | null;
  frameIndex?: number;
  title?: string;
}) {
  const api = usePlayground();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [detail, setDetail] = useState<FrameDetailMessage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [axis, setAxis] = useState<Axis>("log");
  const [presentation, setPresentation] = useState<Presentation>("linear");
  const getFrameRef = useRef(api.getFrame);
  getFrameRef.current = api.getFrame;
  const frameRef = useRef(frameIndex);
  frameRef.current = frameIndex;

  useEffect(() => {
    if (!sourceKey) return;
    let last = Number.NaN;
    let pending = false;
    const pull = () => {
      const frame = frameRef.current;
      if (frame === undefined || frame === last || pending) return;
      pending = true;
      const source = sourceKey === "live" ? "live" : { traceKey: sourceKey };
      void getFrameRef
        .current(source, frame)
        .then((detailFrame) => {
          if (frameRef.current !== frame) return;
          last = frame;
          setDetail(detailFrame);
          setError(null);
        })
        .catch((err: unknown) => {
          if (frameRef.current !== frame) return;
          setDetail(null);
          setError(err instanceof Error ? err.message : String(err));
        })
        .finally(() => {
          pending = false;
        });
    };
    pull();
    const timer = window.setInterval(pull, 150);
    return () => window.clearInterval(timer);
  }, [sourceKey]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = prepareCanvas(canvas);
    if (!ctx) return;
    timedDraw(api.drawMeter, title, () => {
      const width = canvas.clientWidth || 320;
      const height = canvas.clientHeight || 180;
      ctx.clearRect(0, 0, width, height);
      ctx.fillStyle = "#09090b";
      ctx.fillRect(0, 0, width, height);
      if (!detail || detail.observed.length === 0) return;
      const top = 8;
      const split = height * 0.68;
      const freqs = Array.from(detail.observed, (_, index) => (detail.binLo + index) * detail.binHz);
      const xOf = (freq: number) => {
        if (axis === "linear") {
          const start = freqs[0];
          const end = freqs[freqs.length - 1];
          return ((freq - start) / Math.max(1e-6, end - start)) * width;
        }
        const start = Math.log(Math.max(1, freqs[0]));
        const end = Math.log(Math.max(freqs[0] + 1, freqs[freqs.length - 1]));
        return ((Math.log(Math.max(1, freq)) - start) / Math.max(1e-6, end - start)) * width;
      };
      const series = [
        { values: detail.observed, color: "#d4d4d8" },
        { values: detail.reconstructed, color: "#34d399" },
        ...detail.contributions.map((item, index) => ({ values: item.values, color: HUES[index % HUES.length] })),
      ];
      let max = 1e-6;
      let min = 0;
      for (const row of series) {
        for (const value of row.values) {
          const y = yValue(value, presentation);
          if (y > max) max = y;
          if (y < min) min = y;
        }
      }
      const yOf = (value: number, plotTop: number, plotHeight: number, plotMin: number, plotMax: number) => {
        const y = yValue(value, presentation === "db" && plotTop > split ? "linear" : presentation);
        return plotTop + plotHeight - ((y - plotMin) / Math.max(1e-6, plotMax - plotMin)) * plotHeight;
      };
      for (const row of series) {
        ctx.beginPath();
        ctx.strokeStyle = row.color;
        row.values.forEach((value, index) => {
          const x = xOf(freqs[index]);
          const y = yOf(value, top, split - top, min, max);
          if (index === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        });
        ctx.stroke();
      }
      let residualMax = 1e-6;
      for (const value of detail.residual) residualMax = Math.max(residualMax, Math.abs(value));
      ctx.beginPath();
      ctx.strokeStyle = "#f87171";
      detail.residual.forEach((value, index) => {
        const x = xOf(freqs[index]);
        const y = split + (height - split) / 2 - (value / residualMax) * ((height - split) / 2 - 2);
        if (index === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.stroke();
      const selected = api.state.selectedCell;
      if (selected && api.profile) {
        try {
          const parsed = parsePositionKey(selected);
          const open = api.profile.strings.find((row) => row.string === parsed.string)?.openMidi ?? 40;
          const f0 = midiToHz(open + parsed.fret, api.profile.referenceA4Hz);
          ctx.strokeStyle = "rgba(255,255,255,0.25)";
          for (let harmonic = 1; harmonic <= 12; harmonic++) {
            const freq = harmonic * f0;
            if (freq < freqs[0] || freq > freqs[freqs.length - 1]) continue;
            const x = xOf(freq);
            ctx.beginPath();
            ctx.moveTo(x, top);
            ctx.lineTo(x, split);
            ctx.stroke();
          }
        } catch {
          /* Not a fret key. */
        }
      }
    });
  }, [detail, axis, presentation, api.state.selectedCell, api.profile, api.drawMeter, title]);

  return (
    <Panel
      title={title}
      extra={
        <div className="flex gap-2">
          <select className={fieldClass} value={axis} onChange={(event) => setAxis(event.target.value as Axis)}>
            <option value="log">Log frequency</option>
            <option value="linear">Linear frequency</option>
          </select>
          <select className={fieldClass} value={presentation} onChange={(event) => setPresentation(event.target.value as Presentation)}>
            <option value="linear">Linear</option>
            <option value="db">dB</option>
          </select>
        </div>
      }
    >
      <canvas ref={canvasRef} className="h-48 w-full" />
      <div className="mt-1 flex flex-wrap gap-2 text-[11px] text-zinc-400">
        <span>Observed</span>
        <span className="text-emerald-300">Reconstructed</span>
        <span className="text-red-300">Residual</span>
        {detail?.contributions.map((item, index) => (
          <span key={`${item.col}-${item.variant}`} style={{ color: HUES[index % HUES.length] }}>
            {item.key} {item.variant}
          </span>
        ))}
      </div>
      <p className="text-xs text-zinc-500">
        Weighted feature space. Objective {fmt(detail?.weightedObjective)}. Frame {frameIndex ?? "—"}.
        {error ? ` ${error}` : ""}
      </p>
    </Panel>
  );
}
