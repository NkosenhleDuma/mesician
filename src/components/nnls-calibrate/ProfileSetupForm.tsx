"use client";

import { useState } from "react";
import type { AudioInputInfo } from "@/lib/audio-detection/capture/input-devices";
import type { ChannelSelect } from "@/lib/audio-detection/capture/pcm-stream-capture";
import {
  emptyProfileForm,
  type ProfileFormValues,
} from "@/lib/audio-detection/calibration/profile-form";
import { noteName, presetToOpenMidi } from "@/lib/audio-detection/shared/tuning";
import type { InstrumentType } from "@/lib/audio-detection/shared/types";
import { TUNING_PRESETS } from "@/lib/tuner/tuning-presets";
import type { AudioSessionState } from "./useAudioSession";
import { fieldClass, ghostButtonClass, primaryButtonClass } from "./ui";

const MIDI_CHOICES = Array.from({ length: 64 - 28 + 1 }, (_, index) => {
  const midi = 28 + index;
  return { midi, label: noteName(midi) };
});

export function ProfileSetupForm({
  initial,
  sessionState,
  inputs,
  error,
  submitting,
  onStartAudio,
  onSubmit,
  onCancel,
}: {
  initial?: ProfileFormValues;
  sessionState: AudioSessionState;
  inputs: AudioInputInfo[];
  error?: string;
  submitting: boolean;
  onStartAudio: (deviceId: string | undefined, channel: ChannelSelect, inputGain: number) => void;
  onSubmit: (values: ProfileFormValues) => void;
  onCancel?: () => void;
}) {
  const [values, setValues] = useState<ProfileFormValues>(initial ?? emptyProfileForm());
  const [formError, setFormError] = useState<string | null>(null);
  const audioReady = sessionState === "running";
  const presets: Array<{ id: string; name: string }> =
    values.presetId === "custom" ? [...TUNING_PRESETS, { id: "custom", name: "Custom" }] : TUNING_PRESETS;

  const patch = (partial: Partial<ProfileFormValues>) => setValues((current) => ({ ...current, ...partial }));

  return (
    <form
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        const name = values.name.trim();
        if (!name) {
          setFormError("Name is required.");
          return;
        }
        if (values.referenceA4Hz < 415 || values.referenceA4Hz > 466) {
          setFormError("A4 must be between 415 and 466 Hz.");
          return;
        }
        setFormError(null);
        const selected = inputs.find((device) => device.deviceId === values.deviceId);
        onSubmit({ ...values, name, deviceLabel: selected?.label || values.deviceLabel });
      }}
    >
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          className={primaryButtonClass}
          onClick={() => onStartAudio(values.deviceId, values.channel, values.inputGain)}
        >
          {sessionState === "opening" ? "Starting…" : audioReady ? "Audio running" : "Start audio"}
        </button>
        <span className="text-sm text-zinc-400">
          {audioReady ? "Device names are available." : "Start audio before choosing a device. Labels need permission."}
        </span>
      </div>

      <label className="block space-y-1 text-sm text-zinc-300">
        Name
        <input
          className={fieldClass}
          value={values.name}
          required
          onChange={(event) => patch({ name: event.target.value })}
        />
      </label>

      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block space-y-1 text-sm text-zinc-300">
          Instrument
          <select
            className={fieldClass}
            value={values.instrumentType}
            onChange={(event) => patch({ instrumentType: event.target.value as InstrumentType })}
          >
            <option value="acoustic">Acoustic</option>
            <option value="electric">Electric</option>
          </select>
        </label>
        <label className="block space-y-1 text-sm text-zinc-300">
          Tuning
          <select
            className={fieldClass}
            value={values.presetId}
            onChange={(event) => {
              const presetId = event.target.value;
              if (presetId === "custom") {
                patch({ presetId });
                return;
              }
              patch({ presetId, openMidi: presetToOpenMidi(presetId) });
            }}
          >
            {presets.map((preset) => (
              <option key={preset.id} value={preset.id}>
                {preset.name}
              </option>
            ))}
          </select>
        </label>
      </div>

      <div className="space-y-2">
        <p className="text-xs uppercase tracking-wide text-zinc-500">Strings, low to high</p>
        {values.openMidi.map((midi, index) => (
          <div key={index} className="grid grid-cols-[5rem_1fr_6rem] items-center gap-2">
            <span className="text-sm text-zinc-300">String {6 - index}</span>
            <select
              className={fieldClass}
              value={midi}
              aria-label={`String ${6 - index} note`}
              onChange={(event) => {
                const openMidi = values.openMidi.slice();
                openMidi[index] = Number(event.target.value);
                patch({ openMidi, presetId: "custom" });
              }}
            >
              {MIDI_CHOICES.map((choice) => (
                <option key={choice.midi} value={choice.midi}>
                  {choice.label}
                </option>
              ))}
            </select>
            <input
              className={fieldClass}
              type="number"
              min={0}
              max={30}
              aria-label={`String ${6 - index} max fret`}
              placeholder={String(values.fretCount)}
              value={values.perStringMaxFret[index] ?? ""}
              onChange={(event) => {
                const perStringMaxFret = values.perStringMaxFret.slice();
                perStringMaxFret[index] = event.target.value === "" ? null : Number(event.target.value);
                patch({ perStringMaxFret });
              }}
            />
          </div>
        ))}
      </div>

      <div className="grid gap-3 sm:grid-cols-3">
        <label className="block space-y-1 text-sm text-zinc-300">
          Fret count
          <input
            className={fieldClass}
            type="number"
            min={0}
            max={30}
            value={values.fretCount}
            onChange={(event) => patch({ fretCount: Number(event.target.value) })}
          />
        </label>
        <label className="block space-y-1 text-sm text-zinc-300">
          A4 (Hz)
          <input
            className={fieldClass}
            type="number"
            min={415}
            max={466}
            value={values.referenceA4Hz}
            onChange={(event) => patch({ referenceA4Hz: Number(event.target.value) })}
          />
        </label>
        <label className="block space-y-1 text-sm text-zinc-300">
          Channel
          <select
            className={fieldClass}
            value={String(values.channel)}
            onChange={(event) => {
              const raw = event.target.value;
              const channel: ChannelSelect = raw === "mix" ? "mix" : raw === "1" ? 1 : 0;
              patch({ channel });
            }}
          >
            <option value="0">0 / left</option>
            <option value="1">1 / right</option>
            <option value="mix">Mix</option>
          </select>
        </label>
      </div>

      <label className="block space-y-1 text-sm text-zinc-300">
        Input device
        <select
          className={fieldClass}
          disabled={!audioReady}
          value={values.deviceId ?? ""}
          onChange={(event) => patch({ deviceId: event.target.value || undefined })}
        >
          <option value="">{audioReady ? "Default device" : "Start audio to see devices"}</option>
          {inputs.map((device) => (
            <option key={device.deviceId} value={device.deviceId}>
              {device.label || device.deviceId}
            </option>
          ))}
        </select>
      </label>

      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block space-y-1 text-sm text-zinc-300">
          Pickup
          <input className={fieldClass} value={values.pickup} onChange={(event) => patch({ pickup: event.target.value })} />
        </label>
        <label className="block space-y-1 text-sm text-zinc-300">
          Tone
          <input className={fieldClass} value={values.tone} onChange={(event) => patch({ tone: event.target.value })} />
        </label>
        <label className="block space-y-1 text-sm text-zinc-300">
          Mic placement
          <input
            className={fieldClass}
            value={values.micPlacement}
            onChange={(event) => patch({ micPlacement: event.target.value })}
          />
        </label>
        <label className="block space-y-1 text-sm text-zinc-300">
          Notes
          <input className={fieldClass} value={values.notes} onChange={(event) => patch({ notes: event.target.value })} />
        </label>
      </div>

      <label className="flex items-center gap-2 text-sm text-zinc-300">
        <input
          type="checkbox"
          checked={values.storeAudio}
          onChange={(event) => patch({ storeAudio: event.target.checked })}
        />
        Store raw audio
      </label>

      {formError || error ? <p className="text-sm text-red-300">{formError || error}</p> : null}

      <div className="flex flex-wrap gap-2">
        <button type="submit" className={primaryButtonClass} disabled={submitting}>
          {submitting ? "Saving…" : initial ? "Save setup" : "Create profile"}
        </button>
        {onCancel ? (
          <button type="button" className={ghostButtonClass} onClick={onCancel}>
            Cancel
          </button>
        ) : null}
      </div>
    </form>
  );
}
