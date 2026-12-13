import { describe, expect, it } from "vitest";
import { defaultProfileStrings } from "@/lib/audio-detection/shared/tuning";
import type { Intensity } from "@/lib/audio-detection/shared/types";
import type { CellKey, CompiledDictionary, PluckRecord, ProfileRecord } from "./schema";
import { computeCoverage, deriveProfileStatus, type CellCoverage, type CellState } from "./status";

const FINGERPRINT = "f1-current";

function profile(patch: Partial<ProfileRecord> = {}): ProfileRecord {
  return {
    id: "profile",
    name: "Guitar",
    schemaVersion: 1,
    instrumentType: "acoustic",
    strings: defaultProfileStrings(undefined, 0),
    referenceA4Hz: 440,
    input: { channel: 0 },
    setup: {},
    inputGain: 1,
    featureFingerprint: FINGERPRINT,
    status: "draft",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    skippedCells: [],
    storeAudio: true,
    ...patch,
  };
}

function pluck(patch: Partial<PluckRecord> & Pick<PluckRecord, "string" | "fret" | "intensity">): PluckRecord {
  return {
    id: patch.id ?? `${patch.string}:${patch.fret}:${patch.intensity}`,
    profileId: "profile",
    accepted: false,
    flagged: false,
    flagReasons: [],
    quality: {
      peak: 0.4,
      clippedSource: false,
      sustainRms: 0.1,
      snrDb: 30,
      sustainMs: 400,
      yinHz: 110,
      centsErr: 0,
      yinConf: 0.9,
      harmonicPurity: 0.9,
      secondOnset: false,
    },
    F: 4,
    featureFingerprint: FINGERPRINT,
    attackFrames: new Float32Array(4),
    attackCount: 1,
    sustainFrames: new Float32Array(4),
    sustainCount: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
    ...patch,
  };
}

function dictionary(fingerprint = FINGERPRINT): CompiledDictionary {
  return {
    id: "dict",
    profileId: "profile",
    featureFingerprint: fingerprint,
    builderVersion: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
    F: 4,
    K: 0,
    binLo: 0,
    binHi: 3,
    columns: new Float32Array(0),
    columnNorms: new Float32Array(0),
    columnMap: [],
    positionKeys: [],
    positionColumns: new Int32Array(0),
    weights: null,
    noiseFloor: null,
    noiseRms: 0,
    noiseNorm: 0,
    leakageThresholds: new Float32Array(0),
    correlatedPairs: [],
    missingPositions: [],
    flaggedPositions: [],
    sourcePluckIds: [],
  };
}

const INTENSITIES: Intensity[] = ["soft", "normal", "hard"];

describe("computeCoverage", () => {
  it("covers every cell state", () => {
    const guitar = profile({ skippedCells: ["2:0"] });
    const plucks = [
      pluck({ string: 5, fret: 0, intensity: "soft", accepted: true }),
      pluck({ string: 4, fret: 0, intensity: "soft", accepted: true }),
      pluck({ string: 4, fret: 0, intensity: "normal", accepted: true }),
      pluck({ string: 4, fret: 0, intensity: "hard", accepted: true }),
      pluck({ string: 3, fret: 0, intensity: "normal", flagged: true, flagReasons: ["impure"] }),
      pluck({ string: 3, fret: 0, intensity: "soft", accepted: true }),
      pluck({ string: 1, fret: 0, intensity: "normal", accepted: true, needsRecapture: true }),
    ];
    const coverage = computeCoverage(guitar, plucks);
    const states = new Map<CellKey, CellState>();
    for (const [key, cell] of coverage) states.set(key, cell.state);
    expect(states.get("6:0")).toBe("empty");
    expect(states.get("5:0")).toBe("partial");
    expect(states.get("4:0")).toBe("complete");
    expect(states.get("3:0")).toBe("flagged");
    expect(states.get("2:0")).toBe("skipped");
    expect(states.get("1:0")).toBe("empty");
    expect(coverage.get("5:0")?.slots.soft).toBe("accepted");
    expect(coverage.get("5:0")?.slots.normal).toBe("none");
    expect(coverage.get("3:0")?.slots.normal).toBe("flagged-pending");
  });

  it("keeps a flagged pluck accepted once the user accepts it", () => {
    const guitar = profile();
    const coverage = computeCoverage(guitar, [
      pluck({
        string: 6,
        fret: 0,
        intensity: "normal",
        accepted: true,
        flagged: true,
        flagReasons: ["octave-error"],
      }),
    ]);
    expect(coverage.get("6:0")?.slots.normal).toBe("accepted");
  });
});

describe("deriveProfileStatus", () => {
  function cells(state: CellState): Map<CellKey, CellCoverage> {
    return new Map([
      [
        "6:0",
        {
          key: "6:0",
          string: 6,
          fret: 0,
          slots: { soft: "accepted", normal: "accepted", hard: "accepted" },
          state,
        },
      ],
    ]);
  }

  const cases: Array<{
    name: string;
    profileFingerprint?: string;
    dictFingerprint?: string | null;
    state: CellState;
    expected: "draft" | "ready" | "incompatible";
  }> = [
    { name: "complete with a current dictionary", state: "complete", expected: "ready" },
    { name: "complete without a dictionary", state: "complete", dictFingerprint: null, expected: "draft" },
    { name: "partial coverage", state: "partial", expected: "draft" },
    { name: "flagged coverage", state: "flagged", expected: "draft" },
    { name: "empty coverage", state: "empty", expected: "draft" },
    { name: "skipped coverage", state: "skipped", expected: "draft" },
    {
      name: "profile fingerprint differs",
      state: "complete",
      profileFingerprint: "f1-old",
      expected: "incompatible",
    },
    {
      name: "dictionary fingerprint differs",
      state: "complete",
      dictFingerprint: "f1-old",
      expected: "incompatible",
    },
  ];

  it.each(cases)("$name → $expected", ({ profileFingerprint, dictFingerprint, state, expected }) => {
    const guitar = profile({ featureFingerprint: profileFingerprint ?? FINGERPRINT });
    const dict = dictFingerprint === null ? undefined : dictionary(dictFingerprint ?? FINGERPRINT);
    expect(deriveProfileStatus(guitar, cells(state), dict, FINGERPRINT)).toBe(expected);
  });

  it("fills every intensity before a six-string open profile is ready", () => {
    const guitar = profile();
    const plucks = guitar.strings.flatMap((row) =>
      INTENSITIES.map((intensity) => pluck({ string: row.string, fret: 0, intensity, accepted: true })),
    );
    const coverage = computeCoverage(guitar, plucks);
    expect([...coverage.values()].every((cell) => cell.state === "complete")).toBe(true);
    expect(deriveProfileStatus(guitar, coverage, dictionary(), FINGERPRINT)).toBe("ready");
  });
});
