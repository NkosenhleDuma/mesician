import { b64ToBytes, typedToB64 } from "@/lib/audio-detection/profiles/export";
import type { ChordAudioRecord, ChordDatasetRecord, ChordRuntimeSample, ChordTakeRecord } from "@/lib/audio-detection/profiles/schema";

export type ChordBundle = {
  format: "mesician-chord-dataset";
  schemaVersion: 1;
  dataset: ChordDatasetRecord;
  takes: ChordTakeRecord[];
  audio: Array<{ id: string; datasetId: string; sampleRate: 22050; pcm_b64: string }>;
};

export function serialiseChordBundle(dataset: ChordDatasetRecord, takes: readonly ChordTakeRecord[], audio: readonly ChordAudioRecord[]): string {
  return JSON.stringify({
    format: "mesician-chord-dataset",
    schemaVersion: 1,
    dataset,
    takes,
    audio: audio.map((row) => ({ id: row.id, datasetId: row.datasetId, sampleRate: 22050 as const, pcm_b64: typedToB64(row.pcm) })),
  });
}

export function parseChordBundle(json: string): { dataset: ChordDatasetRecord; takes: ChordTakeRecord[]; audio: ChordAudioRecord[] } {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    throw new Error("chord bundle is not JSON");
  }
  if (!value || typeof value !== "object") throw new Error("chord bundle is incomplete");
  const bundle = value as Partial<ChordBundle>;
  if (bundle.format !== "mesician-chord-dataset" || !bundle.dataset || !bundle.takes || !bundle.audio) {
    throw new Error("chord bundle failed validation");
  }
  return {
    dataset: bundle.dataset,
    takes: bundle.takes,
    audio: bundle.audio.map((row) => ({
      id: row.id,
      datasetId: row.datasetId,
      sampleRate: 22050,
      pcm: int16FromB64(row.pcm_b64),
    })),
  };
}

export function serialiseRuntimeSample(sample: ChordRuntimeSample): string {
  return JSON.stringify(sample);
}

function int16FromB64(value: string): Int16Array {
  const bytes = b64ToBytes(value);
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Int16Array(copy.buffer);
}
