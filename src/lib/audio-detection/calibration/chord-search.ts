import type { ChordSplit } from "@/lib/audio-detection/profiles/schema";
import { mergeDetectorConfig, type DetectorConfig } from "@/lib/audio-detection/shared/config";
import { canonicalFeatureJson } from "@/lib/audio-detection/shared/fingerprint";

export const SEARCH_REGISTRY_VERSION = 1;

export const SEARCH_BUDGETS = { quick: 24, standard: 72, extended: 144 } as const;

export type SearchBudgetName = keyof typeof SEARCH_BUDGETS;

type Axis = {
  id: string;
  values: (baseline: DetectorConfig) => number[];
  read: (config: DetectorConfig) => number;
  apply: (current: DetectorConfig, value: number) => DetectorConfig | null;
};

function scaled(baseline: number, seeds: number[]): number[] {
  if (baseline > 0) return [baseline * 0.5, baseline, baseline * 2].map((value) => Math.min(1, value));
  return seeds;
}

const AXES: readonly Axis[] = [
  {
    id: "alpha",
    values: () => [0, 0.005, 0.01, 0.02, 0.04],
    read: (config) => config.solver.alpha,
    apply: (current, value) => applyPatch(current, { solver: { alpha: value } }),
  },
  {
    id: "temporalMu",
    values: () => [0, 0.015, 0.05, 0.1, 0.2],
    read: (config) => config.solver.temporalMu,
    apply: (current, value) => applyPatch(current, { solver: { temporalMu: value, temporalEnabled: value > 0 } }),
  },
  {
    id: "onsetMuScale",
    values: () => [0, 0.25, 0.5, 1],
    read: (config) => config.solver.onsetMuScale,
    apply: (current, value) => applyPatch(current, { solver: { onsetMuScale: value } }),
  },
  {
    id: "minCostMargin",
    values: (baseline) => scaled(baseline.decoder.minCostMargin, [0.005, 0.01, 0.02]),
    read: (config) => config.decoder.minCostMargin,
    apply: (current, value) => applyPatch(current, { decoder: { minCostMargin: value } }),
  },
  {
    id: "minRemovalFitGain",
    values: (baseline) => scaled(baseline.decoder.minRemovalFitGain, [0.0025, 0.005, 0.01]),
    read: (config) => config.decoder.minRemovalFitGain,
    apply: (current, value) => applyPatch(current, { decoder: { minRemovalFitGain: value } }),
  },
  {
    id: "stringMargin",
    values: (baseline) => scaled(baseline.decoder.stringMargin, [0.08, 0.15, 0.25]),
    read: (config) => config.decoder.stringMargin,
    apply: (current, value) => applyPatch(current, { decoder: { stringMargin: value } }),
  },
  {
    id: "onFrames",
    values: () => [1, 2, 3],
    read: (config) => config.tracker.onFrames,
    apply: (current, value) => applyPatch(current, { tracker: { onFrames: value } }),
  },
  {
    id: "switchFrames",
    values: () => [1, 2, 3, 4],
    read: (config) => config.tracker.switchFrames,
    apply: (current, value) => applyPatch(current, { tracker: { switchFrames: value } }),
  },
  {
    id: "switchAdvantage",
    values: () => [0.1, 0.2, 0.3, 0.4],
    read: (config) => config.tracker.switchAdvantage,
    apply: (current, value) => applyPatch(current, { tracker: { switchAdvantage: value } }),
  },
  {
    id: "strumWindowMs",
    values: () => [60, 90, 120, 180],
    read: (config) => config.tracker.strumWindowMs,
    apply: (current, value) => applyPatch(current, { tracker: { strumWindowMs: value } }),
  },
];

function applyPatch(current: DetectorConfig, partial: Parameters<typeof mergeDetectorConfig>[1]): DetectorConfig | null {
  try {
    const next = mergeDetectorConfig(current, partial);
    assertDependencies(next);
    return next;
  } catch {
    return null;
  }
}

export function assertLocked(baseline: DetectorConfig, candidate: DetectorConfig): void {
  if (candidate.feature.hop !== baseline.feature.hop) throw new Error("hop is locked");
  if (candidate.feature.analysisRate !== baseline.feature.analysisRate) throw new Error("analysis rate is locked");
  if (candidate.solver.backend !== baseline.solver.backend) throw new Error("backend is locked");
  if (canonicalFeatureJson(candidate.feature) !== canonicalFeatureJson(baseline.feature)) throw new Error("feature is locked");
}

export function assertDependencies(config: DetectorConfig): void {
  if (!(config.tracker.exitScore < config.tracker.enterScore)) throw new Error("exitScore must be below enterScore");
}

export function assertSearchAccess(purpose: "development" | "validation", frozen: boolean, clips: ReadonlyArray<{ split: ChordSplit }>): void {
  if (purpose === "validation" && !frozen) throw new Error("validation audio stays locked until the finalist is frozen");
  if (purpose !== "development") return;
  for (const clip of clips) {
    if (clip.split !== "development") throw new Error("development search cannot read validation audio");
  }
}

export function searchKey(config: DetectorConfig): string {
  return JSON.stringify({
    solver: {
      alpha: config.solver.alpha,
      temporalMu: config.solver.temporalMu,
      temporalEnabled: config.solver.temporalEnabled,
      onsetMuScale: config.solver.onsetMuScale,
      backend: config.solver.backend,
    },
    decoder: {
      stringMargin: config.decoder.stringMargin,
      minCostMargin: config.decoder.minCostMargin,
      minRemovalFitGain: config.decoder.minRemovalFitGain,
    },
    tracker: {
      onFrames: config.tracker.onFrames,
      switchFrames: config.tracker.switchFrames,
      switchAdvantage: config.tracker.switchAdvantage,
      strumWindowMs: config.tracker.strumWindowMs,
    },
    feature: canonicalFeatureJson(config.feature),
    hop: config.feature.hop,
  });
}

export function settingsDiff(baseline: DetectorConfig, candidate: DetectorConfig): Array<{ path: string; from: string; to: string }> {
  const rows: Array<{ path: string; from: string; to: string }> = [];
  for (const group of ["feature", "solver", "decoder", "tracker"] as const) {
    const left = baseline[group] as Record<string, unknown>;
    const right = candidate[group] as Record<string, unknown>;
    for (const key of [...new Set([...Object.keys(left), ...Object.keys(right)])].sort()) {
      if (left[key] === right[key]) continue;
      rows.push({ path: `${group}.${key}`, from: String(left[key]), to: String(right[key]) });
    }
  }
  return rows;
}

export function budgetSplit(budget: number): { coarse: number; refine: number } {
  const total = Math.max(1, Math.floor(budget));
  if (total <= 24) return { coarse: total - 1, refine: 0 };
  const coarse = Math.min(48, total - 1);
  return { coarse, refine: total - 1 - coarse };
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function rngFor(seed: number, salt: number): () => number {
  return mulberry32((Math.imul(seed ^ salt, SEARCH_REGISTRY_VERSION) + salt) >>> 0);
}

function shuffle<T>(items: T[], rng: () => number): void {
  for (let index = items.length - 1; index > 0; index--) {
    const swap = Math.floor(rng() * (index + 1));
    const item = items[index]!;
    items[index] = items[swap]!;
    items[swap] = item;
  }
}

function adjacentValues(values: number[], current: number): number[] {
  let nearest = 0;
  let distance = Infinity;
  for (let index = 0; index < values.length; index++) {
    const next = Math.abs(values[index]! - current);
    if (next < distance) {
      distance = next;
      nearest = index;
    }
  }
  const picked: number[] = [];
  if (nearest > 0) picked.push(values[nearest - 1]!);
  if (nearest < values.length - 1) picked.push(values[nearest + 1]!);
  return picked;
}

function accept(baseline: DetectorConfig, candidate: DetectorConfig | null, seen: Set<string>): DetectorConfig | null {
  if (!candidate) return null;
  try {
    assertLocked(baseline, candidate);
    assertDependencies(candidate);
  } catch {
    return null;
  }
  const key = searchKey(candidate);
  if (seen.has(key)) return null;
  seen.add(key);
  return candidate;
}

export function generateCandidates(args: {
  baseline: DetectorConfig;
  parents: readonly DetectorConfig[];
  count: number;
  seed: number;
  adjacentOnly: boolean;
}): DetectorConfig[] {
  if (args.count <= 0) return [];
  const rng = rngFor(args.seed, args.adjacentOnly ? 91 : 17);
  const seen = new Set<string>([searchKey(args.baseline)]);
  const pool: DetectorConfig[] = [];
  const parents = args.parents.length > 0 ? args.parents : [args.baseline];
  for (const parent of parents) {
    for (const axis of AXES) {
      const values = args.adjacentOnly ? adjacentValues(axis.values(args.baseline), axis.read(parent)) : axis.values(args.baseline);
      for (const value of values) {
        const next = accept(args.baseline, axis.apply(parent, value), seen);
        if (next) pool.push(next);
      }
    }
  }
  shuffle(pool, rng);
  const chosen = pool.slice(0, args.count);
  let guard = 0;
  while (chosen.length < args.count && guard < args.count * 40) {
    guard += 1;
    const parent = parents[Math.floor(rng() * parents.length)] ?? args.baseline;
    const first = AXES[Math.floor(rng() * AXES.length)]!;
    const second = AXES[Math.floor(rng() * AXES.length)]!;
    const firstValues = args.adjacentOnly ? adjacentValues(first.values(args.baseline), first.read(parent)) : first.values(args.baseline);
    const stepped = first.apply(parent, firstValues[Math.floor(rng() * firstValues.length)] ?? first.read(parent));
    if (!stepped) continue;
    const secondValues = args.adjacentOnly ? adjacentValues(second.values(args.baseline), second.read(stepped)) : second.values(args.baseline);
    const next = accept(args.baseline, second.apply(stepped, secondValues[Math.floor(rng() * secondValues.length)] ?? second.read(stepped)), seen);
    if (next) chosen.push(next);
  }
  return chosen;
}

export type RankedTrial = {
  id: string;
  index: number;
  settings: DetectorConfig;
  developmentScore: number;
  feasible: boolean;
};

export function freezeFinalist<T extends RankedTrial>(baseline: DetectorConfig, trials: readonly T[]): T | null {
  const feasible = trials.filter((trial) => trial.feasible && Number.isFinite(trial.developmentScore));
  if (feasible.length === 0) return null;
  feasible.sort((left, right) => {
    const score = right.developmentScore - left.developmentScore;
    if (Math.abs(score) > 1e-9) return score;
    const changes = settingsDiff(baseline, left.settings).length - settingsDiff(baseline, right.settings).length;
    if (changes !== 0) return changes;
    return left.index - right.index;
  });
  return feasible[0] ?? null;
}
