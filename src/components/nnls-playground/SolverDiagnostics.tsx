"use client";

import { useRef } from "react";
import type { FrameSummary } from "@/lib/audio-detection/detector/detector";
import { prepareCanvas, timedDraw } from "./canvas";
import { fmt, solverColor } from "./colors";
import { usePlayground } from "./context";
import { Panel } from "./Panel";
import { useThrottledFrame } from "./useThrottledFrame";

const SERIES: Array<{ label: string; read: (frame: FrameSummary) => number }> = [
  { label: "Iterations", read: (frame) => frame.iterations },
  { label: "KKT", read: (frame) => frame.kkt },
  { label: "Objective", read: (frame) => frame.objective },
  { label: "Relative residual", read: (frame) => frame.relativeResidual },
];

export function SolverDiagnostics() {
  const api = usePlayground();
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useThrottledFrame(12, () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = prepareCanvas(canvas);
    if (!ctx) return;
    timedDraw(api.drawMeter, "solver", () => {
      const width = canvas.clientWidth || 320;
      const height = canvas.clientHeight || 140;
      const frames = (api.state.mode === "trace" ? api.trace?.summaries ?? [] : api.ring.frames()).slice(-160);
      ctx.clearRect(0, 0, width, height);
      ctx.fillStyle = "#09090b";
      ctx.fillRect(0, 0, width, height);
      const rowH = height / SERIES.length;
      SERIES.forEach((series, row) => {
        const values = frames.map(series.read);
        const max = Math.max(1e-6, ...values);
        const top = row * rowH;
        ctx.fillStyle = "#3f3f46";
        ctx.fillRect(0, top, width, 2);
        ctx.beginPath();
        ctx.strokeStyle = "#e4e4e7";
        values.forEach((value, index) => {
          const x = values.length <= 1 ? 0 : (index / (values.length - 1)) * width;
          const y = top + rowH - 4 - (value / max) * (rowH - 8);
          if (index === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        });
        ctx.stroke();
        ctx.fillStyle = "#a1a1aa";
        ctx.font = "10px ui-sans-serif, system-ui, sans-serif";
        ctx.fillText(series.label, 4, top + 12);
      });
      const strip = 4;
      frames.forEach((frame, index) => {
        const x = frames.length <= 1 ? 0 : (index / (frames.length - 1)) * width;
        ctx.fillStyle = solverColor(frame.solverStatus);
        ctx.fillRect(x, height - strip, Math.max(1, width / frames.length), strip);
      });
    });
  }, [api.state.mode, api.trace]);

  const summary = api.displayedSummary();
  return (
    <Panel title="Solver diagnostics">
      <canvas ref={canvasRef} className="h-36 w-full" />
      <p className="mt-1 text-xs text-zinc-400">
        Status {summary?.solverStatus ?? "—"} · solver {fmt(summary?.timings.solverMs, 2)} ms · iterations {summary?.iterations ?? "—"} · KKT {fmt(summary?.kkt)} · residual {fmt(summary?.relativeResidual)}
      </p>
    </Panel>
  );
}
