"use client";

import { ActivationTimeline } from "./ActivationTimeline";
import { CellInspector } from "./CellInspector";
import { ComparisonView } from "./ComparisonView";
import { PlaygroundProvider, usePlayground } from "./context";
import { DetectionsPanel } from "./DetectionsPanel";
import { FretHeatmap } from "./FretHeatmap";
import { InputBar } from "./InputBar";
import { ProfileBar } from "./ProfileBar";
import { SettingsPanel } from "./SettingsPanel";
import { SolverDiagnostics } from "./SolverDiagnostics";
import { SpectrumView } from "./SpectrumView";
import { TelemetryPanel } from "./TelemetryPanel";
import { TraceList } from "./TraceList";
import { WaveformTimeline } from "./WaveformTimeline";
import type { PlaygroundTab } from "./store";

const TABS: Array<{ id: PlaygroundTab; label: string; disabled?: boolean }> = [
  { id: "heatmap", label: "Heatmap" },
  { id: "detections", label: "Detections" },
  { id: "spectrum", label: "Spectrum" },
  { id: "timeline", label: "Timeline" },
  { id: "settings", label: "Settings" },
  { id: "telemetry", label: "Telemetry" },
  { id: "groundTruth", label: "Ground truth", disabled: true },
];

function spectrumSource(mode: "live" | "trace", traceKey: string | undefined): string | null {
  if (mode === "trace") return traceKey ?? null;
  return "live";
}

function PlaygroundBody() {
  const api = usePlayground();
  const tab = api.state.tab;
  const sourceKey = spectrumSource(api.state.mode, api.trace?.traceKey);
  const frameIndex = api.displayedSummary()?.frameIndex;
  const show = (id: PlaygroundTab) => tab === id;

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-xl font-semibold text-zinc-50">NNLS playground</h1>
        <p className="text-sm text-zinc-400">Live fret heatmap, offline trace replay, and deterministic export.</p>
      </div>
      {api.quota ? (
        <div className="flex items-center justify-between gap-3 rounded-lg border border-amber-900 bg-amber-950 px-3 py-2 text-sm text-amber-100">
          <span>{api.quota}</span>
          <button type="button" onClick={() => api.clearQuota()}>Dismiss</button>
        </div>
      ) : null}
      {api.state.error ? (
        <p className="rounded-lg border border-red-900 bg-red-950 px-3 py-2 text-sm text-red-100">{api.state.error}</p>
      ) : null}
      <ProfileBar />
      <InputBar />
      <TraceList />
      <div className="flex gap-2 overflow-x-auto lg:hidden">
        {TABS.map((item) => (
          <button
            key={item.id}
            type="button"
            disabled={item.disabled}
            title={item.disabled ? "Ground truth arrives in M4" : undefined}
            className={`min-h-11 shrink-0 rounded-lg px-3 text-sm ${tab === item.id ? "bg-zinc-800 text-white" : "text-zinc-400"} disabled:opacity-40`}
            onClick={() => api.dispatch({ type: "setTab", tab: item.id })}
          >
            {item.label}
          </button>
        ))}
      </div>
      <div className="space-y-4 lg:hidden">
        {show("heatmap") ? (
          <>
            <FretHeatmap />
            <CellInspector />
            <WaveformTimeline />
          </>
        ) : null}
        {show("detections") ? <DetectionsPanel /> : null}
        {show("spectrum") ? <SpectrumView sourceKey={sourceKey} frameIndex={frameIndex} /> : null}
        {show("timeline") ? (
          <>
            <ActivationTimeline />
            <SolverDiagnostics />
          </>
        ) : null}
        {show("settings") ? <SettingsPanel /> : null}
        {show("telemetry") ? (
          <>
            <TelemetryPanel />
            <ComparisonView />
          </>
        ) : null}
      </div>
      <div className="hidden gap-4 lg:grid lg:grid-cols-3">
        <div className="space-y-4">
          <FretHeatmap />
          <CellInspector />
          <WaveformTimeline />
        </div>
        <div className="space-y-4">
          <DetectionsPanel />
          <ActivationTimeline />
        </div>
        <div className="space-y-4">
          <SpectrumView sourceKey={sourceKey} frameIndex={frameIndex} />
          <SolverDiagnostics />
          <SettingsPanel />
          <TelemetryPanel />
          <ComparisonView />
        </div>
      </div>
    </div>
  );
}

export function PlaygroundShell() {
  return (
    <PlaygroundProvider>
      <PlaygroundBody />
    </PlaygroundProvider>
  );
}
