"use client";

import { useEffect, useRef, useState } from "react";
import { fieldClass, ghostButtonClass, primaryButtonClass } from "@/components/nnls-calibrate/ui";
import type { FrameSummary } from "@/lib/audio-detection/detector/detector";
import { frameDiagnostics } from "@/lib/audio-detection/debug/metrics";
import type { SolverBackendName } from "@/lib/audio-detection/shared/types";
import { fmt } from "./colors";
import { type ComparePick, usePlayground } from "./context";
import { Panel } from "./Panel";
import { SpectrumView } from "./SpectrumView";

const BACKENDS: SolverBackendName[] = ["ts", "wasm-scalar", "wasm-simd"];

function parsePick(value: string): ComparePick {
  if (value === "current") return { kind: "current" };
  if (value.startsWith("backend:")) return { kind: "backend", backend: value.slice("backend:".length) as SolverBackendName };
  if (value.startsWith("detector:")) return { kind: "detector", id: value.slice("detector:".length) };
  return { kind: "experiment", name: value.slice("experiment:".length) };
}

export function ComparisonView() {
  const api = usePlayground();
  const [a, setA] = useState("current");
  const [b, setB] = useState("backend:ts");
  const frame = api.state.selectedFrame;
  const options = [
    { value: "current", label: "Current settings" },
    ...BACKENDS.map((backend) => ({ value: `backend:${backend}`, label: backend })),
    ...api.experiments.map((experiment) => ({ value: `experiment:${experiment.name}`, label: experiment.name })),
    ...api.detectorProfiles.map((profile) => ({ value: `detector:${profile.id}`, label: profile.name })),
  ];

  return (
    <Panel title="Comparison">
      <p className="mb-2 text-xs text-zinc-500">One dictionary, two detector snapshots, run one after the other. Basic Pitch stays live-only.</p>
      <div className="mb-2 flex flex-wrap gap-2">
        <select className={fieldClass} value={a} onChange={(event) => setA(event.target.value)}>
          {options.map((option) => (
            <option key={`a-${option.value}`} value={option.value}>{option.label}</option>
          ))}
        </select>
        <select className={fieldClass} value={b} onChange={(event) => setB(event.target.value)}>
          {options.map((option) => (
            <option key={`b-${option.value}`} value={option.value}>{option.label}</option>
          ))}
        </select>
        <button type="button" className={primaryButtonClass} disabled={!api.trace?.pcm} onClick={() => void api.runComparison(parsePick(a), parsePick(b))}>
          Run
        </button>
        <button type="button" className={ghostButtonClass} disabled={!api.comparison} onClick={() => void api.clearComparison()}>
          Close
        </button>
      </div>
      {api.comparison ? (
        <div className="space-y-2 text-xs text-zinc-300">
          <p>
            {api.comparison.labelA} vs {api.comparison.labelB} · max |Δh| {fmt(api.comparison.diff.max)} · p99 {fmt(api.comparison.diff.p99)}
          </p>
          <p>
            Only in A {api.comparison.events.onlyA.length} · only in B {api.comparison.events.onlyB.length} · onset Δ p50 {fmt(api.comparison.events.deltaP50, 1)} ms · p95 {fmt(api.comparison.events.deltaP95, 1)} ms
          </p>
          <p>
            A feature/solver/decode p50 {fmt(api.comparison.timingA.featureP50, 2)} / {fmt(api.comparison.timingA.solverP50, 2)} / {fmt(api.comparison.timingA.decodeP50, 2)} · p95 {fmt(api.comparison.timingA.featureP95, 2)} / {fmt(api.comparison.timingA.solverP95, 2)} / {fmt(api.comparison.timingA.decodeP95, 2)}
          </p>
          <p>
            B feature/solver/decode p50 {fmt(api.comparison.timingB.featureP50, 2)} / {fmt(api.comparison.timingB.solverP50, 2)} / {fmt(api.comparison.timingB.decodeP50, 2)} · p95 {fmt(api.comparison.timingB.featureP95, 2)} / {fmt(api.comparison.timingB.solverP95, 2)} / {fmt(api.comparison.timingB.decodeP95, 2)}
          </p>
          <p>
            A conflicts {frameDiagnostics(api.comparison.summariesA).conflictsBefore}→{frameDiagnostics(api.comparison.summariesA).conflictsAfter} · switches {frameDiagnostics(api.comparison.summariesA).switches} · coverage {fmt(frameDiagnostics(api.comparison.summariesA).coverage, 2)}
          </p>
          <p>
            B conflicts {frameDiagnostics(api.comparison.summariesB).conflictsBefore}→{frameDiagnostics(api.comparison.summariesB).conflictsAfter} · switches {frameDiagnostics(api.comparison.summariesB).switches} · coverage {fmt(frameDiagnostics(api.comparison.summariesB).coverage, 2)}
          </p>
          <div className="grid gap-2 md:grid-cols-2">
            <RefitHeatmap label={api.comparison.labelA} summary={api.comparison.summariesA.find((row) => row.frameIndex === frame) ?? api.comparison.summariesA[frame ?? 0]} />
            <RefitHeatmap label={api.comparison.labelB} summary={api.comparison.summariesB.find((row) => row.frameIndex === frame) ?? api.comparison.summariesB[frame ?? 0]} />
          </div>
          <SpectrumView sourceKey="cmpA" frameIndex={frame} title={`${api.comparison.labelA} spectrum`} />
          <SpectrumView sourceKey="cmpB" frameIndex={frame} title={`${api.comparison.labelB} spectrum`} />
        </div>
      ) : null}
    </Panel>
  );
}

function RefitHeatmap({ label, summary }: { label: string; summary?: FrameSummary }) {
  const api = usePlayground();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const dictionary = api.dictionary;
  const profile = api.profile;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !dictionary || !profile) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const width = canvas.clientWidth || 280;
    const height = 120;
    const ratio = window.devicePixelRatio || 1;
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.fillStyle = "#09090b";
    ctx.fillRect(0, 0, width, height);
    const strings = [...profile.strings].sort((a, b) => a.string - b.string);
    const maxFret = Math.max(0, ...profile.strings.map((row) => row.maxFret));
    const cellW = width / (maxFret + 1);
    const cellH = height / Math.max(1, strings.length);
    let peak = 1e-6;
    for (const value of summary?.refitActivations ?? []) if (value > peak) peak = value;
    strings.forEach((row, rowIndex) => {
      for (let fret = 0; fret <= maxFret; fret++) {
        const index = dictionary.positionKeys.indexOf(`${row.string}:${fret}`);
        const value = index >= 0 ? summary?.refitActivations?.[index] ?? 0 : 0;
        const t = Math.max(0, Math.min(1, value / peak));
        ctx.fillStyle = `rgb(${Math.round(24 + t * 28)} ${Math.round(24 + t * 187)} ${Math.round(27 + t * 126)})`;
        ctx.fillRect(fret * cellW + 1, rowIndex * cellH + 1, Math.max(1, cellW - 2), Math.max(1, cellH - 2));
      }
    });
  }, [dictionary, profile, summary]);

  return (
    <div>
      <p className="mb-1 text-zinc-400">{label} refit</p>
      <canvas ref={canvasRef} className="h-28 w-full" />
    </div>
  );
}
