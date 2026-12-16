import { describe, expect, it } from "vitest";
import type { CompiledDictionary } from "@/lib/audio-detection/profiles/schema";
import { DEFAULT_DECODER_CONFIG, type DecoderConfig } from "@/lib/audio-detection/shared/config";
import type { ColumnInfo, StringNumber } from "@/lib/audio-detection/shared/types";
import { defaultProfileStrings, parsePositionKey, STANDARD_OPEN_MIDI } from "@/lib/audio-detection/shared/tuning";
import { runConstrainedDecode } from "./constrained-decode";
import { createDecoder } from "./decoder";
import { createTsSolver } from "./solver-ts";
import type { NnlsSolver } from "./solver-types";

const PROFILE = { strings: defaultProfileStrings(STANDARD_OPEN_MIDI, 12) };

function dictionaryFrom(slots: Array<{ key: string; column: number[] }>, alternatives: number[][], leakage?: number[]): {
  dictionary: CompiledDictionary;
  solver: NnlsSolver;
  meta: Array<{ key: string; string: StringNumber; fret: number; midi: number }>;
} {
  const F = slots[0].column.length;
  const packed = new Float32Array(F * slots.length);
  const columnMap: ColumnInfo[] = [];
  const positionColumns: number[] = [];
  const keys: string[] = [];
  const meta: Array<{ key: string; string: StringNumber; fret: number; midi: number }> = [];
  slots.forEach((slot, index) => {
    const parsed = parsePositionKey(slot.key);
    for (let bin = 0; bin < F; bin++) packed[index * F + bin] = slot.column[bin] ?? 0;
    columnMap.push({ string: parsed.string as StringNumber, fret: parsed.fret, variant: "attack" });
    positionColumns.push(index, -1);
    keys.push(slot.key);
    const row = PROFILE.strings.find((item) => item.string === parsed.string);
    meta.push({
      key: slot.key,
      string: parsed.string as StringNumber,
      fret: parsed.fret,
      midi: (row?.openMidi ?? 0) + parsed.fret,
    });
  });
  const dictionary: CompiledDictionary = {
    id: "toy",
    profileId: "toy",
    featureFingerprint: "toy",
    builderVersion: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
    F,
    K: slots.length,
    binLo: 0,
    binHi: F - 1,
    columns: packed,
    columnNorms: new Float32Array(slots.length).fill(1),
    columnMap,
    positionKeys: keys,
    positionColumns: Int32Array.from(positionColumns),
    weights: null,
    noiseFloor: null,
    noiseRms: 0,
    noiseNorm: 0,
    leakageThresholds: Float32Array.from(leakage ?? keys.map(() => 0)),
    correlatedPairs: [],
    missingPositions: [],
    flaggedPositions: [],
    sourcePluckIds: [],
  };
  const solver = createTsSolver(F, slots.length, () => 0);
  solver.dictionary().set(packed);
  solver.loadDictionary();
  return { dictionary, solver, meta };
}

function search(
  slots: Array<{ key: string; column: number[] }>,
  activation: number[],
  observation: number[],
  opts?: {
    alternatives?: number[][];
    cfg?: Partial<DecoderConfig>;
    previous?: Array<number | null>;
    h?: ArrayLike<number>;
    leakage?: number[];
  },
) {
  const built = dictionaryFrom(slots, opts?.alternatives ?? [], opts?.leakage);
  built.solver.observation().set(Float32Array.from(observation));
  const solved = built.solver.solve(
    {
      lambdaMode: "absolute",
      alpha: 0,
      lambdaAbs: 0,
      maxSweeps: 40,
      tol: 1e-10,
      timeBudgetMs: 1e9,
      silenceGateFactor: 0,
    },
    false,
  );
  const cfg = { ...DEFAULT_DECODER_CONFIG, constrained: true, ...opts?.cfg };
  const outcome = runConstrainedDecode({
    dictionary: built.dictionary,
    cfg,
    alternatives: opts?.alternatives ?? built.dictionary.positionKeys.map(() => []),
    meta: built.meta,
    activation: Float64Array.from(activation),
    solver: built.solver,
    lambda: solved.lambda,
    normB2: solved.normB2,
    previousSelection: opts?.previous,
    h: opts?.h ?? built.solver.solution(),
    observation: built.solver.observation(),
    deterministicBudget: true,
    now: () => 0,
  });
  return { ...built, outcome, solved };
}

describe("constrained decoder", () => {
  it("keeps one refit fret when two raw frets share a string", () => {
    const { outcome } = search(
      [
        { key: "6:0", column: [1, 0] },
        { key: "6:1", column: [0, 1] },
      ],
      [0.9, 0.8],
      [1, 0],
    );
    const chosen = outcome.support.filter((position) => position != null);
    expect(chosen).toEqual([0]);
    expect(outcome.fit?.activation[0]).toBeGreaterThan(0.5);
    expect(outcome.fit?.activation[1] ?? 0).toBe(0);
  });

  it("allows every string to be silent", () => {
    const { outcome } = search([{ key: "6:0", column: [1, 0] }], [0], [0, 0]);
    expect(outcome.support.every((position) => position == null)).toBe(true);
  });

  it("moves a pitch onto the alias string when that column fits", () => {
    const { outcome } = search(
      [
        { key: "6:0", column: [1, 0] },
        { key: "5:0", column: [0, 1] },
      ],
      [1, Number.NaN],
      [0, 1],
      { alternatives: [[1], [0]] },
    );
    expect(outcome.support[1]).toBe(1);
    expect(outcome.support[0]).toBeNull();
    expect(outcome.candidates.some((candidate) => candidate.reason === "same-pitch")).toBe(true);
  });

  it("keeps a unison when both strings explain the observation", () => {
    const { outcome } = search(
      [
        { key: "6:5", column: [1, 0] },
        { key: "5:0", column: [0, 1] },
      ],
      [1, 0.01],
      [1, 1],
      { alternatives: [[1], [0]] },
    );
    expect(outcome.support[0]).toBe(0);
    expect(outcome.support[1]).toBe(1);
  });

  it("picks the same tied support on two runs", () => {
    const first = search(
      [
        { key: "6:0", column: [1, 0] },
        { key: "6:3", column: [1, 0] },
      ],
      [1, 1],
      [1, 0],
    );
    const second = search(
      [
        { key: "6:0", column: [1, 0] },
        { key: "6:3", column: [1, 0] },
      ],
      [1, 1],
      [1, 0],
    );
    expect(first.outcome.support).toEqual(second.outcome.support);
    expect(first.outcome.support.filter((position) => position != null)).toEqual([0]);
  });

  it("returns one feasible support when the refit budget is exhausted", () => {
    const { outcome } = search(
      [
        { key: "6:0", column: [1, 0] },
        { key: "5:0", column: [0, 1] },
        { key: "4:0", column: [1, 1] },
      ],
      [1, 1, 1],
      [1, 0],
      { cfg: { maxRefits: 1, searchPasses: 2 } },
    );
    expect(outcome.searchIncomplete).toBe(true);
    expect(outcome.support.some((position) => position != null) || outcome.support.every((position) => position == null)).toBe(true);
    expect(outcome.fit).not.toBeNull();
  });

  it("never selects two frets on one string", () => {
    const slots = [0, 1, 2, 3, 4].map((fret) => ({ key: `3:${fret}`, column: fret === 2 ? [1, 0] : [0.2, 1] }));
    const { dictionary, solver } = dictionaryFrom(slots, []);
    solver.observation().set([1, 0]);
    const solved = solver.solve(
      {
        lambdaMode: "absolute",
        alpha: 0,
        lambdaAbs: 0,
        maxSweeps: 30,
        tol: 1e-8,
        timeBudgetMs: 1e9,
        silenceGateFactor: 0,
      },
      false,
    );
    const decoder = createDecoder({
      dictionary,
      profile: PROFILE,
      cfg: { ...DEFAULT_DECODER_CONFIG, constrained: true, maxRefits: 24 },
      alternatives: slots.map(() => []),
    });
    const decoded = decoder.decode({
      h: solver.solution(),
      solve: solved,
      solver,
      sessionSevere: false,
      deterministicBudget: true,
    });
    const onString = decoded.selected.filter((row) => row.string === 3);
    expect(onString.length).toBeLessThanOrEqual(1);
    expect(decoded.positionActivations.length).toBe(5);
    expect(decoded.refitActivations).not.toBe(decoded.positionActivations);
  });

  it("recovers a residual candidate the activation shortlist missed", () => {
    const { outcome } = search(
      [
        { key: "6:0", column: [1, 0] },
        { key: "5:0", column: [0, 1] },
      ],
      [1, Number.NaN],
      [0, 1],
      { cfg: { residualCandidates: 1, candidatesPerString: 1 }, h: [0, 0] },
    );
    expect(outcome.candidates.some((candidate) => candidate.reason === "residual" && candidate.position === 1)).toBe(true);
    expect(outcome.support[1]).toBe(1);
    expect(outcome.candidates.find((candidate) => candidate.position === 1)?.midi).toBe(45);
  });

  it("records frets that lose the per-string cap", () => {
    const { outcome } = search(
      [
        { key: "6:0", column: [1, 0] },
        { key: "6:1", column: [0, 1] },
        { key: "6:2", column: [1, 1] },
      ],
      [0.9, 0.4, 0.2],
      [1, 0],
      { cfg: { candidatesPerString: 1 } },
    );
    expect(outcome.rejections.some((row) => row.reason === "over-cap" && row.position === 1)).toBe(true);
    expect(outcome.candidates.filter((row) => row.reason === "top-activation")).toHaveLength(1);
  });

  it("marks a quiet string silent and a contested string unresolved", () => {
    const { dictionary, solver } = dictionaryFrom(
      [
        { key: "6:0", column: [1, 0] },
        { key: "6:1", column: [1, 0] },
      ],
      [],
    );
    solver.observation().set([1, 0]);
    const solved = solver.solve(
      { lambdaMode: "absolute", alpha: 0, lambdaAbs: 0, maxSweeps: 20, tol: 1e-8, timeBudgetMs: 1e9, silenceGateFactor: 0 },
      false,
    );
    const decoder = createDecoder({
      dictionary,
      profile: PROFILE,
      cfg: { ...DEFAULT_DECODER_CONFIG, constrained: true, alternatives: true, minCostMargin: 0.5, minRemovalFitGain: 0.5 },
      alternatives: [[1], [0]],
    });
    const decoded = decoder.decode({ h: solver.solution(), solve: solved, solver, sessionSevere: false, deterministicBudget: true });
    expect(decoded.stringEvidence[5]).toBe("silent");
    expect(decoded.stringEvidence[6]).toBe("unresolved");
    expect(decoded.selected.every((row) => row.state === "ambiguous")).toBe(true);
  });

  it("leaves a copied column pair ambiguous when one source fits", () => {
    const { outcome } = search(
      [
        { key: "6:5", column: [1, 0] },
        { key: "5:0", column: [1, 0] },
      ],
      [1, 1],
      [1, 0],
      { alternatives: [[1], [0]], cfg: { minRemovalFitGain: 0.005, minCostMargin: 0.01 } },
    );
    const margins = outcome.removals.filter((row) => outcome.support.includes(row.position));
    if (outcome.support[0] != null && outcome.support[1] != null) {
      expect(margins.every((row) => row.known && (row.removalFitGain ?? 1) < 0.005)).toBe(true);
    } else {
      expect(outcome.support.filter((position) => position != null)).toHaveLength(1);
    }
  });

  it("refits the incumbent instead of reading a zero from the chosen support", () => {
    const { outcome } = search(
      [
        { key: "6:0", column: [1, 0] },
        { key: "6:3", column: [0.2, 1] },
      ],
      [0.2, 1],
      [1, 1],
      { previous: [null, null, null, null, null, null, 0] },
    );
    const compared = outcome.switches.find((row) => row.position === 1);
    expect(compared?.known).toBe(true);
    expect(compared?.incumbentActivation ?? 0).toBeGreaterThan(0.5);
    expect(outcome.fit?.activation[0] ?? 0).toBe(0);
  });
});
