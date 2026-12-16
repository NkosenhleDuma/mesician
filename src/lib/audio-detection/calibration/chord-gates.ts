import { chordObjective, type EvaluationSpec, type SplitScore } from "@/lib/audio-detection/debug/chord-metrics";
import type { ChordGateReport, ChordRuntimeSample, ChordSplitPair } from "@/lib/audio-detection/profiles/schema";

export type GateInput = {
  spec: EvaluationSpec;
  evidence: "real" | "unverified";
  settingsCompatible: boolean;
  pass2: ChordSplitPair;
  unseen: ChordSplitPair;
  regression: ChordSplitPair | null;
  runtimeSamples: ChordRuntimeSample[];
};

function finiteScore(score: SplitScore): boolean {
  return (
    !score.invalid &&
    Number.isFinite(score.positionF1) &&
    Number.isFinite(score.exactVoicing) &&
    Number.isFinite(score.recall) &&
    Number.isFinite(score.coverage) &&
    Number.isFinite(score.pitchF1) &&
    Number.isFinite(score.eventPitchF1) &&
    Number.isFinite(score.eventPositionF1) &&
    Number.isFinite(score.eventRecall) &&
    Number.isFinite(score.wrongStringRate) &&
    Number.isFinite(score.switchesPerSec) &&
    Number.isFinite(score.p95Ms)
  );
}

function combine(left: SplitScore, right: SplitScore): SplitScore {
  const average = (a: number, b: number) => (a + b) / 2;
  const opportunities = left.expectedOpportunities + right.expectedOpportunities;
  const wrong = left.wrongString + right.wrongString;
  return {
    clips: left.clips + right.clips,
    positionF1: average(left.positionF1, right.positionF1),
    exactVoicing: average(left.exactVoicing, right.exactVoicing),
    consolidatedRate: average(left.consolidatedRate, right.consolidatedRate),
    precision: average(left.precision, right.precision),
    recall: average(left.recall, right.recall),
    coverage: average(left.coverage, right.coverage),
    wrongStringRate: opportunities > 0 ? wrong / opportunities : 0,
    wrongString: wrong,
    expectedOpportunities: opportunities,
    switches: left.switches + right.switches,
    switchesPerSec: average(left.switchesPerSec, right.switchesPerSec),
    pitchF1: average(left.pitchF1, right.pitchF1),
    eventPitchF1: average(left.eventPitchF1, right.eventPitchF1),
    eventPositionF1: average(left.eventPositionF1, right.eventPositionF1),
    eventRecall: average(left.eventRecall, right.eventRecall),
    acquisitionMs: left.acquisitionMs == null || right.acquisitionMs == null ? null : average(left.acquisitionMs, right.acquisitionMs),
    acquiredClips: left.acquiredClips + right.acquiredClips,
    missedClips: left.missedClips + right.missedClips,
    multiFretFrames: left.multiFretFrames + right.multiFretFrames,
    p95Ms: Math.max(left.p95Ms, right.p95Ms),
    invalid: left.invalid || right.invalid,
  };
}

function held(name: string, baseline: number, candidate: number, tolerance: number, higherIsBetter: boolean): string | null {
  if (higherIsBetter) {
    if (candidate + 1e-9 >= baseline - tolerance) return null;
    return `${name} regressed by ${((baseline - candidate) * 100).toFixed(1)} pp`;
  }
  if (candidate <= baseline + tolerance + 1e-9) return null;
  const unit = name.includes("switch") ? "" : " pp";
  const scale = name.includes("switch") ? 1 : 100;
  return `${name} worsened by ${((candidate - baseline) * scale).toFixed(1)}${unit}`;
}

function checkSplit(name: string, pair: ChordSplitPair, spec: EvaluationSpec, reasons: string[], includePosition: boolean): void {
  const { baseline, candidate } = pair;
  if (!finiteScore(candidate) || !finiteScore(baseline)) {
    reasons.push(`${name} produced an invalid score`);
    return;
  }
  if (candidate.multiFretFrames > 0) reasons.push(`${name} confirmed two frets on one string`);
  if (includePosition) {
    const position = held(`${name} position F1`, baseline.positionF1, candidate.positionF1, spec.gates.nonInferior, true);
    if (position) reasons.push(position);
  }
  for (const row of [
    held(`${name} recall`, baseline.recall, candidate.recall, spec.gates.nonInferior, true),
    held(`${name} coverage`, baseline.coverage, candidate.coverage, spec.gates.nonInferior, true),
    held(`${name} pitch F1`, baseline.pitchF1, candidate.pitchF1, spec.gates.nonInferior, true),
    held(`${name} wrong-string rate`, baseline.wrongStringRate, candidate.wrongStringRate, spec.gates.nonInferior, false),
    held(`${name} false switches`, baseline.switchesPerSec, candidate.switchesPerSec, spec.gates.switchTolerance, false),
  ]) {
    if (row) reasons.push(row);
  }
  if (candidate.p95Ms > spec.gates.p95Ms + 1e-6) reasons.push(`${name} p95 frame time is above the hop`);
  if (candidate.missedClips > 0 || candidate.acquisitionMs == null || candidate.acquisitionMs > spec.gates.acquisitionMs) {
    reasons.push(`${name} acquisition missed the 300 ms target`);
  }
}

export function runtimeBlock(samples: readonly ChordRuntimeSample[], spec: EvaluationSpec): string | null {
  const desktop = samples.filter((sample) => sample.label === "desktop");
  const lowPower = samples.filter((sample) => sample.label === "low-power");
  if (desktop.length === 0 || lowPower.length === 0) return "desktop and low-power runtime samples are both required";
  if (desktop.some((sample) => lowPower.some((other) => other.userAgent === sample.userAgent))) {
    return "runtime samples must come from two browsers";
  }
  for (const sample of samples) {
    if (sample.p95Ms > spec.gates.p95Ms + 1e-6) return `${sample.label} p95 frame time is above the hop`;
    if (sample.acquisitionMs == null || sample.acquisitionMs > spec.gates.acquisitionMs) return `${sample.label} acquisition is above 300 ms`;
  }
  return null;
}

export function gateReport(input: GateInput): ChordGateReport {
  const combined = {
    baseline: combine(input.pass2.baseline, input.unseen.baseline),
    candidate: combine(input.pass2.candidate, input.unseen.candidate),
  };
  const failures: string[] = [];
  const gaps: string[] = [];
  const warnings = ["Two passes are a small sample. This report is not a significance claim."];
  if (!input.settingsCompatible) failures.push("settings are not compatible with the dictionary");
  const comparable = input.pass2.candidate.clips > 0 && input.unseen.candidate.clips > 0;
  if (!comparable) gaps.push("pass 2 and unseen voicings both need confirmed takes");
  if (!input.regression || input.regression.candidate.clips === 0) gaps.push("the single-note regression set has no confirmed takes");
  if (comparable) {
    checkSplit("pass 2", input.pass2, input.spec, failures, true);
    checkSplit("unseen", input.unseen, input.spec, failures, true);
  }
  if (input.regression && input.regression.candidate.clips > 0) {
    const pair = input.regression;
    if (!finiteScore(pair.candidate) || !finiteScore(pair.baseline)) failures.push("regression produced an invalid score");
    if (pair.candidate.multiFretFrames > 0) failures.push("regression confirmed two frets on one string");
    for (const row of [
      held("regression event recall", pair.baseline.eventRecall, pair.candidate.eventRecall, input.spec.gates.nonInferior, true),
      held("regression event pitch F1", pair.baseline.eventPitchF1, pair.candidate.eventPitchF1, input.spec.gates.nonInferior, true),
      held("regression event position F1", pair.baseline.eventPositionF1, pair.candidate.eventPositionF1, input.spec.gates.nonInferior, true),
    ]) {
      if (row) failures.push(row);
    }
  }
  const gain = combined.candidate.positionF1 - combined.baseline.positionF1;
  const exactGain = combined.candidate.exactVoicing - combined.baseline.exactVoicing;
  const improved =
    gain + 1e-9 >= input.spec.gates.positionF1Gain ||
    (exactGain + 1e-9 >= input.spec.gates.exactVoicingGain &&
      combined.candidate.positionF1 + 1e-9 >= combined.baseline.positionF1 - input.spec.gates.nonInferior);
  if (comparable && !improved) failures.push("validation did not improve position F1 by 2 pp or exact voicing by 5 pp");
  const runtime = runtimeBlock(input.runtimeSamples, input.spec);
  if (runtime && (runtime.includes("above") || runtime.includes("acquisition"))) failures.push(runtime);
  else if (runtime) gaps.push(runtime);
  if (input.evidence !== "real") gaps.push("real guitar recordings are required before activation");
  const status = failures.length > 0 ? "failed" : gaps.length > 0 ? "insufficient" : "passed";
  return {
    status,
    evidence: input.evidence,
    reasons: [...failures, ...gaps],
    warnings,
    pass2: input.pass2,
    unseen: input.unseen,
    combined,
    regression: input.regression,
    objective: {
      baseline: chordObjective(combined.baseline, input.spec),
      candidate: chordObjective(combined.candidate, input.spec),
    },
    runtimeSamples: input.runtimeSamples,
  };
}

export function profileSavePolicy(report: ChordGateReport): { activate: boolean; save: boolean; experimental: boolean } {
  if (report.status === "passed") return { activate: true, save: true, experimental: false };
  if (report.status === "failed") return { activate: false, save: true, experimental: true };
  return { activate: false, save: false, experimental: false };
}

export function parseRuntimeSample(json: string): ChordRuntimeSample {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    throw new Error("runtime sample is not JSON");
  }
  if (!value || typeof value !== "object") throw new Error("runtime sample is incomplete");
  const sample = value as Partial<ChordRuntimeSample>;
  if (sample.label !== "desktop" && sample.label !== "low-power") throw new Error("runtime sample label is missing");
  if (typeof sample.userAgent !== "string" || sample.userAgent.length === 0) throw new Error("runtime sample browser is missing");
  if (typeof sample.p95Ms !== "number" || !Number.isFinite(sample.p95Ms)) throw new Error("runtime sample p95 is missing");
  return {
    label: sample.label,
    userAgent: sample.userAgent,
    p95Ms: sample.p95Ms,
    acquisitionMs: typeof sample.acquisitionMs === "number" && Number.isFinite(sample.acquisitionMs) ? sample.acquisitionMs : null,
    at: typeof sample.at === "string" ? sample.at : new Date().toISOString(),
  };
}
