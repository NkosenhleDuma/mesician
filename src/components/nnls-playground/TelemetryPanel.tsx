"use client";

import { useState } from "react";
import { ghostButtonClass } from "@/components/nnls-calibrate/ui";
import { dictionarySimilarity } from "@/lib/audio-detection/nnls/similarity";
import { fmt } from "./colors";
import { usePlayground } from "./context";
import { Panel } from "./Panel";
import { useThrottledFrame } from "./useThrottledFrame";

export function TelemetryPanel() {
  const api = usePlayground();
  const [draw, setDraw] = useState({ heatmap: 0, total: 0 });
  useThrottledFrame(4, () => {
    setDraw({ heatmap: api.drawMeter.get("heatmap"), total: api.drawMeter.total() });
  }, []);
  const telemetry = api.telemetry;
  const rows: Array<[string, string]> = [
    ["Profile", api.profile?.id ?? "—"],
    ["Fingerprint", api.dictionary?.featureFingerprint ?? api.profile?.featureFingerprint ?? "—"],
    ["SIMD", api.simd ? "yes" : "no"],
    ["Backend", telemetry?.backend ?? api.state.status?.backend ?? api.state.backend],
    ["Frames/s", fmt(telemetry?.framesPerSec, 1)],
    ["Dropped", String(telemetry?.framesDropped ?? "—")],
    ["Gaps", String(telemetry?.gaps ?? "—")],
    ["Queue", String(telemetry?.queueDepth ?? "—")],
    ["Lag ms", fmt(telemetry?.lagMs, 1)],
    ["Chunk allocs", String(telemetry?.chunkAllocs ?? "—")],
    ["Feature p50", fmt(telemetry?.featureMsP50, 2)],
    ["Feature p95", fmt(telemetry?.featureMsP95, 2)],
    ["Feature p99", fmt(telemetry?.featureMsP99, 2)],
    ["Solver p50", fmt(telemetry?.solverMsP50, 2)],
    ["Solver p95", fmt(telemetry?.solverMsP95, 2)],
    ["Solver p99", fmt(telemetry?.solverMsP99, 2)],
    ["Decode p50", fmt(telemetry?.decodeMsP50, 2)],
    ["Decode p95", fmt(telemetry?.decodeMsP95, 2)],
    ["Decode p99", fmt(telemetry?.decodeMsP99, 2)],
    ["maxIter rate", fmt(telemetry?.maxIterRate, 2)],
    ["Budget rate", fmt(telemetry?.budgetRate, 2)],
    ["Silent rate", fmt(telemetry?.silentRate, 2)],
    ["Refits", String(telemetry?.refitCount ?? api.displayedSummary()?.refitCount ?? "—")],
    ["Search incomplete", String(telemetry?.searchIncompleteFrames ?? (api.displayedSummary()?.searchIncomplete ? 1 : 0))],
    ["Objective residual", fmt(telemetry?.objectiveResidual ?? api.displayedSummary()?.objectiveParts?.residual, 3)],
    ["Objective lambda", fmt(telemetry?.objectiveLambda ?? api.displayedSummary()?.objectiveParts?.lambda, 3)],
    ["Objective temporal", fmt(telemetry?.objectiveTemporal ?? api.displayedSummary()?.objectiveParts?.temporal, 3)],
    ["UI heatmap ms", fmt(draw.heatmap, 2)],
    ["UI draw ms", fmt(draw.total, 2)],
    ["Context Hz", api.session.audioContext ? String(api.session.audioContext.sampleRate) : "—"],
    ["Track", api.session.settings ? JSON.stringify(api.session.settings) : "—"],
    ["User agent", typeof navigator === "undefined" ? "" : navigator.userAgent],
  ];

  return (
    <Panel
      title="Telemetry"
      extra={
        <button type="button" className={ghostButtonClass} onClick={() => void api.runBenchmark()}>
          Solver benchmark
        </button>
      }
    >
      <dl className="grid grid-cols-[8rem_1fr] gap-x-2 gap-y-1 text-xs text-zinc-300">
        {rows.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-zinc-500">{label}</dt>
            <dd className="break-all">{value}</dd>
          </div>
        ))}
      </dl>
      {api.dictionary && api.profile ? (
        <ul className="mt-3 max-h-40 overflow-auto text-xs text-zinc-300">
          {dictionarySimilarity(api.dictionary, api.profile).slice(0, 12).map((row) => (
            <li key={`${row.a}-${row.b}`}>
              {row.a} ~ {row.b} cosine {fmt(row.cosine, 3)}
              {row.sameMidi ? " · same MIDI" : ""}
            </li>
          ))}
        </ul>
      ) : null}
      {api.benchmark ? (
        <ul className="mt-2 text-xs text-zinc-300">
          {api.benchmark.map((row) => (
            <li key={row.backend}>
              {row.backend} p50 {fmt(row.p50, 2)} ms · p95 {fmt(row.p95, 2)} · p99 {fmt(row.p99, 2)}
            </li>
          ))}
        </ul>
      ) : null}
    </Panel>
  );
}
