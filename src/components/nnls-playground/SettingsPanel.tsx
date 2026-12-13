"use client";

import { useEffect, useState } from "react";
import { fieldClass, ghostButtonClass, primaryButtonClass } from "@/components/nnls-calibrate/ui";
import {
  mergeDetectorConfig,
  type DeepPartial,
  type DetectorConfig,
  type FeatureConfig,
} from "@/lib/audio-detection/shared/config";
import { featureFingerprint } from "@/lib/audio-detection/shared/fingerprint";
import { usePlayground } from "./context";
import { Panel } from "./Panel";

type Group = "solver" | "decoder" | "tracker";

const FEATURE_FIELDS: Array<keyof FeatureConfig> = [
  "fftSize",
  "fMinHz",
  "fMaxHz",
  "representation",
  "highpassHz",
  "noiseSubtract",
  "noiseSubtractFactor",
  "weighting",
];

export function SettingsPanel() {
  const api = usePlayground();
  const [draft, setDraft] = useState<FeatureConfig>(api.state.config.feature);
  const [fingerprint, setFingerprint] = useState("");
  const [hasDictionary, setHasDictionary] = useState(false);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [experimentName, setExperimentName] = useState("");

  useEffect(() => {
    setDraft(api.state.config.feature);
  }, [api.state.config]);

  useEffect(() => {
    let cancelled = false;
    void featureFingerprint(draft).then(async (next) => {
      const dict = api.state.profileId ? await api.repo.getDictionary(api.state.profileId, next) : undefined;
      if (!cancelled) {
        setFingerprint(next);
        setHasDictionary(Boolean(dict));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [api.repo, api.state.profileId, draft]);

  const editFeature = (key: keyof FeatureConfig, raw: string) => {
    const current = draft[key];
    let value: FeatureConfig[keyof FeatureConfig] = raw as never;
    if (typeof current === "number") value = Number(raw) as never;
    if (typeof current === "boolean") value = (raw === "true") as never;
    setDraft({ ...draft, [key]: value });
  };

  const applyField = (group: Group, key: string, raw: string) => {
    const current = api.state.config[group][key as keyof DetectorConfig[Group]];
    const value = typeof current === "number" ? Number(raw) : raw;
    const partial = { [group]: { [key]: value } } as DeepPartial<DetectorConfig>;
    try {
      mergeDetectorConfig(api.state.config, partial);
      setFieldError(null);
      api.applyRuntime(partial);
    } catch (err) {
      setFieldError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <Panel title="Settings">
      <p className="mb-2 text-xs text-zinc-500">These values are the initial detector settings. M4 will tune them.</p>
      <div className="space-y-3 text-xs text-zinc-300">
        <div>
          <h3 className="mb-1 font-medium text-zinc-100">Feature</h3>
          <p className="mb-1 break-all text-zinc-500">{fingerprint || "…"} · {hasDictionary ? "Dictionary ready" : "Rebuild required"}</p>
          <div className="grid grid-cols-2 gap-2">
            <label>
              Hop
              <input
                className={`${fieldClass} mt-1`}
                type="number"
                value={draft.hop}
                onChange={(event) => setDraft({ ...draft, hop: Number(event.target.value) })}
                onBlur={() => api.applyRuntime({ feature: { hop: Math.round(draft.hop) } })}
              />
            </label>
            {FEATURE_FIELDS.map((key) => (
              <label key={key}>
                {key}
                {typeof draft[key] === "boolean" ? (
                  <select className={`${fieldClass} mt-1`} value={String(draft[key])} onChange={(event) => editFeature(key, event.target.value)}>
                    <option value="true">true</option>
                    <option value="false">false</option>
                  </select>
                ) : (
                  <input className={`${fieldClass} mt-1`} value={String(draft[key])} onChange={(event) => editFeature(key, event.target.value)} />
                )}
              </label>
            ))}
          </div>
          <button type="button" className={`${primaryButtonClass} mt-2`} onClick={() => void api.rebuildFeature(draft)}>
            Rebuild dictionary
          </button>
        </div>
        {(["solver", "decoder", "tracker"] as Group[]).map((group) => (
          <div key={group}>
            <h3 className="mb-1 font-medium capitalize text-zinc-100">{group}</h3>
            <div className="grid grid-cols-2 gap-2">
              {Object.entries(api.state.config[group]).map(([key, value]) => (
                <label key={key}>
                  {key}
                  <input
                    className={`${fieldClass} mt-1`}
                    defaultValue={String(value)}
                    key={`${group}-${key}-${String(value)}`}
                    onBlur={(event) => applyField(group, key, event.target.value)}
                  />
                </label>
              ))}
            </div>
          </div>
        ))}
        {fieldError ? <p className="text-amber-200">{fieldError}</p> : null}
        <button type="button" className={ghostButtonClass} onClick={() => api.resetConfig()}>
          Reset to defaults
        </button>
        <div>
          <h3 className="mb-1 font-medium text-zinc-100">Experiments</h3>
          <div className="flex flex-wrap gap-2">
            <input className={fieldClass} placeholder="Name" value={experimentName} onChange={(event) => setExperimentName(event.target.value)} />
            <button type="button" className={ghostButtonClass} onClick={() => api.saveExperiment(experimentName)}>
              Save
            </button>
            <button type="button" className={ghostButtonClass} onClick={() => api.exportExperimentsFile()}>
              Export
            </button>
            <label className={ghostButtonClass}>
              Import
              <input
                type="file"
                accept="application/json,.json"
                className="hidden"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  event.target.value = "";
                  if (!file) return;
                  void file.text().then((text) => api.importExperimentsFile(text));
                }}
              />
            </label>
          </div>
          <ul className="mt-2 space-y-1">
            {api.experiments.map((experiment) => (
              <li key={experiment.name} className="flex items-center justify-between gap-2">
                <span>{experiment.name}</span>
                <span className="flex gap-2">
                  <button type="button" onClick={() => api.loadExperiment(experiment.name)}>Load</button>
                  <button type="button" onClick={() => api.deleteExperiment(experiment.name)}>Delete</button>
                </span>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </Panel>
  );
}
