import type { CreateProfileInput } from "@/lib/audio-detection/profiles/repository";
import type { PluckRecord, ProfileRecord } from "@/lib/audio-detection/profiles/schema";
import { presetToOpenMidi } from "@/lib/audio-detection/shared/tuning";
import type { InstrumentType, ProfileString, StringNumber } from "@/lib/audio-detection/shared/types";
import { TUNING_PRESETS } from "@/lib/tuner/tuning-presets";

export type ProfileFormValues = {
  name: string;
  instrumentType: InstrumentType;
  presetId: string;
  /** Open MIDI, string 6 → 1. */
  openMidi: number[];
  fretCount: number;
  /** Null uses `fretCount`. */
  perStringMaxFret: Array<number | null>;
  referenceA4Hz: number;
  deviceId?: string;
  deviceLabel?: string;
  channel: 0 | 1 | "mix";
  pickup: string;
  tone: string;
  micPlacement: string;
  notes: string;
  inputGain: number;
  storeAudio: boolean;
};

export function emptyProfileForm(presetId = "standard"): ProfileFormValues {
  return {
    name: "",
    instrumentType: "acoustic",
    presetId,
    openMidi: presetToOpenMidi(presetId),
    fretCount: 21,
    perStringMaxFret: [null, null, null, null, null, null],
    referenceA4Hz: 440,
    channel: 0,
    pickup: "",
    tone: "",
    micPlacement: "",
    notes: "",
    inputGain: 1,
    storeAudio: true,
  };
}

function orderedStrings(strings: ProfileString[]): ProfileString[] {
  return [...strings].sort((a, b) => b.string - a.string);
}

function matchingPreset(openMidi: number[]): string {
  const found = TUNING_PRESETS.find((preset) => {
    const midi = presetToOpenMidi(preset.id);
    return midi.length === openMidi.length && midi.every((value, index) => value === openMidi[index]);
  });
  return found?.id ?? "custom";
}

export function profileToFormValues(profile: ProfileRecord): ProfileFormValues {
  const strings = orderedStrings(profile.strings);
  const openMidi = strings.map((row) => row.openMidi);
  const fretCount = strings[0]?.maxFret ?? 21;
  return {
    name: profile.name,
    instrumentType: profile.instrumentType,
    presetId: matchingPreset(openMidi),
    openMidi,
    fretCount,
    perStringMaxFret: strings.map((row) => (row.maxFret === fretCount ? null : row.maxFret)),
    referenceA4Hz: profile.referenceA4Hz,
    deviceId: profile.input.deviceId,
    deviceLabel: profile.input.deviceLabel,
    channel: profile.input.channel,
    pickup: profile.setup.pickup ?? "",
    tone: profile.setup.tone ?? "",
    micPlacement: profile.setup.micPlacement ?? "",
    notes: profile.setup.notes ?? "",
    inputGain: profile.inputGain,
    storeAudio: profile.storeAudio,
  };
}

export function formStrings(values: ProfileFormValues): ProfileString[] {
  return values.openMidi.map((midi, index) => ({
    string: (6 - index) as StringNumber,
    openMidi: midi,
    maxFret: values.perStringMaxFret[index] ?? values.fretCount,
  }));
}

export function formToProfileInput(values: ProfileFormValues): CreateProfileInput {
  const optional = (value: string) => {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  };
  return {
    name: values.name.trim(),
    schemaVersion: 1,
    instrumentType: values.instrumentType,
    strings: formStrings(values),
    referenceA4Hz: values.referenceA4Hz,
    input: {
      deviceId: values.deviceId,
      deviceLabel: values.deviceLabel,
      channel: values.channel,
    },
    setup: {
      pickup: optional(values.pickup),
      tone: optional(values.tone),
      micPlacement: optional(values.micPlacement),
      notes: optional(values.notes),
    },
    inputGain: values.inputGain,
    storeAudio: values.storeAudio,
  };
}

/** Plucks whose pitch or fret no longer belongs on the edited profile. */
export function plucksNeedingRecapture(
  previous: ProfileString[],
  next: ProfileString[],
  plucks: PluckRecord[],
): PluckRecord[] {
  const before = new Map(previous.map((row) => [row.string, row]));
  const after = new Map(next.map((row) => [row.string, row]));
  return plucks.filter((pluck) => {
    const oldRow = before.get(pluck.string);
    const newRow = after.get(pluck.string);
    if (!oldRow || !newRow) return true;
    if (oldRow.openMidi !== newRow.openMidi) return true;
    return pluck.fret > newRow.maxFret;
  });
}
