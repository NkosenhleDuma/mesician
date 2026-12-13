import { describe, expect, it } from "vitest";
import type { CompiledDictionary } from "@/lib/audio-detection/profiles/schema";
import { DEFAULT_DECODER_CONFIG, type DecoderConfig } from "@/lib/audio-detection/shared/config";
import type { ColumnInfo, StringNumber } from "@/lib/audio-detection/shared/types";
import { defaultProfileStrings, parsePositionKey, STANDARD_OPEN_MIDI } from "@/lib/audio-detection/shared/tuning";
import { createDecoder, type DecodeResult } from "./decoder";
import { createTsSolver } from "./solver-ts";
import type { NnlsSolver, SolverParams, SolveResult } from "./solver-types";

const PROFILE = { strings: defaultProfileStrings(STANDARD_OPEN_MIDI, 12) };

const SOLVE: SolverParams = {
  lambdaMode: "absolute",
  alpha: 0,
  lambdaAbs: 0,
  maxSweeps: 40,
  tol: 1e-10,
  timeBudgetMs: 1e9,
  silenceGateFactor: 0,
};

type Slot = { key: string; attack: number[]; sustain?: number[] };

function setup(
  slots: Slot[],
  opts?: { leakage?: number[]; alternatives?: number[][]; cfg?: Partial<DecoderConfig> },
): {
  dictionary: CompiledDictionary;
  solver: NnlsSolver;
  decode: (b: ArrayLike<number>, params?: Partial<SolverParams>, warm?: boolean, severe?: boolean) => DecodeResult;
} {
  const F = slots[0].attack.length;
  const cols: number[][] = [];
  const columnMap: ColumnInfo[] = [];
  const positionColumns: number[] = [];
  const keys: string[] = [];
  for (const slot of slots) {
    const parsed = parsePositionKey(slot.key);
    const attack = cols.length;
    cols.push(slot.attack);
    columnMap.push({ string: parsed.string as StringNumber, fret: parsed.fret, variant: "attack" });
    let sustain = -1;
    if (slot.sustain) {
      sustain = cols.length;
      cols.push(slot.sustain);
      columnMap.push({ string: parsed.string as StringNumber, fret: parsed.fret, variant: "sustain" });
    }
    positionColumns.push(attack, sustain);
    keys.push(slot.key);
  }
  const K = cols.length;
  const packed = new Float32Array(F * K);
  cols.forEach((column, index) => {
    for (let bin = 0; bin < F; bin++) packed[index * F + bin] = column[bin] ?? 0;
  });
  const dictionary: CompiledDictionary = {
    id: "toy",
    profileId: "toy",
    featureFingerprint: "toy",
    builderVersion: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
    F,
    K,
    binLo: 0,
    binHi: F - 1,
    columns: packed,
    columnNorms: new Float32Array(K).fill(1),
    columnMap,
    positionKeys: keys,
    positionColumns: Int32Array.from(positionColumns),
    weights: null,
    noiseFloor: null,
    noiseRms: 0,
    noiseNorm: 0,
    leakageThresholds: Float32Array.from(opts?.leakage ?? keys.map(() => 0)),
    correlatedPairs: [],
    missingPositions: [],
    flaggedPositions: [],
    sourcePluckIds: [],
  };
  const solver = createTsSolver(F, K, () => 0);
  solver.dictionary().set(packed);
  solver.loadDictionary();
  const decoder = createDecoder({
    dictionary,
    profile: PROFILE,
    cfg: { ...DEFAULT_DECODER_CONFIG, ...opts?.cfg },
    alternatives: opts?.alternatives ?? keys.map(() => []),
  });
  return {
    dictionary,
    solver,
    decode(b, params, warm = false, severe = false) {
      solver.observation().set(Float32Array.from(b));
      const solve = solver.solve({ ...SOLVE, ...params }, warm);
      return decoder.decode({ h: solver.solution(), solve, solver, sessionSevere: severe });
    },
  };
}

function direct(
  dictionary: CompiledDictionary,
  solver: NnlsSolver,
  status: SolveResult["status"],
  severe = false,
): DecodeResult {
  const decoder = createDecoder({
    dictionary,
    profile: PROFILE,
    cfg: DEFAULT_DECODER_CONFIG,
    alternatives: dictionary.positionKeys.map(() => []),
  });
  const solve: SolveResult = {
    status,
    iterations: 0,
    objective: 0,
    kkt: 0,
    lambda: 0,
    normB2: 1,
    residual2: 1,
    solveMs: 0,
  };
  return decoder.decode({ h: solver.solution(), solve, solver, sessionSevere: severe });
}

describe("decoder", () => {
  it("sums attack and sustain and divides by the observation norm", () => {
    const { decode } = setup([{ key: "6:0", attack: [1, 0], sustain: [0, 1] }]);
    const decoded = decode([0.3, 0.4]);
    expect(decoded.positionActivations[0]).toBeCloseTo(0.7, 5);
    expect(decoded.selected[0]?.rel).toBeCloseTo(1.4, 5);
    expect(decoded.selected).toHaveLength(1);
    expect(decoded.inspection[0]?.key).toBe("6:0");
  });

  it("rejects below the leakage gate, then below the relative gate", () => {
    const leakage = setup([{ key: "6:0", attack: [1, 0] }], { leakage: [1] });
    const leaked = leakage.decode([1, 0]);
    expect(leaked.selected).toHaveLength(0);
    expect(leaked.inspection.find((row) => row.key === "6:0")?.reason).toBe("below-leakage");

    const relative = setup([{ key: "6:0", attack: [1, 0] }]);
    const weak = relative.decode([0.03, 1]);
    const row = weak.inspection.find((item) => item.key === "6:0");
    expect(weak.selected).toHaveLength(0);
    expect(row?.reason).toBe("below-rel");
    expect(row?.rel).toBeGreaterThanOrEqual(DEFAULT_DECODER_CONFIG.inspectionRel);
    expect(row?.rel).toBeLessThan(DEFAULT_DECODER_CONFIG.relMin);
  });

  it("returns no selections for a silent or invalid solve", () => {
    const { dictionary, solver } = setup([{ key: "6:0", attack: [1, 0] }]);
    const silent = direct(dictionary, solver, "silent");
    expect(silent.selected).toHaveLength(0);
    expect(silent.relativeResidual).toBe(0);
    expect(silent.gated).toBe(false);

    const invalid = direct(dictionary, solver, "invalid");
    expect(invalid.selected).toHaveLength(0);
    expect(invalid.relativeResidual).toBe(1);
    expect(invalid.gated).toBe(true);
    expect(invalid.gateReason).toBe("solver");
  });

  it("marks two equal fits on one string ambiguous", () => {
    const { decode } = setup([
      { key: "6:0", attack: [1, 0] },
      { key: "6:3", attack: [0, 1] },
    ]);
    const decoded = decode([1, 1]);
    expect(decoded.selected).toHaveLength(1);
    expect(decoded.selected[0]?.state).toBe("ambiguous");
    expect(decoded.selected[0]?.reason).toBe("string-ambiguous");
    expect(decoded.selected[0]?.alternatives).toHaveLength(1);
  });

  it("swaps to the column that actually fits when raw activation prefers the other", () => {
    const rig = setup([
      { key: "6:0", attack: [1, 0] },
      { key: "6:3", attack: [0, 1] },
    ]);
    rig.decode([1, 0.9]);
    const decoded = rig.decode([0, 1], { maxSweeps: 0 }, true);
    expect(decoded.selected.map((sel) => sel.key)).toEqual(["6:3"]);
    expect(decoded.selected[0]?.reason).toBe("swapped-by-refit");
    expect(rig.solver.solution()[0]).toBeGreaterThan(rig.solver.solution()[1]);
  });

  it("marks a same-pitch alternative ambiguous when the refit delta stays inside the band", () => {
    const rig = setup(
      [
        { key: "6:5", attack: [1, 0] },
        { key: "5:0", attack: [0, 1] },
      ],
      { leakage: [0, 0.1], alternatives: [[1], [0]], cfg: { absMinFactor: 2, ambiguityDelta: 10 } },
    );
    rig.decode([1, 0.15]);
    const decoded = rig.decode([0, 1], { maxSweeps: 0 }, true);
    expect(decoded.selected.map((sel) => sel.key)).toEqual(["6:5"]);
    expect(decoded.selected[0]?.state).toBe("ambiguous");
    expect(decoded.selected[0]?.reason).toBe("same-pitch-ambiguous");
    expect(decoded.selected[0]?.alternatives).toContain(1);
  });

  it("swaps a same-pitch alternative when the refit is decisive", () => {
    const rig = setup(
      [
        { key: "6:5", attack: [1, 0] },
        { key: "5:0", attack: [0, 1] },
      ],
      { leakage: [0, 0.1], alternatives: [[1], [0]], cfg: { absMinFactor: 2 } },
    );
    rig.decode([1, 0.15]);
    const decoded = rig.decode([0, 1], { maxSweeps: 0 }, true);
    expect(decoded.selected.map((sel) => sel.key)).toEqual(["5:0"]);
    expect(decoded.selected[0]?.reason).toBe("swapped-by-refit");
  });

  it("keeps a real unison and drops a fake one", () => {
    const kept = setup(
      [
        { key: "6:5", attack: [1, 0] },
        { key: "5:0", attack: [0, 1] },
      ],
      { alternatives: [[1], [0]] },
    );
    const both = kept.decode([1, 1]);
    expect(both.selected.map((sel) => sel.key).sort()).toEqual(["5:0", "6:5"]);
    expect(both.inspection.some((row) => row.reason === "unison-rejected")).toBe(false);

    const fake = setup(
      [
        { key: "6:5", attack: [1, 0] },
        { key: "5:0", attack: [0, 1] },
      ],
      { alternatives: [[1], [0]] },
    );
    fake.decode([1, 0.9]);
    const dropped = fake.decode([1, 0], { maxSweeps: 0 }, true);
    expect(dropped.selected.map((sel) => sel.key)).toEqual(["6:5"]);
    expect(dropped.inspection.find((row) => row.key === "5:0")?.reason).toBe("unison-rejected");
  });

  it("stops same-pitch refits after 12 subset solves", () => {
    const slots = Array.from({ length: 13 }, (_, index) => {
      const attack = Array.from({ length: 13 }, () => 0);
      attack[index] = 1;
      return { key: index === 0 ? "6:0" : `5:${index}`, attack };
    });
    const observation = slots.map((_, index) => (index === 0 ? 1 : 0.08));
    const leakage = slots.map((_, index) => (index === 0 ? 0 : 0.05));
    const alternatives = slots.map((_, index) => (index === 0 ? slots.map((__, other) => other).slice(1) : []));
    const rig = setup(slots, { leakage, alternatives, cfg: { absMinFactor: 2 } });
    let calls = 0;
    const original = rig.solver.solveSubset.bind(rig.solver);
    rig.solver.solveSubset = (indices, lambda) => {
      calls += 1;
      return original(indices, lambda);
    };
    const decoded = rig.decode(observation);
    expect(calls).toBeLessThanOrEqual(12);
    expect(decoded.selected.some((sel) => sel.reason === "refit-limit")).toBe(true);
    expect(decoded.selected[0]?.state).toBe("ambiguous");
  });

  it("applies residual, solver, and session gates without dropping selections", () => {
    const residual = setup([{ key: "6:0", attack: [1, 0] }], { cfg: { residualMax: 0.2 } });
    const high = residual.decode([0.2, 1]);
    expect(high.gated).toBe(true);
    expect(high.gateReason).toBe("residual");

    const solverGate = setup([{ key: "6:0", attack: [1, 0] }]);
    solverGate.decode([1, 0]);
    const stalled = solverGate.decode([1, 0], { maxSweeps: 0 }, true);
    expect(stalled.selected).toHaveLength(1);
    expect(stalled.gateReason).toBe("solver");

    const session = setup([{ key: "6:0", attack: [1, 0] }]);
    const severe = session.decode([1, 0], {}, false, true);
    expect(severe.selected).toHaveLength(1);
    expect(severe.gated).toBe(true);
    expect(severe.gateReason).toBe("session");
  });

  it("matches the hand-computed heuristic score", () => {
    const { decode } = setup([{ key: "6:0", attack: [1, 0] }]);
    const decoded = decode([0.2, 0.4]);
    const rel = 0.2 / Math.sqrt(0.2);
    const relativeResidual = 0.4 / Math.sqrt(0.2);
    const expected = 1 * 1 * (1 - Math.min(1, relativeResidual));
    expect(decoded.selected[0]?.rel).toBeCloseTo(rel, 5);
    expect(decoded.relativeResidual).toBeCloseTo(relativeResidual, 5);
    expect(decoded.selected[0]?.score).toBeCloseTo(expected, 5);
    expect(decoded.pitches[0]?.resolved).toBe("6:0");
  });

  it("caps selected positions and rejects the rest", () => {
    const { decode } = setup(
      [
        { key: "6:0", attack: [1, 0] },
        { key: "5:0", attack: [0, 1] },
      ],
      { cfg: { maxPositions: 1 } },
    );
    const decoded = decode([1, 1]);
    expect(decoded.selected).toHaveLength(1);
    const rejected = decoded.inspection.find((row) => row.reason === "cap");
    expect(rejected?.state).toBe("rejected");
  });
});
