import type { CompiledDictionary } from "@/lib/audio-detection/profiles/schema";
import type { DecoderConfig } from "@/lib/audio-detection/shared/config";
import type { StringNumber } from "@/lib/audio-detection/shared/types";
import type { NnlsSolver } from "./solver-types";

const ORDER: StringNumber[] = [6, 5, 4, 3, 2, 1];
const COST_EPS = 1e-9;

export type Hypothesis = {
  positions: number[];
  objective: number;
  residual2: number;
  fitLoss: number;
  cost: number;
  converged: boolean;
};

export type RemovalEvidence = {
  position: number;
  costMargin: number | null;
  removalFitGain: number | null;
  known: boolean;
};

export type CandidateNote = {
  position: number;
  string: StringNumber;
  reason: string;
};

type Support = Array<number | null>;

type Fit = {
  support: Support;
  positions: number[];
  objective: number;
  residual2: number;
  fitLoss: number;
  cost: number;
  converged: boolean;
  activation: Float64Array;
};

export type ConstrainedOutcome = {
  support: Support;
  fit: Fit | null;
  hypotheses: Hypothesis[];
  removals: RemovalEvidence[];
  searchIncomplete: boolean;
  refitCount: number;
  candidates: CandidateNote[];
};

type Meta = { key: string; string: StringNumber; fret: number; midi: number };

export function runConstrainedDecode(args: {
  dictionary: CompiledDictionary;
  cfg: DecoderConfig;
  alternatives: number[][];
  meta: Meta[];
  activation: Float64Array;
  solver: NnlsSolver;
  lambda: number;
  normB2: number;
  previousSelection?: Array<number | null>;
  deterministicBudget?: boolean;
  now?: () => number;
}): ConstrainedOutcome {
  const { dictionary, cfg, meta, activation } = args;
  const P = meta.length;
  const leakage = dictionary.leakageThresholds;
  const columns = dictionary.positionColumns;
  const now = args.now ?? (() => performance.now());
  const started = now();
  const short: number[][] = ORDER.map(() => []);
  const candidates: CandidateNote[] = [];
  const hypotheses: Hypothesis[] = [];
  let refitCount = 0;
  let searchIncomplete = false;

  function eligible(position: number): boolean {
    const absCut = (leakage[position] ?? 0) * cfg.absMinFactor;
    return activation[position] >= absCut && Number.isFinite(activation[position]);
  }

  for (let slot = 0; slot < ORDER.length; slot++) {
    const string = ORDER[slot];
    const ranked: number[] = [];
    for (let position = 0; position < P; position++) {
      if (meta[position]?.string !== string || !eligible(position)) continue;
      ranked.push(position);
    }
    ranked.sort((a, b) => activation[b] - activation[a] || a - b);
    for (const position of ranked.slice(0, cfg.candidatesPerString)) {
      short[slot].push(position);
      candidates.push({ position, string, reason: "top-activation" });
    }
    const previous = args.previousSelection?.[string];
    if (previous != null && previous >= 0 && previous < P && meta[previous]?.string === string && !short[slot].includes(previous)) {
      short[slot].push(previous);
      candidates.push({ position: previous, string, reason: "previous" });
    }
  }

  const aliasBudget = cfg.candidatesPerString;
  const aliasPool: number[] = [];
  for (const list of short) {
    for (const position of list) {
      for (const alias of args.alternatives[position] ?? []) {
        if (alias < 0 || alias >= P || aliasPool.includes(alias)) continue;
        const slot = ORDER.indexOf(meta[alias].string);
        if (slot < 0 || short[slot].includes(alias)) continue;
        aliasPool.push(alias);
      }
    }
  }
  aliasPool.sort((a, b) => activation[b] - activation[a] || a - b);
  for (const alias of aliasPool.slice(0, aliasBudget)) {
    const slot = ORDER.indexOf(meta[alias].string);
    if (slot < 0) continue;
    short[slot].push(alias);
    candidates.push({ position: alias, string: meta[alias].string, reason: "same-pitch" });
  }

  function supportKey(support: Support): string {
    return support.map((position) => (position == null ? "-" : String(position))).join(",");
  }

  function lexKey(support: Support): string {
    const positions = support.filter((position): position is number => position != null).sort((a, b) => a - b);
    return positions.join(",");
  }

  const cache = new Map<string, Fit>();

  function columnsOf(support: Support): number[] {
    const out: number[] = [];
    const seen = new Uint8Array(dictionary.K);
    for (const position of support) {
      if (position == null) continue;
      const attack = columns[position * 2] ?? -1;
      const sustain = columns[position * 2 + 1] ?? -1;
      if (attack >= 0 && !seen[attack]) {
        seen[attack] = 1;
        out.push(attack);
      }
      if (sustain >= 0 && sustain !== attack && !seen[sustain]) {
        seen[sustain] = 1;
        out.push(sustain);
      }
    }
    return out;
  }

  function remember(fit: Fit): void {
    hypotheses.push({
      positions: fit.positions,
      objective: fit.objective,
      residual2: fit.residual2,
      fitLoss: fit.fitLoss,
      cost: fit.cost,
      converged: fit.converged,
    });
  }

  function refit(support: Support): Fit | null {
    const key = supportKey(support);
    const cached = cache.get(key);
    if (cached) return cached;
    if (refitCount >= cfg.maxRefits) {
      searchIncomplete = true;
      return null;
    }
    if (!args.deterministicBudget && now() - started > cfg.refitBudgetMs) {
      searchIncomplete = true;
      return null;
    }
    refitCount += 1;
    const indices = columnsOf(support);
    const subset = args.solver.solveSubset(indices, args.lambda, {
      maxSweeps: cfg.restrictedSweeps,
      tol: 1e-6,
    });
    const energy = args.normB2 + 1e-12;
    const positionActivation = new Float64Array(P);
    const seen = new Map<number, number>();
    for (let index = 0; index < indices.length; index++) seen.set(indices[index], subset.h[index] ?? 0);
    for (const position of support) {
      if (position == null) continue;
      const attack = columns[position * 2] ?? -1;
      const sustain = columns[position * 2 + 1] ?? -1;
      const sum = Math.max(0, attack >= 0 ? seen.get(attack) ?? 0 : 0) + Math.max(0, sustain >= 0 ? seen.get(sustain) ?? 0 : 0);
      positionActivation[position] = sum;
    }
    const positions = support.filter((position): position is number => position != null);
    const fit: Fit = {
      support: support.slice(),
      positions,
      objective: subset.objective,
      residual2: subset.residual2,
      fitLoss: subset.residual2 / energy,
      cost: (2 * subset.objective) / energy,
      converged: subset.status === undefined || subset.status === "ok",
      activation: positionActivation,
    };
    cache.set(key, fit);
    remember(fit);
    return fit;
  }

  function betterSeed(next: Fit, current: Fit | null): boolean {
    if (!current) return true;
    if (next.objective < current.objective - COST_EPS) return true;
    if (current.objective < next.objective - COST_EPS) return false;
    return lexKey(next.support) < lexKey(current.support);
  }

  const argmax: Support = ORDER.map((_, slot) => short[slot].find((position) => eligible(position)) ?? null);
  const previous: Support = ORDER.map((string) => {
    const position = args.previousSelection?.[string];
    if (position == null || position < 0 || position >= P) return null;
    return meta[position]?.string === string ? position : null;
  });
  const seeds = [argmax, previous, ORDER.map(() => null)];
  let best: Fit | null = null;
  for (const seed of seeds) {
    const fit = refit(seed);
    if (fit && betterSeed(fit, best)) best = fit;
  }
  if (!best) {
    best = {
      support: ORDER.map(() => null),
      positions: [],
      objective: 0.5 * args.normB2,
      residual2: args.normB2,
      fitLoss: args.normB2 / (args.normB2 + 1e-12),
      cost: args.normB2 / (args.normB2 + 1e-12),
      converged: false,
      activation: new Float64Array(P),
    };
  }

  let current = best.support.slice();
  for (let pass = 0; pass < cfg.searchPasses; pass++) {
    let changed = false;
    for (let slot = 0; slot < ORDER.length; slot++) {
      const base = refit(current);
      if (!base) break;
      let bestSupport = current;
      let bestObjective = base.objective;
      const options = [...short[slot], null];
      for (const candidate of options) {
        if (candidate != null && meta[candidate]?.string !== ORDER[slot]) continue;
        const trial = current.slice();
        trial[slot] = candidate;
        const fit = refit(trial);
        if (!fit) break;
        if (fit.objective < bestObjective - COST_EPS) {
          bestSupport = trial;
          bestObjective = fit.objective;
          changed = true;
        }
      }
      current = bestSupport;
    }
    if (cfg.jointSwaps) {
      for (let slot = 0; slot < ORDER.length; slot++) {
        const position = current[slot];
        if (position == null) continue;
        for (const alias of args.alternatives[position] ?? []) {
          if (alias < 0 || alias >= P) continue;
          const aliasSlot = ORDER.indexOf(meta[alias].string);
          if (aliasSlot < 0 || aliasSlot === slot) continue;
          const moved = current.slice();
          moved[slot] = null;
          moved[aliasSlot] = alias;
          const kept = current.slice();
          kept[aliasSlot] = alias;
          for (const trial of [moved, kept]) {
            const fit = refit(trial);
            const base = refit(current);
            if (!fit || !base) {
              searchIncomplete = true;
              break;
            }
            if (fit.objective < base.objective - COST_EPS) {
              current = trial.slice();
              changed = true;
            }
          }
        }
      }
    }
    if (!changed || searchIncomplete) break;
  }

  let chosen = refit(current) ?? best;
  const dropped = chosen.support.slice();
  let droppedAny = false;
  for (let slot = 0; slot < ORDER.length; slot++) {
    const position = dropped[slot];
    if (position == null) continue;
    const absCut = Math.max(1e-8, (leakage[position] ?? 0) * cfg.absMinFactor);
    if ((chosen.activation[position] ?? 0) < absCut) {
      dropped[slot] = null;
      droppedAny = true;
    }
  }
  if (droppedAny) {
    const again = refit(dropped);
    if (again) chosen = again;
  }

  const removals: RemovalEvidence[] = [];
  if (cfg.alternatives) {
    for (const position of chosen.positions) {
      const slot = ORDER.indexOf(meta[position].string);
      const trials: Support[] = [];
      const without = chosen.support.slice();
      if (slot >= 0) without[slot] = null;
      trials.push(without);
      for (const alias of args.alternatives[position] ?? []) {
        if (alias < 0 || alias >= P || alias === position) continue;
        const aliasSlot = ORDER.indexOf(meta[alias].string);
        if (aliasSlot < 0) continue;
        const replaced = chosen.support.slice();
        if (slot >= 0) replaced[slot] = null;
        replaced[aliasSlot] = alias;
        trials.push(replaced);
      }
      let bestAlt: Fit | null = null;
      let missing = false;
      for (const trial of trials) {
        const fit = refit(trial);
        if (!fit || !fit.converged || !chosen.converged) {
          missing = true;
          continue;
        }
        if (!bestAlt || fit.cost < bestAlt.cost) bestAlt = fit;
      }
      if (!bestAlt) {
        removals.push({ position, costMargin: null, removalFitGain: null, known: false });
        continue;
      }
      removals.push({
        position,
        costMargin: bestAlt.cost - chosen.cost,
        removalFitGain: bestAlt.fitLoss - chosen.fitLoss,
        known: !missing && chosen.converged && bestAlt.converged && !searchIncomplete,
      });
    }
  }

  return {
    support: chosen.support,
    fit: chosen,
    hypotheses,
    removals,
    searchIncomplete,
    refitCount,
    candidates,
  };
}
