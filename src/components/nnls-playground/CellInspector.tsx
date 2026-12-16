"use client";

import { useEffect, useRef, useState } from "react";
import type { FrameDetailMessage } from "@/lib/audio-detection/worker/nnls-worker-client";
import { prepareCanvas } from "./canvas";
import { fmt } from "./colors";
import { usePlayground } from "./context";
import { Panel } from "./Panel";
import { useThrottledFrame } from "./useThrottledFrame";

export function CellInspector() {
  const api = usePlayground();
  const sparkRef = useRef<HTMLCanvasElement>(null);
  const [detail, setDetail] = useState<FrameDetailMessage | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const { state, dictionary } = api;
  useThrottledFrame(12, () => {
    if (state.runState !== "live" && state.runState !== "recording" && state.runState !== "replay") return;
    setTick((value) => value + 1);
  }, [state.mode, state.runState]);
  void tick;
  const summary = api.displayedSummary();
  const position = summary?.positions.find((item) => item.key === state.selectedCell);
  const keyIndex = state.selectedCell && dictionary ? dictionary.positionKeys.indexOf(state.selectedCell) : -1;

  const frameRef = useRef(summary?.frameIndex);
  frameRef.current = summary?.frameIndex;
  const traceKey = api.trace?.traceKey;
  const getFrameRef = useRef(api.getFrame);
  getFrameRef.current = api.getFrame;
  useEffect(() => {
    if (!state.selectedCell) return;
    let last = Number.NaN;
    let pending = false;
    const pull = () => {
      const frameIndex = frameRef.current;
      if (frameIndex === undefined || frameIndex === last || pending) return;
      pending = true;
      const source = state.mode === "trace" && traceKey ? { traceKey } : "live";
      void getFrameRef
        .current(source, frameIndex)
        .then((frame) => {
          if (frameRef.current !== frameIndex) return;
          last = frameIndex;
          setDetail(frame);
          setDetailError(null);
        })
        .catch((err: unknown) => {
          if (frameRef.current !== frameIndex) return;
          setDetail(null);
          setDetailError(err instanceof Error ? err.message : String(err));
        })
        .finally(() => {
          pending = false;
        });
    };
    const timer = window.setInterval(pull, 150);
    pull();
    return () => window.clearInterval(timer);
  }, [state.mode, state.selectedCell, traceKey]);

  useThrottledFrame(12, () => {
    const canvas = sparkRef.current;
    if (!canvas || keyIndex < 0) return;
    const ctx = prepareCanvas(canvas);
    if (!ctx) return;
    const width = canvas.clientWidth || 280;
    const height = canvas.clientHeight || 48;
    const values: number[] = [];
    if (state.mode === "trace" && api.trace && api.trace.P > 0) {
      const count = api.trace.frames;
      const start = Math.max(0, count - 600);
      for (let frame = start; frame < count; frame++) values.push(api.trace.positionActivations[frame * api.trace.P + keyIndex] ?? 0);
    } else {
      for (const frame of api.ring.frames()) {
        values.push(api.ring.activationsAt(frame.frameIndex)?.[keyIndex] ?? 0);
      }
    }
    ctx.clearRect(0, 0, width, height);
    ctx.strokeStyle = "#34d399";
    ctx.beginPath();
    const max = Math.max(1e-6, ...values);
    values.forEach((value, index) => {
      const x = values.length <= 1 ? 0 : (index / (values.length - 1)) * width;
      const y = height - (value / max) * (height - 2) - 1;
      if (index === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
  }, [state.mode, state.selectedCell, keyIndex, api.trace]);

  const attackCol = keyIndex >= 0 && dictionary ? dictionary.positionColumns[keyIndex * 2] : -1;
  const sustainCol = keyIndex >= 0 && dictionary ? dictionary.positionColumns[keyIndex * 2 + 1] : -1;
  const attack = attackCol >= 0 && detail ? detail.h[attackCol] : undefined;
  const sustain = sustainCol >= 0 && detail ? detail.h[sustainCol] : undefined;
  const leakage = keyIndex >= 0 && dictionary ? dictionary.leakageThresholds[keyIndex] * state.config.decoder.absMinFactor : undefined;
  const alternatives =
    summary?.pitches.filter((pitch) => state.selectedCell && pitch.positions.includes(state.selectedCell)) ?? [];

  return (
    <Panel title="Cell inspector">
      {state.selectedCell ? (
        <div className="space-y-2 text-xs text-zinc-300">
          <p className="text-sm text-zinc-100">
            {state.selectedCell} · frame {summary?.frameIndex ?? "—"}
          </p>
          <dl className="grid grid-cols-2 gap-x-3 gap-y-1">
            <dt>Attack h</dt><dd>{fmt(attack)}</dd>
            <dt>Sustain h</dt><dd>{fmt(sustain)}</dd>
            <dt>Activation</dt><dd>{fmt(position?.activation)}</dd>
            <dt>rel</dt><dd>{fmt(position?.rel)}</dd>
            <dt>Leakage cut</dt><dd>{fmt(leakage)}</dd>
            <dt>Score</dt><dd>{fmt(position?.score)}</dd>
            <dt>Margin</dt><dd>{fmt(position?.margin)}</dd>
            <dt>Refit delta</dt><dd>{fmt(position?.refitDelta)}</dd>
            <dt>State</dt><dd>{position?.state ?? "below inspection"}</dd>
            <dt>String evidence</dt>
            <dd>
              {state.selectedCell
                ? api.displayedSummary()?.stringEvidence?.[Number(state.selectedCell.split(":")[0])] ?? "—"
                : "—"}
            </dd>
            <dt>Reason</dt><dd>{position?.reason ?? "—"}</dd>
            <dt>Cost margin</dt><dd>{position?.costMargin == null ? "unknown" : fmt(position.costMargin)}</dd>
            <dt>Removal fit gain</dt><dd>{position?.removalFitGain == null ? "unknown" : fmt(position.removalFitGain)}</dd>
            <dt>Tracked</dt>
            <dd>
              {summary?.tracked?.find((item) => state.selectedCell === `${item.string}:${item.fret}`)?.phase ?? "—"}
            </dd>
          </dl>
          <div>
            <p className="text-zinc-500">Same-pitch alternatives</p>
            {alternatives.length === 0 ? <p>—</p> : alternatives.map((pitch) => (
              <p key={pitch.midi}>
                midi {pitch.midi}: {pitch.positions.filter((key) => key !== state.selectedCell).join(", ") || "none"}
              </p>
            ))}
          </div>
          {detailError ? <p className="text-amber-200">{detailError}</p> : null}
          <canvas ref={sparkRef} className="h-12 w-full" />
        </div>
      ) : (
        <p className="text-sm text-zinc-500">Select a fret cell.</p>
      )}
    </Panel>
  );
}
