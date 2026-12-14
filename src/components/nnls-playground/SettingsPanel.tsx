"use client";

import { useEffect, useState } from "react";
import { fieldClass, ghostButtonClass, primaryButtonClass } from "@/components/nnls-calibrate/ui";
import { mergeDetectorConfig, type DeepPartial, type DetectorConfig } from "@/lib/audio-detection/shared/config";
import {
  DETECTOR_SETTINGS,
  effectLabel,
  frameSpanMs,
  settingValue,
  type DetectorSetting,
  type SettingValue,
} from "@/lib/audio-detection/shared/detector-settings";
import { featureFingerprint } from "@/lib/audio-detection/shared/fingerprint";
import { usePlayground } from "./context";
import { Panel } from "./Panel";

function cloneConfig(config: DetectorConfig): DetectorConfig {
  return {
    feature: { ...config.feature },
    solver: { ...config.solver },
    decoder: { ...config.decoder },
    tracker: { ...config.tracker },
  };
}

function writeSetting(config: DetectorConfig, setting: DetectorSetting, value: SettingValue): DetectorConfig {
  const group = { ...config[setting.group], [setting.key]: value };
  return { ...config, [setting.group]: group };
}

export function SettingsPanel() {
  const api = usePlayground();
  const [draft, setDraft] = useState<DetectorConfig>(() => cloneConfig(api.state.config));
  const [fingerprint, setFingerprint] = useState("");
  const [dictionaryFingerprint, setDictionaryFingerprint] = useState("");
  const [fieldError, setFieldError] = useState<string | null>(null);

  useEffect(() => {
    setDraft(cloneConfig(api.state.config));
    // Slider edits update the store without changing the epoch. Resetting here would wipe a feature draft.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api.state.configEpoch]);

  useEffect(() => {
    let cancelled = false;
    void featureFingerprint(draft.feature).then(async (next) => {
      const dict = api.state.profileId ? await api.repo.getDictionary(api.state.profileId, next) : undefined;
      if (!cancelled) {
        setFingerprint(next);
        setDictionaryFingerprint(dict?.featureFingerprint ?? api.dictionary?.featureFingerprint ?? "");
      }
    });
    return () => {
      cancelled = true;
    };
  }, [api.dictionary, api.repo, api.state.profileId, draft.feature]);

  const commit = (setting: DetectorSetting, value: SettingValue) => {
    const next = writeSetting(draft, setting, value);
    const partial = { [setting.group]: { [setting.key]: value } } as DeepPartial<DetectorConfig>;
    try {
      mergeDetectorConfig(draft, partial);
    } catch (err) {
      setFieldError(err instanceof Error ? err.message : String(err));
      return;
    }
    setFieldError(null);
    setDraft(next);
    if (setting.effect.dictionary && setting.key !== "hop") return;
    api.applyRuntime(partial);
  };

  const blocked = Boolean(api.dictionary) && fingerprint !== "" && fingerprint !== (api.dictionary?.featureFingerprint ?? dictionaryFingerprint);

  return (
    <Panel
      title="Settings"
      extra={
        <span className="text-xs text-zinc-400">
          {api.state.detectorDirty ? "Unsaved" : "Saved"}
          {api.state.configRevision > api.state.appliedRevision ? " · sending" : ""}
        </span>
      }
    >
      <div className="space-y-3 text-xs text-zinc-300" onPointerUp={() => api.flushConfig()} onPointerCancel={() => api.flushConfig()}>
        <p className="break-all text-zinc-500">
          {fingerprint || "…"} · {blocked ? "Dictionary mismatch — rebuild before this feature grid can run" : "Dictionary matches"}
        </p>
        {(["feature", "solver", "decoder", "tracker"] as const).map((group) => (
          <div key={group}>
            <h3 className="mb-1 font-medium capitalize text-zinc-100">{group}</h3>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {DETECTOR_SETTINGS.filter((setting) => setting.group === group).map((setting) => (
                <SettingControl
                  key={`${setting.group}.${setting.key}`}
                  setting={setting}
                  value={settingValue(draft, setting)}
                  hop={draft.feature.hop}
                  onCommit={(value) => commit(setting, value)}
                />
              ))}
            </div>
          </div>
        ))}
        {fieldError ? <p className="text-amber-200">{fieldError}</p> : null}
        <button type="button" className={primaryButtonClass} disabled={!blocked && fingerprint === api.dictionary?.featureFingerprint} onClick={() => void api.rebuildFeature(draft.feature)}>
          Rebuild dictionary
        </button>
        <button type="button" className={ghostButtonClass} onClick={() => api.revertDetector()}>
          Revert
        </button>
      </div>
    </Panel>
  );
}

function SettingControl({
  setting,
  value,
  hop,
  onCommit,
}: {
  setting: DetectorSetting;
  value: SettingValue;
  hop: number;
  onCommit: (value: SettingValue) => void;
}) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  const span = setting.frameCount && typeof value === "number" ? frameSpanMs(value, hop) : null;

  const commitText = () => {
    if (setting.kind === "boolean") return;
    if (setting.kind === "enum") {
      onCommit(text);
      return;
    }
    const parsed = Number(text);
    if (!Number.isFinite(parsed)) return;
    const next = setting.numericOnly || setting.min === undefined ? parsed : Math.min(setting.max ?? parsed, Math.max(setting.min, parsed));
    onCommit(next);
  };

  return (
    <label className="block" title={`${setting.explanation} ${effectLabel(setting.effect)}`}>
      <span className="text-zinc-200">
        {setting.label}
        {setting.unit ? <span className="text-zinc-500"> ({setting.unit})</span> : null}
      </span>
      {setting.kind === "boolean" ? (
        <input className="ml-2" type="checkbox" checked={value === true} onChange={(event) => onCommit(event.target.checked)} />
      ) : setting.kind === "enum" ? (
        <select
          className={`${fieldClass} mt-1`}
          value={String(value)}
          onChange={(event) => onCommit(typeof value === "number" ? Number(event.target.value) : event.target.value)}
        >
          {(setting.options ?? []).map((option) => (
            <option key={option} value={option}>
              {option}
            </option>
          ))}
        </select>
      ) : (
        <span className="mt-1 flex flex-col gap-1">
          {setting.numericOnly ? null : (
            <input
              type="range"
              min={setting.log ? 0 : setting.min}
              max={setting.log ? 1 : setting.max}
              step={setting.log ? 0.001 : setting.step}
              value={
                setting.log && typeof value === "number" && setting.min && setting.max
                  ? (Math.log(Math.max(value, setting.min)) - Math.log(setting.min)) / (Math.log(setting.max) - Math.log(setting.min))
                  : typeof value === "number"
                    ? value
                    : 0
              }
              onChange={(event) => {
                if (setting.log && setting.min && setting.max) {
                  const t = Number(event.target.value);
                  onCommit(Math.exp(Math.log(setting.min) + t * (Math.log(setting.max) - Math.log(setting.min))));
                  return;
                }
                onCommit(Number(event.target.value));
              }}
            />
          )}
          <input
            className={fieldClass}
            value={text}
            onChange={(event) => setText(event.target.value)}
            onBlur={commitText}
            onKeyDown={(event) => {
              if (event.key === "Enter") commitText();
            }}
          />
        </span>
      )}
      <span className="mt-1 block text-zinc-500">
        {setting.explanation}
        {span != null ? ` About ${span.toFixed(0)} ms at this hop.` : ""} {effectLabel(setting.effect)}.
      </span>
    </label>
  );
}
