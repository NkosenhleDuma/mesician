import { chordObjective, emptySplitScore, type EvaluationSpec, type SplitScore } from "@/lib/audio-detection/debug/chord-metrics";
import type { ChordGateReport, ChordRuntimeSample, ChordSplit } from "@/lib/audio-detection/profiles/schema";
import type { DetectorConfig } from "@/lib/audio-detection/shared/config";
import { gateReport } from "./chord-gates";
import {
  assertSearchAccess,
  budgetSplit,
  freezeFinalist,
  generateCandidates,
  searchKey,
  settingsDiff,
  type RankedTrial,
} from "./chord-search";

export type ScoredTrial = RankedTrial & {
  phase: "baseline" | "coarse" | "refine";
  settingsFingerprint: string;
  metrics: SplitScore;
};

export type OptimiseResult = {
  trials: ScoredTrial[];
  finalist: ScoredTrial | null;
  paused: boolean;
  report: ChordGateReport | null;
};

function feasible(metrics: SplitScore, objective: number): boolean {
  return !metrics.invalid && metrics.multiFretFrames === 0 && Number.isFinite(objective) && Number.isFinite(metrics.positionF1);
}

function rank<T extends RankedTrial>(baseline: DetectorConfig, trials: readonly T[]): T[] {
  return [...trials].sort((left, right) => {
    const score = right.developmentScore - left.developmentScore;
    if (Math.abs(score) > 1e-9) return score;
    const changes = settingsDiff(baseline, left.settings).length - settingsDiff(baseline, right.settings).length;
    if (changes !== 0) return changes;
    return left.index - right.index;
  });
}

async function scorePlans(
  plans: ReadonlyArray<Omit<ScoredTrial, "developmentScore" | "feasible" | "settingsFingerprint" | "metrics">>,
  prior: ReadonlyMap<string, ScoredTrial>,
  spec: EvaluationSpec,
  score: (settings: DetectorConfig) => Promise<SplitScore>,
  shouldPause: (() => boolean) | undefined,
  onTrial: ((trial: ScoredTrial) => Promise<void>) | undefined,
): Promise<{ trials: ScoredTrial[]; paused: boolean }> {
  const trials: ScoredTrial[] = [];
  for (const plan of plans) {
    const existing = prior.get(plan.id);
    if (existing) {
      trials.push(existing);
      continue;
    }
    if (shouldPause?.()) return { trials, paused: true };
    const metrics = await score(plan.settings);
    const developmentScore = chordObjective(metrics, spec);
    const trial: ScoredTrial = {
      ...plan,
      settingsFingerprint: searchKey(plan.settings),
      developmentScore,
      feasible: feasible(metrics, developmentScore),
      metrics,
    };
    trials.push(trial);
    await onTrial?.(trial);
  }
  return { trials, paused: false };
}

export async function runDevelopmentSearch(args: {
  runId: string;
  baseline: DetectorConfig;
  budget: number;
  seed: number;
  spec: EvaluationSpec;
  clips: ReadonlyArray<{ split: ChordSplit }>;
  prior?: readonly ScoredTrial[];
  score: (settings: DetectorConfig) => Promise<SplitScore>;
  shouldPause?: () => boolean;
  onTrial?: (trial: ScoredTrial) => Promise<void>;
}): Promise<{ trials: ScoredTrial[]; finalist: ScoredTrial | null; paused: boolean }> {
  assertSearchAccess("development", false, args.clips);
  const prior = new Map((args.prior ?? []).map((trial) => [trial.id, trial]));
  const split = budgetSplit(args.budget);
  const coarse = generateCandidates({
    baseline: args.baseline,
    parents: [args.baseline],
    count: split.coarse,
    seed: args.seed,
    adjacentOnly: false,
  });
  const plans = [
    { id: `${args.runId}:b`, index: 0, phase: "baseline" as const, settings: args.baseline },
    ...coarse.map((settings, index) => ({ id: `${args.runId}:c:${index}`, index: index + 1, phase: "coarse" as const, settings })),
  ];
  const first = await scorePlans(plans, prior, args.spec, args.score, args.shouldPause, args.onTrial);
  if (first.paused) return { trials: first.trials, finalist: null, paused: true };
  if (split.refine === 0) return { trials: first.trials, finalist: freezeFinalist(args.baseline, first.trials), paused: false };
  const parents = rank(args.baseline, first.trials.filter((trial) => trial.feasible)).slice(0, 3);
  if (parents.length === 0) return { trials: first.trials, finalist: null, paused: false };
  const refined = generateCandidates({
    baseline: args.baseline,
    parents: parents.map((trial) => trial.settings),
    count: split.refine,
    seed: args.seed + 101,
    adjacentOnly: true,
  });
  const second = await scorePlans(
    refined.map((settings, index) => ({ id: `${args.runId}:r:${index}`, index: plans.length + index, phase: "refine" as const, settings })),
    prior,
    args.spec,
    args.score,
    args.shouldPause,
    args.onTrial,
  );
  const trials = [...first.trials, ...second.trials];
  if (second.paused) return { trials, finalist: null, paused: true };
  return { trials, finalist: freezeFinalist(args.baseline, trials), paused: false };
}

export async function validateFrozenFinalist(args: {
  frozen: boolean;
  baseline: DetectorConfig;
  finalist: DetectorConfig;
  spec: EvaluationSpec;
  evidence: "real" | "unverified";
  settingsCompatible: boolean;
  runtimeSamples: ChordRuntimeSample[];
  pass2: ReadonlyArray<{ split: ChordSplit }>;
  unseen: ReadonlyArray<{ split: ChordSplit }>;
  regression: ReadonlyArray<{ split: ChordSplit }>;
  score: (settings: DetectorConfig, split: "repeat_validation" | "unseen_validation" | "regression") => Promise<SplitScore>;
}): Promise<ChordGateReport> {
  if (!args.frozen) throw new Error("validation audio stays locked until the finalist is frozen");
  assertSearchAccess("validation", true, [...args.pass2, ...args.unseen, ...args.regression]);
  for (const clip of args.pass2) {
    if (clip.split !== "repeat_validation") throw new Error("pass 2 audio was mixed into another split");
  }
  for (const clip of args.unseen) {
    if (clip.split !== "unseen_validation") throw new Error("unseen audio was mixed into another split");
  }
  for (const clip of args.regression) {
    if (clip.split !== "regression") throw new Error("regression audio was mixed into another split");
  }
  const pair = async (clips: ReadonlyArray<{ split: ChordSplit }>, split: "repeat_validation" | "unseen_validation" | "regression") => {
    if (clips.length === 0) return null;
    const baseline = await args.score(args.baseline, split);
    const candidate = await args.score(args.finalist, split);
    return { baseline, candidate };
  };
  const pass2 = (await pair(args.pass2, "repeat_validation")) ?? blankPair();
  const unseen = (await pair(args.unseen, "unseen_validation")) ?? blankPair();
  const regression = await pair(args.regression, "regression");
  return gateReport({
    spec: args.spec,
    evidence: args.evidence,
    settingsCompatible: args.settingsCompatible,
    pass2,
    unseen,
    regression,
    runtimeSamples: args.runtimeSamples,
  });
}

function blankPair(): { baseline: SplitScore; candidate: SplitScore } {
  return { baseline: emptySplitScore(), candidate: emptySplitScore() };
}

export async function optimiseChordRun(args: {
  runId: string;
  baseline: DetectorConfig;
  budget: number;
  seed: number;
  spec: EvaluationSpec;
  evidence: "real" | "unverified";
  settingsCompatible: boolean;
  runtimeSamples: ChordRuntimeSample[];
  loadDevelopment: () => Promise<Array<{ split: ChordSplit }>>;
  loadHoldout: () => Promise<{
    pass2: Array<{ split: ChordSplit }>;
    unseen: Array<{ split: ChordSplit }>;
    regression: Array<{ split: ChordSplit }>;
  }>;
  scoreDevelopment: (settings: DetectorConfig) => Promise<SplitScore>;
  scoreHoldout: (settings: DetectorConfig, split: "repeat_validation" | "unseen_validation" | "regression") => Promise<SplitScore>;
  prior?: readonly ScoredTrial[];
  shouldPause?: () => boolean;
  onTrial?: (trial: ScoredTrial) => Promise<void>;
}): Promise<OptimiseResult> {
  const development = await args.loadDevelopment();
  const search = await runDevelopmentSearch({
    runId: args.runId,
    baseline: args.baseline,
    budget: args.budget,
    seed: args.seed,
    spec: args.spec,
    clips: development,
    prior: args.prior,
    score: args.scoreDevelopment,
    shouldPause: args.shouldPause,
    onTrial: args.onTrial,
  });
  if (search.paused || !search.finalist) return { ...search, report: null };
  const holdout = await args.loadHoldout();
  const report = await validateFrozenFinalist({
    frozen: true,
    baseline: args.baseline,
    finalist: search.finalist.settings,
    spec: args.spec,
    evidence: args.evidence,
    settingsCompatible: args.settingsCompatible,
    runtimeSamples: args.runtimeSamples,
    pass2: holdout.pass2,
    unseen: holdout.unseen,
    regression: holdout.regression,
    score: args.scoreHoldout,
  });
  return { ...search, report };
}
