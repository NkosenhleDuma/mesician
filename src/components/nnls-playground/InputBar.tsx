"use client";

import { useEffect, useRef, useState } from "react";
import { AudioDiagnostics, type AudioDiagnosticsSnapshot } from "@/components/audio/AudioDiagnostics";
import { LevelMeter } from "@/components/nnls-calibrate/LevelMeter";
import { dangerButtonClass, fieldClass, ghostButtonClass, primaryButtonClass } from "@/components/nnls-calibrate/ui";
import type { ChannelSelect } from "@/lib/audio-detection/capture/pcm-stream-capture";
import { usePlayground } from "./context";

const CHANNELS: ChannelSelect[] = [0, 1, "mix"];

export function InputBar() {
  const api = usePlayground();
  const fileRef = useRef<HTMLInputElement>(null);
  const { session, state, trace } = api;
  const [deviceId, setDeviceId] = useState(session.deviceId);
  useEffect(() => {
    setDeviceId(session.deviceId);
    api.preferredDeviceRef.current = session.deviceId;
  }, [api.preferredDeviceRef, session.deviceId]);
  const live = state.runState === "live" || state.runState === "recording";
  const selection = state.selection ?? { from: 0, to: trace?.frames ?? 0 };
  const snapshot: AudioDiagnosticsSnapshot = {
    secureContext: typeof window !== "undefined" && window.isSecureContext,
    ctxState: session.audioContext?.state,
    ctxSampleRate: session.audioContext?.sampleRate,
    baseLatency: session.audioContext?.baseLatency,
    trackLabel: session.stream?.getAudioTracks()[0]?.label,
    trackSettings: session.settings,
    inputWarnings: session.warnings,
    lastRms: session.meter?.rms,
    detectorStatus: state.status?.state,
    lastError: state.error ?? session.error?.message ?? null,
    userAgent: typeof navigator === "undefined" ? "" : navigator.userAgent,
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-end gap-2">
        {live ? (
          <button type="button" className={dangerButtonClass} onClick={() => void api.stop()}>
            Stop
          </button>
        ) : (
          <button type="button" className={primaryButtonClass} disabled={state.runState === "starting" || state.runState === "analyzing"} onClick={() => void api.start()}>
            Start
          </button>
        )}
        <button
          type="button"
          className={state.runState === "recording" ? dangerButtonClass : ghostButtonClass}
          disabled={!live && state.runState !== "recording"}
          onClick={() => void api.toggleRecord()}
        >
          {state.runState === "recording" ? "Stop recording" : "Record"}
        </button>
        <label className="min-w-40 text-xs text-zinc-400">
          Device
          <select
            className={`${fieldClass} mt-1`}
            value={deviceId}
            onChange={(event) => {
              const next = event.target.value;
              setDeviceId(next);
              api.preferredDeviceRef.current = next;
              if (live) void api.stop().then(() => api.start());
            }}
          >
            <option value="">Default input</option>
            {session.inputs.map((input) => (
              <option key={input.deviceId} value={input.deviceId}>
                {input.label}
              </option>
            ))}
          </select>
        </label>
        <label className="text-xs text-zinc-400">
          Channel
          <select
            className={`${fieldClass} mt-1`}
            value={String(session.channel)}
            onChange={(event) => {
              const channel = event.target.value === "mix" ? "mix" : (Number(event.target.value) as 0 | 1);
              api.setChannel(channel);
            }}
          >
            {CHANNELS.map((channel) => (
              <option key={String(channel)} value={String(channel)}>
                {channel === "mix" ? "Mix" : `Channel ${channel + 1}`}
              </option>
            ))}
          </select>
        </label>
        <button type="button" className={ghostButtonClass} onClick={() => fileRef.current?.click()}>
          Import WAV
        </button>
        <input
          ref={fileRef}
          type="file"
          accept="audio/wav,.wav"
          className="hidden"
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            if (file) void api.importWav(file);
          }}
        />
        <button type="button" className={ghostButtonClass} disabled={!trace} onClick={() => void api.saveCurrentTrace(trace?.name || "Trace")}>
          Save trace
        </button>
        <button type="button" className={ghostButtonClass} onClick={() => api.dispatch({ type: "patch", patch: { tracesOpen: !state.tracesOpen } })}>
          Traces
        </button>
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <label className="text-xs text-zinc-400">
          From frame
          <input
            className={`${fieldClass} mt-1 w-28`}
            type="number"
            min={0}
            value={selection.from}
            onChange={(event) =>
              api.dispatch({
                type: "setSelection",
                selection: { from: Number(event.target.value), to: selection.to },
              })
            }
          />
        </label>
        <label className="text-xs text-zinc-400">
          To frame
          <input
            className={`${fieldClass} mt-1 w-28`}
            type="number"
            min={0}
            value={selection.to}
            onChange={(event) =>
              api.dispatch({
                type: "setSelection",
                selection: { from: selection.from, to: Number(event.target.value) },
              })
            }
          />
        </label>
        <button type="button" className={ghostButtonClass} disabled={!trace} onClick={() => void api.exportTrace("json")}>
          JSON
        </button>
        <button type="button" className={ghostButtonClass} disabled={!trace} onClick={() => void api.exportTrace("long-csv")}>
          Positions CSV
        </button>
        <button type="button" className={ghostButtonClass} disabled={!trace} onClick={() => void api.exportTrace("frames-csv")}>
          Frames CSV
        </button>
        <button type="button" className={ghostButtonClass} disabled={!trace?.pcm} onClick={() => void api.exportTrace("wav")}>
          WAV
        </button>
        <span className="text-xs text-zinc-500">{state.runState}{state.progress ? ` · ${state.progress.done}/${state.progress.total}` : ""}</span>
      </div>
      <LevelMeter meter={session.meter} gain={session.inputGain || 1} />
      {session.error ? <p className="text-sm text-red-300">{session.error.message}</p> : null}
      <AudioDiagnostics snapshot={snapshot} />
    </div>
  );
}
