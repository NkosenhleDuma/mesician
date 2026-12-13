"use client";

import { useState } from "react";
import { dangerButtonClass, fieldClass, ghostButtonClass } from "@/components/nnls-calibrate/ui";
import type { TraceRecord } from "@/lib/audio-detection/profiles/schema";
import { usePlayground } from "./context";
import { Panel } from "./Panel";

function TraceRow({ trace }: { trace: TraceRecord }) {
  const api = usePlayground();
  const [name, setName] = useState(trace.name);
  return (
    <li className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-800 px-2 py-2">
      <div>
        <p>{trace.name}</p>
        <p className="text-xs text-zinc-500">
          {new Date(trace.createdAt).toLocaleString()} · {(trace.durationMs / 1000).toFixed(1)} s · {trace.profileId ?? "no profile"}
        </p>
      </div>
      <div className="flex flex-wrap gap-2">
        <button type="button" className={ghostButtonClass} onClick={() => void api.openTrace(trace.id)}>
          Open
        </button>
        <input className={`${fieldClass} w-32`} value={name} onChange={(event) => setName(event.target.value)} />
        <button type="button" className={ghostButtonClass} onClick={() => void api.renameTrace(trace.id, name)}>
          Rename
        </button>
        <button type="button" className={dangerButtonClass} onClick={() => void api.deleteTrace(trace.id)}>
          Delete
        </button>
      </div>
    </li>
  );
}

export function TraceList() {
  const api = usePlayground();
  if (!api.state.tracesOpen) return null;
  return (
    <Panel
      title="Saved traces"
      extra={
        <button type="button" className={ghostButtonClass} onClick={() => api.dispatch({ type: "patch", patch: { tracesOpen: false } })}>
          Close
        </button>
      }
    >
      <ul className="space-y-2 text-sm text-zinc-200">
        {api.traces.map((trace) => (
          <TraceRow key={trace.id} trace={trace} />
        ))}
        {api.traces.length === 0 ? <li className="text-zinc-500">No saved traces.</li> : null}
      </ul>
    </Panel>
  );
}
