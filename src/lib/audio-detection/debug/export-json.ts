import pkg from "../../../../package.json";
import type { DetectorEvent, FrameSummary } from "@/lib/audio-detection/detector/detector";
import type { CellKey, CompiledDictionary, TraceRecord } from "@/lib/audio-detection/profiles/schema";
import type { DetectorConfig } from "@/lib/audio-detection/shared/config";
import { featureFingerprint } from "@/lib/audio-detection/shared/fingerprint";
import type { ColumnInfo, SolverBackendName } from "@/lib/audio-detection/shared/types";

export type TraceExportManifest = {
  format: "mesician-nnls-trace";
  version: 1;
  appVersion: string;
  exportedAt: string;
  profileId?: string;
  guitarProfileId?: string;
  detectorProfileId?: string;
  detectorRevision?: number;
  dictionaryId?: string;
  dictionarySha256?: string;
  featureFingerprint: string;
  config: DetectorConfig;
  backend: SolverBackendName;
  sourceSampleRate: number;
  analysisRate: 22050;
  fftSize: number;
  hop: number;
  frameRange: [number, number];
  timeRangeMs: [number, number];
  K: number;
  P: number;
  columnMap: ColumnInfo[];
  positionKeys: CellKey[];
};

export type TraceExportSource = TraceRecord | {
  summaries?: FrameSummary[];
  events: DetectorEvent[];
  activations?: Float32Array;
  config: DetectorConfig;
  backend: SolverBackendName;
  sourceSampleRate: number;
  K: number;
  P?: number;
  profileId?: string;
  guitarProfileId?: string;
  detectorProfileId?: string;
  detectorRevision?: number;
  dictionaryId?: string;
  annotations?: unknown;
};

function annotationsOf(trace: TraceExportSource): unknown {
  return "annotations" in trace ? trace.annotations : undefined;
}

function omitEmitted<T extends { emittedAtMs: number }>(value: T): Omit<T, "emittedAtMs"> {
  const copy: Omit<T, "emittedAtMs"> & { emittedAtMs?: number } = { ...value };
  delete copy.emittedAtMs;
  return copy;
}

function stripEvent(event: DetectorEvent): unknown {
  if (event.type === "chord") return { type: "chord", chord: omitEmitted(event.chord) };
  if (event.type === "detector_discontinuity") return { type: event.type, timeMs: event.timeMs, reason: event.reason };
  return { type: event.type, note: omitEmitted(event.note) };
}

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => stable(item));
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) sorted[key] = stable(record[key]);
    return sorted;
  }
  return value;
}

function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  }
  let binary = "";
  const chunk = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    const part = bytes.subarray(offset, Math.min(bytes.length, offset + chunk));
    let piece = "";
    for (let i = 0; i < part.length; i++) piece += String.fromCharCode(part[i]);
    binary += piece;
  }
  return btoa(binary);
}

async function sha256Bytes(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", copy);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function sliceActivations(data: Float32Array | undefined, from: number, to: number, width: number): Float32Array | undefined {
  if (!data || width <= 0) return undefined;
  const start = Math.max(0, from) * width;
  const end = Math.max(start, to * width);
  return data.subarray(Math.min(start, data.length), Math.min(end, data.length));
}

/**
 * JSON trace export. `exportedAt` is supplied by the caller so a repeated run
 * with the same trace is byte-identical. `emittedAtMs` is omitted.
 */
export async function buildTraceExport(
  trace: TraceExportSource,
  dict: CompiledDictionary | null,
  range: { from: number; to: number },
  opts: { includeActivations: boolean; maxBytes?: number; exportedAt: string },
): Promise<string> {
  const summaries = trace.summaries ?? [];
  const from = Math.max(0, Math.min(range.from, summaries.length));
  const to = Math.max(from, Math.min(range.to, summaries.length));
  const chosen = summaries.slice(from, to);
  const first = chosen[0];
  const last = chosen[chosen.length - 1];
  const timeRangeMs: [number, number] = [first?.timeMs ?? 0, last?.timeMs ?? 0];
  const startMs = timeRangeMs[0];
  const endMs = timeRangeMs[1];
  const events = trace.events.filter((event) => {
    const start = event.type === "chord" ? event.chord.startMs : event.type === "detector_discontinuity" ? event.timeMs : event.note.startMs;
    return start >= startMs && start <= endMs;
  });
  const fingerprint = dict?.featureFingerprint ?? (await featureFingerprint(trace.config.feature));
  const manifest: TraceExportManifest = {
    format: "mesician-nnls-trace",
    version: 1,
    appVersion: pkg.version,
    exportedAt: opts.exportedAt,
    profileId: trace.profileId,
    guitarProfileId: trace.guitarProfileId,
    detectorProfileId: trace.detectorProfileId,
    detectorRevision: trace.detectorRevision,
    dictionaryId: dict?.id ?? trace.dictionaryId,
    dictionarySha256: dict ? await sha256Bytes(new Uint8Array(dict.columns.buffer, dict.columns.byteOffset, dict.columns.byteLength)) : undefined,
    featureFingerprint: fingerprint,
    config: trace.config,
    backend: trace.backend,
    sourceSampleRate: trace.sourceSampleRate,
    analysisRate: 22050,
    fftSize: trace.config.feature.fftSize,
    hop: trace.config.feature.hop,
    frameRange: [from, to],
    timeRangeMs,
    K: trace.K,
    P: dict?.positionKeys.length ?? ("P" in trace && typeof trace.P === "number" ? trace.P : 0),
    columnMap: dict?.columnMap ?? [],
    positionKeys: dict?.positionKeys ?? [],
  };
  const body: Record<string, unknown> = {
    manifest,
    summaries: chosen,
    events: events.map((event) => stripEvent(event)),
  };
  const annotations = annotationsOf(trace);
  if (annotations !== undefined) body.annotations = annotations;
  if (opts.includeActivations && trace.activations) {
    const slice = sliceActivations(trace.activations, from, to, trace.K);
    if (slice && slice.length > 0) {
      const bytes = new Uint8Array(slice.buffer, slice.byteOffset, slice.byteLength);
      body.activations_b64 = bytesToBase64(bytes);
    }
  }
  const json = JSON.stringify(stable(body));
  const maxBytes = opts.maxBytes ?? 50 * 1024 * 1024;
  if (new TextEncoder().encode(json).byteLength > maxBytes) {
    throw new Error("Select a shorter range");
  }
  return json;
}
