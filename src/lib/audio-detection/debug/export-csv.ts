import { int16ToFloat } from "@/lib/audio-detection/calibration/pcm";
import { encodeWavInt16 } from "@/lib/audio-detection/dsp/wav";
import type { DetectorEvent, FrameSummary } from "@/lib/audio-detection/detector/detector";
import type { CellKey, CompiledDictionary, TraceRecord } from "@/lib/audio-detection/profiles/schema";
import { parsePositionKey } from "@/lib/audio-detection/shared/tuning";

type ExportSource = TraceRecord | {
  summaries?: FrameSummary[];
  events: DetectorEvent[];
  pcm?: Int16Array;
  sourceSampleRate: number;
  durationMs: number;
  frames: number;
  positionActivations?: Float32Array;
  P?: number;
  annotations?: unknown;
};

function csvCell(value: string | number | boolean): string {
  const text = String(value);
  if (/[",\n]/.test(text)) return `"${text.replaceAll('"', '""')}"`;
  return text;
}

function line(cells: Array<string | number | boolean>): string {
  return cells.map((cell) => csvCell(cell)).join(",");
}

function confirmedAt(events: readonly DetectorEvent[], timeMs: number): Array<{ key: string }> {
  const open = new Map<string, { key: string }>();
  for (const event of events) {
    if (event.type === "chord" || event.type === "detector_discontinuity") continue;
    if (event.type === "note_off") {
      const end = event.note.endMs ?? event.note.startMs;
      if (end <= timeMs) open.delete(event.note.id);
      continue;
    }
    if (event.note.startMs > timeMs) continue;
    const position = event.note.position;
    if (event.note.positionStatus !== "verified" || !position) {
      open.delete(event.note.id);
      continue;
    }
    open.set(event.note.id, { key: `${position.string}:${position.fret}` });
  }
  return [...open.values()];
}

function expectedCell(annotations: unknown, frame: number, key: string): string {
  if (!annotations || typeof annotations !== "object") return "";
  const record = annotations as { expected?: Array<{ frame?: number; key?: string }> };
  if (!Array.isArray(record.expected)) return "";
  return record.expected.some((item) => item.frame === frame && item.key === key) ? "1" : "0";
}

/** One row per inspected or confirmed position. `expected` is empty until M4 annotations exist. */
export function buildLongCsv(
  trace: ExportSource,
  dict: CompiledDictionary | null,
  range: { from: number; to: number },
  annotations?: unknown,
): string {
  const summaries = (trace.summaries ?? []).slice(range.from, range.to);
  const labels = annotations ?? ("annotations" in trace ? trace.annotations : undefined);
  const rows = [line(["frame", "timeMs", "string", "fret", "activation", "score", "state", "expected"])];
  const P = dict?.positionKeys.length ?? ("P" in trace ? trace.P : 0);
  const positionActivations = "positionActivations" in trace ? trace.positionActivations : undefined;
  for (let local = 0; local < summaries.length; local++) {
    const summary = summaries[local];
    const seen = new Set<string>();
    for (const position of summary.positions) {
      seen.add(position.key);
      const parsed = safeKey(position.key);
      rows.push(
        line([
          summary.frameIndex,
          summary.timeMs,
          parsed?.string ?? "",
          parsed?.fret ?? "",
          position.activation,
          position.score,
          position.state,
          expectedCell(labels, summary.frameIndex, position.key),
        ]),
      );
    }
    for (const note of confirmedAt(trace.events, summary.timeMs)) {
      if (!note.key || seen.has(note.key)) continue;
      const parsed = safeKey(note.key);
      const index = dict?.positionKeys.indexOf(note.key as CellKey) ?? -1;
      const width = P ?? 0;
      const activation =
        index >= 0 && width > 0 && positionActivations
          ? positionActivations[(range.from + local) * width + index]
          : "";
      rows.push(
        line([
          summary.frameIndex,
          summary.timeMs,
          parsed?.string ?? "",
          parsed?.fret ?? "",
          activation,
          "",
          "confirmed",
          expectedCell(labels, summary.frameIndex, note.key),
        ]),
      );
    }
  }
  return rows.join("\n");
}

export function buildFramesCsv(trace: ExportSource, range: { from: number; to: number }): string {
  const summaries = (trace.summaries ?? []).slice(range.from, range.to);
  const rows = [
    line(["frame", "timeMs", "rms", "status", "iterations", "kkt", "objective", "relResidual", "featureMs", "solverMs", "decodeMs", "gapBefore"]),
  ];
  for (const summary of summaries) rows.push(frameRow(summary));
  return rows.join("\n");
}

function frameRow(summary: FrameSummary): string {
  return line([
    summary.frameIndex,
    summary.timeMs,
    summary.rms,
    summary.solverStatus,
    summary.iterations,
    summary.kkt,
    summary.objective,
    summary.relativeResidual,
    summary.timings.featureMs,
    summary.timings.solverMs,
    summary.timings.decodeMs,
    summary.gapBefore,
  ]);
}

/** Source-rate WAV for the frame range. A full range keeps the whole take. */
export function buildWav(trace: ExportSource, range: { from: number; to: number }): Blob {
  if (!trace.pcm) throw new Error("This trace has no audio");
  const summaries = trace.summaries ?? [];
  const from = Math.max(0, range.from);
  const to = Math.min(summaries.length, range.to);
  let pcm = trace.pcm;
  if (summaries.length > 0 && !(from <= 0 && to >= summaries.length)) {
    const startMs = summaries[Math.min(from, summaries.length - 1)]?.timeMs ?? 0;
    const endIndex = Math.max(from, Math.min(summaries.length, to) - 1);
    const endMs = summaries[endIndex]?.timeMs ?? trace.durationMs;
    const start = Math.max(0, Math.floor((startMs / 1000) * trace.sourceSampleRate));
    const end = Math.min(pcm.length, Math.ceil((endMs / 1000) * trace.sourceSampleRate));
    pcm = pcm.subarray(start, Math.max(start, end));
  }
  const encoded = encodeWavInt16([int16ToFloat(pcm)], trace.sourceSampleRate);
  return new Blob([encoded], { type: "audio/wav" });
}

function safeKey(key: string): { string: number; fret: number } | null {
  try {
    return parsePositionKey(key);
  } catch {
    return null;
  }
}
