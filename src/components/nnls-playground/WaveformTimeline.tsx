"use client";

import { useEffect, useRef, useState } from "react";
import { ghostButtonClass } from "@/components/nnls-calibrate/ui";
import { prepareCanvas, timedDraw } from "./canvas";
import { solverColor } from "./colors";
import { usePlayground } from "./context";
import { envelope, type Envelope } from "./envelope";
import { Panel } from "./Panel";
import { useThrottledFrame } from "./useThrottledFrame";

function useChunkedEnvelope(pcm: Int16Array | null, buckets: number): Envelope | null {
  const [value, setValue] = useState<Envelope | null>(null);
  useEffect(() => {
    if (!pcm || buckets < 2) {
      setValue(null);
      return;
    }
    if (pcm.length <= 200_000) {
      setValue(envelope(pcm, buckets));
      return;
    }
    let cancelled = false;
    const min = new Float32Array(buckets);
    const max = new Float32Array(buckets);
    min.fill(Number.POSITIVE_INFINITY);
    max.fill(Number.NEGATIVE_INFINITY);
    let index = 0;
    const step = () => {
      if (cancelled) return;
      const end = Math.min(pcm.length, index + 200_000);
      for (; index < end; index++) {
        const bucket = Math.min(buckets - 1, Math.floor((index * buckets) / pcm.length));
        const sample = pcm[index];
        if (sample < min[bucket]) min[bucket] = sample;
        if (sample > max[bucket]) max[bucket] = sample;
      }
      if (index < pcm.length) {
        window.setTimeout(step, 0);
        return;
      }
      for (let bucket = 0; bucket < buckets; bucket++) {
        if (!Number.isFinite(min[bucket])) {
          min[bucket] = 0;
          max[bucket] = 0;
        }
      }
      setValue({ min, max });
    };
    step();
    return () => {
      cancelled = true;
    };
  }, [pcm, buckets]);
  return value;
}

export function WaveformTimeline() {
  const api = usePlayground();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const dragRef = useRef<{ x: number; frame: number } | null>(null);
  const [buckets, setBuckets] = useState(400);
  const [view, setView] = useState({ from: 0, to: 1 });
  const pcm = api.trace?.pcm ?? null;
  const env = useChunkedEnvelope(api.state.mode === "trace" ? pcm : null, buckets);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const observer = new ResizeObserver(() => setBuckets(Math.max(32, Math.round(canvas.clientWidth))));
    observer.observe(canvas);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (api.trace) setView({ from: 0, to: Math.max(1, api.trace.frames) });
  }, [api.trace]);

  useThrottledFrame(12, () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = prepareCanvas(canvas);
    if (!ctx) return;
    timedDraw(api.drawMeter, "waveform", () => {
      const width = canvas.clientWidth || 320;
      const height = canvas.clientHeight || 96;
      ctx.clearRect(0, 0, width, height);
      ctx.fillStyle = "#09090b";
      ctx.fillRect(0, 0, width, height);
      const summary = api.displayedSummary();
      if (api.state.mode === "trace" && api.trace && env) {
        const from = Math.max(0, Math.min(view.from, api.trace.frames - 1));
        const to = Math.max(from + 1, Math.min(view.to, api.trace.frames));
        const span = to - from;
        ctx.beginPath();
        ctx.strokeStyle = "#a1a1aa";
        for (let x = 0; x < width; x++) {
          const frame = from + (x / width) * span;
          const bucket = Math.min(env.min.length - 1, Math.floor((frame / Math.max(1, api.trace.frames)) * env.min.length));
          const hi = env.max[bucket] / 32768;
          const lo = env.min[bucket] / 32768;
          const y0 = height / 2 - hi * (height / 2 - 2);
          const y1 = height / 2 - lo * (height / 2 - 2);
          ctx.moveTo(x, y0);
          ctx.lineTo(x, y1);
        }
        ctx.stroke();
        if (summary) {
          const x = ((summary.frameIndex - from) / span) * width;
          const windowFrames = api.state.config.feature.fftSize / api.state.config.feature.hop;
          const startFrame = summary.frameIndex - windowFrames;
          ctx.fillStyle = "rgba(52, 211, 153, 0.15)";
          ctx.fillRect(((startFrame - from) / span) * width, 0, Math.max(2, (windowFrames / span) * width), height);
          ctx.strokeStyle = "#34d399";
          ctx.beginPath();
          ctx.moveTo(x, 0);
          ctx.lineTo(x, height);
          ctx.stroke();
        }
        return;
      }
      const frames = api.ring.frames();
      frames.forEach((frame, index) => {
        const x = frames.length <= 1 ? 0 : (index / (frames.length - 1)) * width;
        ctx.strokeStyle = frame.gapBefore ? "#f87171" : solverColor(frame.solverStatus);
        ctx.beginPath();
        ctx.moveTo(x, height);
        ctx.lineTo(x, height - Math.min(1, frame.rms * 8) * height);
        ctx.stroke();
      });
      if (summary && api.freezeRef.current) {
        const index = frames.findIndex((frame) => frame.frameIndex === summary.frameIndex);
        if (index >= 0) {
          const x = frames.length <= 1 ? 0 : (index / (frames.length - 1)) * width;
          ctx.strokeStyle = "#ffffff";
          ctx.beginPath();
          ctx.moveTo(x, 0);
          ctx.lineTo(x, height);
          ctx.stroke();
        }
      }
    });
  }, [api.state.mode, api.state.runState, api.trace, env, view.from, view.to]);

  const frameAtX = (clientX: number): number | undefined => {
    const canvas = canvasRef.current;
    if (!canvas) return undefined;
    const rect = canvas.getBoundingClientRect();
    const t = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    if (api.state.mode === "trace" && api.trace && api.trace.summaries.length > 0) {
      const from = view.from;
      const to = Math.max(from + 1, view.to);
      const frame = from + t * (to - from);
      const nearest = api.trace.summaries.reduce((best, item) =>
        Math.abs(item.frameIndex - frame) < Math.abs(best.frameIndex - frame) ? item : best,
      );
      return nearest.frameIndex;
    }
    const frames = api.ring.frames();
    if (frames.length === 0) return undefined;
    const index = Math.min(frames.length - 1, Math.floor(t * frames.length));
    return frames[index]?.frameIndex;
  };

  return (
    <Panel
      title="Waveform"
      extra={
        <div className="flex flex-wrap gap-2">
          <button type="button" className={ghostButtonClass} disabled={api.state.mode !== "trace"} onClick={() => void api.replay()}>
            Play
          </button>
          <button type="button" className={ghostButtonClass} onClick={() => api.pauseReplay()}>
            Pause
          </button>
          <button type="button" className={ghostButtonClass} onClick={() => api.stepFrame(-1)}>
            Prev
          </button>
          <button type="button" className={ghostButtonClass} onClick={() => api.stepFrame(1)}>
            Next
          </button>
          {api.state.mode === "live" ? (
            <button type="button" className={ghostButtonClass} onClick={() => api.freezeAt(undefined)}>
              Follow
            </button>
          ) : null}
        </div>
      }
    >
      <canvas
        ref={canvasRef}
        tabIndex={0}
        className="h-28 w-full"
        onPointerDown={(event) => {
          const frame = frameAtX(event.clientX);
          if (frame === undefined) return;
          dragRef.current = { x: event.clientX, frame };
          if (api.state.mode === "live") api.freezeAt(frame);
          else api.selectFrame(frame);
        }}
        onPointerMove={(event) => {
          if (!dragRef.current || !event.buttons) return;
          const frame = frameAtX(event.clientX);
          if (frame === undefined) return;
          if (Math.abs(event.clientX - dragRef.current.x) > 6 && api.trace) {
            const from = Math.min(dragRef.current.frame, frame);
            const to = Math.max(dragRef.current.frame, frame) + 1;
            api.dispatch({ type: "setSelection", selection: { from, to } });
          }
        }}
        onPointerUp={() => {
          dragRef.current = null;
        }}
        onWheel={(event) => {
          if (api.state.mode !== "trace" || !api.trace) return;
          event.preventDefault();
          const span = Math.max(8, view.to - view.from);
          const nextSpan = Math.min(api.trace.frames, Math.max(8, span * (event.deltaY > 0 ? 1.2 : 0.8)));
          const focus = frameAtX(event.clientX) ?? view.from;
          const from = Math.max(0, focus - nextSpan / 2);
          setView({ from, to: Math.min(api.trace.frames, from + nextSpan) });
        }}
        onKeyDown={(event) => {
          if (event.key === "ArrowLeft") api.stepFrame(-1);
          if (event.key === "ArrowRight") api.stepFrame(1);
        }}
      />
      <p className="mt-1 text-xs text-zinc-500">
        {api.state.mode === "live"
          ? "Tap freezes the live view. Follow resumes it."
          : "Drag to select an export range. Scroll to zoom. The green band is the analysis window."}
      </p>
    </Panel>
  );
}
