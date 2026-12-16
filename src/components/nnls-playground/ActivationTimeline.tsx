"use client";

import { prepareCanvas, timedDraw } from "./canvas";
import { usePlayground } from "./context";
import { Panel } from "./Panel";
import { useRef, type MouseEvent } from "react";
import { useThrottledFrame } from "./useThrottledFrame";

export function ActivationTimeline() {
  const api = usePlayground();
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useThrottledFrame(12, () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = prepareCanvas(canvas);
    if (!ctx) return;
    timedDraw(api.drawMeter, "timeline", () => {
      const width = canvas.clientWidth || 320;
      const height = canvas.clientHeight || 160;
      ctx.clearRect(0, 0, width, height);
      ctx.fillStyle = "#09090b";
      ctx.fillRect(0, 0, width, height);
      const trace = api.state.mode === "trace" ? api.trace : null;
      const frames = trace ? trace.summaries : api.ring.frames();
      const P = trace ? trace.P : api.ring.P;
      const keys = api.dictionary?.positionKeys ?? [];
      if (frames.length === 0 || P <= 0) return;
      const lane = api.state.compareBasicPitch && api.state.mode === "live" ? 28 : 0;
      const plotH = height - lane;
      const image = ctx.createImageData(frames.length, P);
      let max = 1e-6;
      for (let frame = 0; frame < frames.length; frame++) {
        for (let position = 0; position < P; position++) {
          const value = trace
            ? trace.positionActivations[frame * P + position] ?? 0
            : api.ring.activationsAt(frames[frame].frameIndex)?.[position] ?? 0;
          if (value > max) max = value;
        }
      }
      for (let frame = 0; frame < frames.length; frame++) {
        for (let position = 0; position < P; position++) {
          const value = trace
            ? trace.positionActivations[frame * P + position] ?? 0
            : api.ring.activationsAt(frames[frame].frameIndex)?.[position] ?? 0;
          const row = P - 1 - position;
          const offset = (row * frames.length + frame) * 4;
          const t = Math.max(0, Math.min(1, value / max));
          image.data[offset] = 20 + t * 40;
          image.data[offset + 1] = 20 + t * 180;
          image.data[offset + 2] = 24 + t * 80;
          image.data[offset + 3] = 255;
        }
      }
      const bitmap = document.createElement("canvas");
      bitmap.width = frames.length;
      bitmap.height = P;
      bitmap.getContext("2d")?.putImageData(image, 0, 0);
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(bitmap, 0, 0, width, plotH);
      const events = trace ? trace.events : api.events.list();
      const time0 = frames[0].timeMs;
      const time1 = frames[frames.length - 1].timeMs;
      const xOf = (timeMs: number) => ((timeMs - time0) / Math.max(1, time1 - time0)) * width;
      for (const event of events) {
        if (event.type === "detector_discontinuity") {
          ctx.strokeStyle = "#f87171";
          ctx.beginPath();
          ctx.moveTo(xOf(event.timeMs), 0);
          ctx.lineTo(xOf(event.timeMs), plotH);
          ctx.stroke();
          continue;
        }
        if (event.type !== "note_on" && event.type !== "note_off" && event.type !== "note_update") continue;
        const position = event.note.position;
        if (!position) continue;
        const key = `${position.string}:${position.fret}`;
        const index = keys.indexOf(key);
        if (index < 0) continue;
        const y = ((P - 1 - index) / P) * plotH;
        const end = event.note.endMs ?? time1;
        ctx.fillStyle = event.note.positionStatus === "verified" ? "rgba(52,211,153,0.85)" : "rgba(251,146,60,0.35)";
        ctx.fillRect(xOf(event.note.startMs), y, Math.max(1, xOf(end) - xOf(event.note.startMs)), plotH / P);
      }
      for (const event of events) {
        if (event.type !== "chord") continue;
        ctx.strokeStyle = "#38bdf8";
        ctx.beginPath();
        ctx.moveTo(xOf(event.chord.startMs), 0);
        ctx.lineTo(xOf(event.chord.startMs), plotH);
        ctx.stroke();
      }
      let previousRaw: Array<number | null> = [];
      for (let frame = 0; frame < frames.length; frame++) {
        const raw = rawFrets(trace, (frameIndex) => api.ring.activationsAt(frameIndex), frames[frame].frameIndex, frame, P, keys);
        const tracked = frames[frame].tracked ?? [];
        let flicker = false;
        for (const row of tracked) {
          if (row.fret == null || row.phase === "idle") continue;
          const prior = previousRaw[row.string];
          const current = raw[row.string];
          if (prior != null && current != null && prior !== current && current !== row.fret) flicker = true;
        }
        previousRaw = raw;
        if (!flicker) continue;
        const x = (frame / frames.length) * width;
        ctx.fillStyle = "#fbbf24";
        ctx.fillRect(x, plotH - 4, Math.max(1, width / frames.length), 3);
      }
      if (lane > 0) {
        const marks = api.pitches.list();
        ctx.fillStyle = "#18181b";
        ctx.fillRect(0, plotH, width, lane);
        for (const mark of marks) {
          const midi = Math.max(40, Math.min(84, mark.midi));
          const y = plotH + ((84 - midi) / 44) * lane;
          ctx.fillStyle = "#38bdf8";
          ctx.fillRect(xOf(mark.startMs), y, Math.max(2, xOf(mark.endMs ?? time1) - xOf(mark.startMs)), 3);
        }
      }
    });
  }, [api.state.mode, api.state.compareBasicPitch, api.trace, api.dictionary]);

function rawFrets(
  trace: { positionActivations: ArrayLike<number> } | null,
  activationsAt: (frameIndex: number) => ArrayLike<number> | undefined,
  frameIndex: number,
  local: number,
  P: number,
  keys: readonly string[],
): Array<number | null> {
  const frets: Array<number | null> = [null, null, null, null, null, null, null];
  const best = [0, 0, 0, 0, 0, 0, 0];
  const live = trace ? undefined : activationsAt(frameIndex);
  for (let index = 0; index < keys.length && index < P; index++) {
    const [stringText, fretText] = keys[index].split(":");
    const string = Number(stringText);
    const fret = Number(fretText);
    if (!(string >= 1 && string <= 6)) continue;
    const value = trace ? (trace.positionActivations[local * P + index] ?? 0) : (live?.[index] ?? 0);
    if (value > best[string]) {
      best[string] = value;
      frets[string] = fret;
    }
  }
  return frets;
}

  const onClick = (event: MouseEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const frames = api.state.mode === "trace" ? api.trace?.summaries ?? [] : api.ring.frames();
    if (frames.length === 0) return;
    const rect = canvas.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / Math.max(1, rect.width)));
    const index = Math.min(frames.length - 1, Math.floor(ratio * frames.length));
    api.selectFrame(frames[index].frameIndex);
  };

  return (
    <Panel title="Activation timeline">
      <canvas ref={canvasRef} className="h-40 w-full" onClick={onClick} />
      <p className="mt-1 text-xs text-zinc-500">
        String 1 is at the top. Verified notes are solid. Unverified notes are translucent. Blue lines are strums. Amber ticks are raw fret flicker while the tracked fret holds. The blue lane is live Basic Pitch.
      </p>
    </Panel>
  );
}
