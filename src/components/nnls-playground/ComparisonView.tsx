"use client";

import { useState } from "react";
import { fieldClass, ghostButtonClass, primaryButtonClass } from "@/components/nnls-calibrate/ui";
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
          <SpectrumView sourceKey="cmpA" frameIndex={frame} title={`${api.comparison.labelA} spectrum`} />
          <SpectrumView sourceKey="cmpB" frameIndex={frame} title={`${api.comparison.labelB} spectrum`} />
        </div>
      ) : null}
    </Panel>
  );
}
