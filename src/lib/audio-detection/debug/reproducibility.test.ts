import { afterEach, describe, expect, it, vi } from "vitest";
import { floatToInt16 } from "@/lib/audio-detection/calibration/pcm";
import type { DetectorEvent, FrameSummary } from "@/lib/audio-detection/detector/detector";
import { DetectionEngine } from "@/lib/audio-detection/nnls/engine";
import { createTsSolver } from "@/lib/audio-detection/nnls/solver-ts";
import type { CompiledDictionary } from "@/lib/audio-detection/profiles/schema";
import { DEFAULT_DETECTOR_CONFIG } from "@/lib/audio-detection/shared/config";
import { featureBinRange } from "@/lib/audio-detection/shared/fingerprint";
import { defaultProfileStrings, STANDARD_OPEN_MIDI } from "@/lib/audio-detection/shared/tuning";
import { synthRecording } from "../../../../scripts/nnls/synth-guitar";
import { buildFramesCsv, buildLongCsv } from "./export-csv";
import { buildTraceExport } from "./export-json";

const feature = DEFAULT_DETECTOR_CONFIG.feature;
const { F } = featureBinRange(feature);

function dictionary(fingerprint: string): CompiledDictionary {
  const K = 2;
  const columns = new Float32Array(F * K);
  columns[0] = 1;
  columns[F] = 1;
  return {
    id: "repro",
    profileId: "repro",
    featureFingerprint: fingerprint,
    builderVersion: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
    F,
    K,
    binLo: featureBinRange(feature).binLo,
    binHi: featureBinRange(feature).binHi,
    columns,
    columnNorms: new Float32Array([1, 1]),
    columnMap: [
      { string: 6, fret: 0, variant: "attack" },
      { string: 6, fret: 0, variant: "sustain" },
    ],
    positionKeys: ["6:0"],
    positionColumns: new Int32Array([0, 1]),
    weights: null,
    noiseFloor: null,
    noiseRms: 0,
    noiseNorm: 0,
    leakageThresholds: new Float32Array([0]),
    correlatedPairs: [],
    missingPositions: [],
    flaggedPositions: [],
    sourcePluckIds: [],
  };
}

function analyse(): {
  summaries: FrameSummary[];
  events: DetectorEvent[];
  activations: Float32Array;
  pcm: Int16Array;
  dict: CompiledDictionary;
} {
  const fingerprint = "repro-fp";
  const dict = dictionary(fingerprint);
  const profile = { strings: defaultProfileStrings(STANDARD_OPEN_MIDI, 0), referenceA4Hz: 440 };
  const recording = synthRecording(
    [{ string: 6, fret: 0, startSec: 0.02, durSec: 0.2, velocity: 0.4, phase: 0.3 }],
    0.35,
    profile,
    feature.analysisRate,
    11,
  );
  const engine = new DetectionEngine({
    dictionary: dict,
    profile: { id: "repro", ...profile },
    config: DEFAULT_DETECTOR_CONFIG,
    featureFingerprint: fingerprint,
    solver: createTsSolver(dict.F, dict.K, () => 0),
    sourceRate: feature.analysisRate,
    mode: "offline",
    now: () => 0,
  });
  const summaries: FrameSummary[] = [];
  const events: DetectorEvent[] = [];
  const columns: Float32Array[] = [];
  engine.pushChunk(
    { data: recording.pcm, startSample: 0, ctxFrameAtStart: 0, gap: false },
    {
      onSummary: (summary) => summaries.push(summary),
      onEvent: (event) => events.push(event),
      onFrameData: (_index, h) => columns.push(Float32Array.from(h)),
    },
  );
  const activations = new Float32Array(summaries.length * dict.K);
  columns.forEach((column, index) => activations.set(column, index * dict.K));
  return { summaries, events, activations, pcm: floatToInt16(recording.pcm), dict };
}

describe("export reproducibility", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("repeats a synthetic ts-solver export byte for byte", async () => {
    vi.spyOn(performance, "now").mockReturnValue(0);
    const exportedAt = "2026-06-01T00:00:00.000Z";
    const run = async () => {
      const result = analyse();
      const trace = {
        sourceSampleRate: feature.analysisRate,
        durationMs: 350,
        frames: result.summaries.length,
        pcm: result.pcm,
        config: DEFAULT_DETECTOR_CONFIG,
        backend: "ts" as const,
        K: result.dict.K,
        P: 1,
        summaries: result.summaries,
        events: result.events,
        activations: result.activations,
        profileId: "repro",
        dictionaryId: result.dict.id,
      };
      const json = await buildTraceExport(trace, result.dict, { from: 0, to: result.summaries.length }, {
        includeActivations: true,
        exportedAt,
      });
      return {
        json,
        longCsv: buildLongCsv(trace, result.dict, { from: 0, to: result.summaries.length }),
        framesCsv: buildFramesCsv(trace, { from: 0, to: result.summaries.length }),
      };
    };
    const first = await run();
    const second = await run();
    expect(first.json).toBe(second.json);
    expect(first.longCsv).toBe(second.longCsv);
    expect(first.framesCsv).toBe(second.framesCsv);
    expect(first.json.length).toBeGreaterThan(100);
  });
});
