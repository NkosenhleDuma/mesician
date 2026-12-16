import { describe, expect, it } from "vitest";
import { DEFAULT_DETECTOR_CONFIG } from "@/lib/audio-detection/shared/config";
import type { TraceRecord } from "@/lib/audio-detection/profiles/schema";
import { buildFramesCsv, buildLongCsv, buildWav } from "./export-csv";
import { buildTraceExport } from "./export-json";

function trace(): TraceRecord {
  return {
    id: "t",
    name: "take",
    createdAt: "2026-01-01T00:00:00.000Z",
    source: "offline",
    sourceSampleRate: 22050,
    pcm: Int16Array.from([0, 1000, -1000]),
    guitarProfileId: "g1",
    detectorProfileId: "d1",
    detectorRevision: 4,
    durationMs: 30,
    config: DEFAULT_DETECTOR_CONFIG,
    backend: "ts",
    frames: 1,
    K: 1,
    activations: Float32Array.from([0.5]),
    summaries: [
      {
        frameIndex: 0,
        timeMs: 10,
        gapBefore: false,
        rms: 0.1,
        solverStatus: "ok",
        iterations: 2,
        converged: true,
        kkt: 0.01,
        objective: 0.2,
        relativeResidual: 0.05,
        gated: false,
        positions: [{ key: "6:0", activation: 0.5, rel: 0.2, score: 0.4, margin: 0.1, state: "candidate" }],
        pitches: [],
        timings: { featureMs: 1, solverMs: 2, decodeMs: 0.5 },
      },
    ],
    events: [
      {
        type: "note_on",
        note: {
          id: "n1",
          pitchMidi: 40,
          startMs: 10,
          source: "nnls",
          positionStatus: "verified",
          position: { string: 6, fret: 0, pitchMidi: 40 },
          emittedAtMs: 12345,
        },
      },
    ],
  };
}

describe("trace export", () => {
  it("strips emittedAtMs and repeats byte-for-byte", async () => {
    const row = trace();
    const first = await buildTraceExport(row, null, { from: 0, to: 1 }, { includeActivations: true, exportedAt: "2026-01-01T00:00:00.000Z" });
    const second = await buildTraceExport(row, null, { from: 0, to: 1 }, { includeActivations: true, exportedAt: "2026-01-01T00:00:00.000Z" });
    expect(first).toBe(second);
    expect(first).not.toContain("emittedAtMs");
    expect(first).toContain("mesician-nnls-trace");
    expect(first).toContain("\"guitarProfileId\":\"g1\"");
    expect(first).toContain("\"detectorProfileId\":\"d1\"");
    expect(first).toContain("\"detectorRevision\":4");
    expect(buildLongCsv(row, null, { from: 0, to: 1 })).toContain("6,0,0.5");
    expect(buildFramesCsv(row, { from: 0, to: 1 })).toContain("ok,2");
    expect(buildWav(row, { from: 0, to: 1 }).size).toBeGreaterThan(44);
  });

  it("refuses an export over the size cap", async () => {
    await expect(
      buildTraceExport(trace(), null, { from: 0, to: 1 }, { includeActivations: true, maxBytes: 8, exportedAt: "2026-01-01T00:00:00.000Z" }),
    ).rejects.toThrow("Select a shorter range");
  });
});
