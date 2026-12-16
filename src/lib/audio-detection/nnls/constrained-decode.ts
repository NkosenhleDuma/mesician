import type { CompiledDictionary } from "@/lib/audio-detection/profiles/schema";
import { DEFAULT_SOLVER_CONFIG, type DecoderConfig } from "@/lib/audio-detection/shared/config";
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
  activation: number;
  midi: number;
};

export type CandidateRejection = {
  position: number;
  string: StringNumber;
  midi: number;
  activation: number;
  reason: "over-cap" | "ineligible" | "duplicate" | "residual-budget";
};

export type SwitchComparison = {
  position: number;
  incumbent: number;
  incumbentActivation: number | null;
  challengerActivation: number | null;
  known: boolean;
};

const REJECTION_CAP = 24;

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
  rejections: CandidateRejection[];
  switches: SwitchComparison[];
  /** True when the string's shortlist, including residual recovery, was non-empty. Indexed like `ORDER`. */
  hadCandidate: boolean[];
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
  /** Full-solve coefficients. Used only to recover residual candidates. */
  h?: ArrayLike<number>;
  /** Observation `b` paired with `h`. */
  observation?: ArrayLike<number>;
  deterministicBudget?: boolean;
  /** Relative KKT tolerance shared with the full solve. */
  tol?: number;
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
  const rejections: CandidateRejection[] = [];
  const ineligible: number[] = [];
  const hypotheses: Hypothesis[] = [];
  let refitCount = 0;
  let searchIncomplete = false;

  function eligible(position: number): boolean {
    const absCut = (leakage[position] ?? 0) * cfg.absMinFactor;
    return activation[position] >= absCut && Number.isFinite(activation[position]);
  }

  function described(position: number, reason: string): CandidateNote {
    return {
      position,
      string: meta[position].string,
      reason,
      activation: activation[position] ?? 0,
      midi: meta[position].midi,
    };
  }

  function reject(position: number, reason: CandidateRejection["reason"]): void {
    if (position < 0 || position >= P || rejections.length >= REJECTION_CAP) return;
    if (rejections.some((row) => row.position === position && row.reason === reason)) return;
    rejections.push({
      position,
      string: meta[position].string,
      midi: meta[position].midi,
      activation: activation[position] ?? 0,
      reason,
    });
  }

  for (let slot = 0; slot < ORDER.length; slot++) {
    const string = ORDER[slot];
    const ranked: number[] = [];
    for (let position = 0; position < P; position++) {
      if (meta[position]?.string !== string) continue;
      if (!eligible(position)) {
        if (Number.isFinite(activation[position])) ineligible.push(position);
        continue;
      }
      ranked.push(position);
    }
    ranked.sort((a, b) => activation[b] - activation[a] || a - b);
    for (const position of ranked.slice(0, cfg.candidatesPerString)) {
      short[slot].push(position);
      candidates.push(described(position, "top-activation"));
    }
    for (const position of ranked.slice(cfg.candidatesPerString)) reject(position, "over-cap");
    const previous = args.previousSelection?.[string];
    if (previous != null && previous >= 0 && previous < P && meta[previous]?.string === string && !short[slot].includes(previous)) {
      short[slot].push(previous);
      candidates.push(described(previous, "previous"));
    }
  }

  const aliasBudget = cfg.candidatesPerString;
  const aliasPool: number[] = [];
  for (const list of short) {
    for (const position of list) {
      for (const alias of args.alternatives[position] ?? []) {
        if (alias < 0 || alias >= P || aliasPool.includes(alias)) continue;
        const slot = ORDER.indexOf(meta[alias].string);
        if (slot < 0) continue;
        if (short[slot].includes(alias)) {
          reject(alias, "duplicate");
          continue;
        }
        aliasPool.push(alias);
      }
    }
  }
  aliasPool.sort((a, b) => activation[b] - activation[a] || a - b);
  for (const alias of aliasPool.slice(0, aliasBudget)) {
    const slot = ORDER.indexOf(meta[alias].string);
    if (slot < 0) continue;
    short[slot].push(alias);
    candidates.push(described(alias, "same-pitch"));
  }

  if (cfg.residualCandidates > 0 && args.h && args.observation) {
    const F = dictionary.F;
    const cols = dictionary.columns;
    const residual = new Float64Array(F);
    for (let bin = 0; bin < F; bin++) residual[bin] = args.observation[bin] ?? 0;
    const width = dictionary.K;
    for (let column = 0; column < width; column++) {
      const coeff = args.h[column] ?? 0;
      if (coeff === 0) continue;
      const base = column * F;
      for (let bin = 0; bin < F; bin++) residual[bin] -= coeff * (cols[base + bin] ?? 0);
    }
    let residualNorm = 0;
    for (let bin = 0; bin < F; bin++) residualNorm += residual[bin] * residual[bin];
    residualNorm = Math.sqrt(residualNorm);
    const taken = new Uint8Array(P);
    for (const list of short) {
      for (const position of list) taken[position] = 1;
    }
    const scored: Array<{ position: number; score: number }> = [];
    const cosine = (column: number): number => {
      if (column < 0 || !(residualNorm > 1e-12)) return 0;
      let dot = 0;
      let norm = 0;
      const base = column * F;
      for (let bin = 0; bin < F; bin++) {
        const value = cols[base + bin] ?? 0;
        dot += residual[bin] * value;
        norm += value * value;
      }
      const denom = residualNorm * Math.sqrt(norm);
      return denom > 0 ? dot / denom : 0;
    };
    for (let position = 0; position < P; position++) {
      if (taken[position]) continue;
      const attack = columns[position * 2] ?? -1;
      const sustain = columns[position * 2 + 1] ?? -1;
      const score = Math.max(cosine(attack), cosine(sustain));
      if (score > 0.05) scored.push({ position, score });
    }
    scored.sort((a, b) => b.score - a.score || a.position - b.position);
    for (const row of scored.slice(0, cfg.residualCandidates)) {
      const slot = ORDER.indexOf(meta[row.position].string);
      if (slot < 0 || short[slot].includes(row.position)) {
        reject(row.position, "duplicate");
        continue;
      }
      short[slot].push(row.position);
      candidates.push(described(row.position, "residual"));
    }
    for (const row of scored.slice(cfg.residualCandidates)) reject(row.position, "residual-budget");
  }

  ineligible.sort((a, b) => (activation[b] ?? 0) - (activation[a] ?? 0) || a - b);
  for (const position of ineligible) reject(position, "ineligible");

  const hadCandidate = short.map((list) =>
    list.some((position) => {
      const cut = (leakage[position] ?? 0) * cfg.absMinFactor;
      const raw = activation[position] ?? 0;
      if (Number.isFinite(raw) && raw > cut) return true;
      return candidates.some((row) => row.position === position && row.reason === "residual");
    }),
  );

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
      tol: args.tol ?? DEFAULT_SOLVER_CONFIG.tol,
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
    const sameMidi = new Map<number, number[]>();
    for (const position of chosen.positions) {
      const midi = meta[position].midi;
      const list = sameMidi.get(midi);
      if (list) list.push(position);
      else sameMidi.set(midi, [position]);
    }
    for (const position of chosen.positions) {
      const slot = ORDER.indexOf(meta[position].string);
      const trials: Support[] = [];
      const seen = new Set<string>();
      const addTrial = (support: Support) => {
        const key = supportKey(support);
        if (seen.has(key)) return;
        seen.add(key);
        trials.push(support);
      };
      const without = chosen.support.slice();
      if (slot >= 0) without[slot] = null;
      addTrial(without);
      for (const alias of args.alternatives[position] ?? []) {
        if (alias < 0 || alias >= P || alias === position) continue;
        const aliasSlot = ORDER.indexOf(meta[alias].string);
        if (aliasSlot < 0) continue;
        const replaced = chosen.support.slice();
        if (slot >= 0) replaced[slot] = null;
        replaced[aliasSlot] = alias;
        addTrial(replaced);
      }
      for (const other of sameMidi.get(meta[position].midi) ?? []) {
        if (other === position) continue;
        const otherSlot = ORDER.indexOf(meta[other].string);
        if (slot < 0 || otherSlot < 0) continue;
        const keepOther = chosen.support.slice();
        keepOther[slot] = null;
        keepOther[otherSlot] = other;
        addTrial(keepOther);
        const dropBoth = chosen.support.slice();
        dropBoth[slot] = null;
        dropBoth[otherSlot] = null;
        addTrial(dropBoth);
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

  const switches: SwitchComparison[] = [];
  for (let slot = 0; slot < ORDER.length; slot++) {
    const challenger = chosen.support[slot];
    const incumbent = args.previousSelection?.[ORDER[slot]];
    if (challenger == null || incumbent == null || incumbent === challenger) continue;
    if (incumbent < 0 || incumbent >= P || meta[incumbent]?.string !== ORDER[slot]) continue;
    const keepIncumbent = chosen.support.slice();
    keepIncumbent[slot] = incumbent;
    const cached = cache.get(supportKey(keepIncumbent));
    const incumbentFit = cached ?? (refitCount >= cfg.maxRefits ? null : refit(keepIncumbent));
    const known = Boolean(
      incumbentFit && incumbentFit.converged && chosen.converged && !searchIncomplete && incumbentFit.activation[incumbent] != null,
    );
    switches.push({
      position: challenger,
      incumbent,
      incumbentActivation: incumbentFit ? incumbentFit.activation[incumbent] ?? null : null,
      challengerActivation: chosen.activation[challenger] ?? null,
      known,
    });
  }

  return {
    support: chosen.support,
    fit: chosen,
    hypotheses,
    removals,
    searchIncomplete,
    refitCount,
    candidates,
    rejections,
    switches,
    hadCandidate,
  };
}
