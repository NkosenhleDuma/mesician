import {
  runConstrainedDecode,
  type CandidateNote,
  type CandidateRejection,
  type Hypothesis,
  type RemovalEvidence,
  type SwitchComparison,
} from "./constrained-decode";
import type { CompactPosition, PitchHypothesis } from "@/lib/audio-detection/detector/detector";
import type { CellKey, CompiledDictionary } from "@/lib/audio-detection/profiles/schema";
import type { DecoderConfig } from "@/lib/audio-detection/shared/config";
import type { GuitarProfile, PositionState, StringNumber } from "@/lib/audio-detection/shared/types";
import { midiAt, parsePositionKey } from "@/lib/audio-detection/shared/tuning";
import type { NnlsSolver, SolveResult } from "./solver-types";
import { applySustainTieBreak } from "./sustain-tiebreak";

/** Same-pitch alternatives as position indices. The spec's `CellKey[][]` is indexed as `a_q`. */
export interface DecoderContext {
  dictionary: CompiledDictionary;
  profile: Pick<GuitarProfile, "strings">;
  cfg: DecoderConfig;
  alternatives: number[][];
}

export interface DecodeInput {
  h: Float64Array;
  solve: SolveResult;
  solver: NnlsSolver;
  sessionSevere: boolean;
  /**
   * True when the latest onset is older than the sustain window.
   * Lets an already ambiguous string prefer its sustain column. Off by default.
   */
  lowFlux?: boolean;
  /** Position index per string number, or null. Index 0 is unused. */
  previousSelection?: Array<number | null>;
  /** Ignore the wall-clock refit budget. Offline analysis sets this. */
  deterministicBudget?: boolean;
  /** Relative KKT tolerance for restricted refits. Defaults to the solver preset. */
  tol?: number;
}

export interface SelectedPosition {
  p: number;
  key: CellKey;
  string: StringNumber;
  fret: number;
  midi: number;
  activation: number;
  rel: number;
  margin: number;
  refitDelta: number | null;
  score: number;
  state: "candidate" | "ambiguous";
  alternatives: number[];
  reason?: string;
  /** `h_sustain / (h_attack + h_sustain)` for this position. */
  sustainShare?: number;
  /** Normalised cost(alternative) − cost(selected). Null when the comparison was not run. */
  costMargin?: number | null;
  /** Normalised residual improvement from keeping this position. Null when unknown. */
  removalFitGain?: number | null;
  marginKnown?: boolean;
  /**
   * Independently refitted activations when this fret challenges the previous one.
   * `known: false` means the incumbent was not refitted; do not treat it as zero.
   */
  switchEvidence?: {
    incumbentActivation: number;
    challengerActivation: number;
    known: boolean;
  };
}

export type StringEvidenceState = "silent" | "unresolved" | "selected";

export interface PositionSnapshot {
  key: CellKey;
  string: StringNumber;
  fret: number;
  midi: number;
  activation: number;
  rel: number;
  margin: number;
  score: number;
  state: PositionState;
  reason?: string;
  sustainShare?: number;
}

export interface DecodeResult {
  /** Length P. Reused across frames; valid until the next `decode`. */
  positionActivations: Float32Array;
  selected: SelectedPosition[];
  inspection: CompactPosition[];
  pitches: PitchHypothesis[];
  relativeResidual: number;
  gated: boolean;
  gateReason?: "residual" | "solver" | "session";
  /** Refitted position energy. Not a copy of the raw heatmap. */
  refitActivations: Float32Array;
  /** Position index per string number, or null. Index 0 is unused. */
  selectionByString: Array<number | null>;
  hypotheses: Hypothesis[];
  removals: RemovalEvidence[];
  searchIncomplete: boolean;
  refitCount: number;
  candidates: CandidateNote[];
  rejections: CandidateRejection[];
  /** Index is the string number. Index 0 is unused. */
  stringEvidence: StringEvidenceState[];
  /** Valid until the next `decode`. */
  positionAt(p: number): PositionSnapshot;
}

const REFIT_LIMIT = 12;
const STRING_ORDER: StringNumber[] = [6, 5, 4, 3, 2, 1];

type Selection = {
  p: number;
  margin: number;
  refitDelta: number | null;
  state: "candidate" | "ambiguous";
  alternatives: number[];
  reason?: string;
  score: number;
  alive: boolean;
  /** Position whose relative activation still defines the spectral score. */
  scoreAnchor?: number;
};

function clamp01(value: number): number {
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

/**
 * Turns one NNLS solution into position evidence.
 * `res(S)` is `solveSubset(columns(S)).residual2 / ||b||²`, not the square-root residual.
 */
export function createDecoder(ctx: DecoderContext): {
  decode(input: DecodeInput): DecodeResult;
  setConfig(cfg: DecoderConfig): void;
} {
  const dictionary = ctx.dictionary;
  const P = dictionary.positionKeys.length;
  const columns = dictionary.positionColumns;
  const leakage = dictionary.leakageThresholds;
  const meta = dictionary.positionKeys.map((key) => {
    const parsed = parsePositionKey(key);
    return {
      key,
      string: parsed.string,
      fret: parsed.fret,
      midi: midiAt(ctx.profile, parsed.string, parsed.fret),
    };
  });

  const activation = new Float64Array(P);
  const sustainShareOf = new Float64Array(P);
  const rel = new Float64Array(P);
  const marginOf = new Float64Array(P);
  const scoreOf = new Float64Array(P);
  const positionActivations = new Float32Array(P);
  const refitActivations = new Float32Array(P);
  const blankSelection = (): Array<number | null> => [null, null, null, null, null, null, null];
  const blankEvidence = (): StringEvidenceState[] => ["silent", "silent", "silent", "silent", "silent", "silent", "silent"];

  function evidenceFor(hadCandidate: boolean[] | undefined, support: Array<number | null> | undefined, states: Array<"candidate" | "ambiguous" | undefined>, incomplete: boolean): StringEvidenceState[] {
    const evidence = blankEvidence();
    for (let slot = 0; slot < STRING_ORDER.length; slot++) {
      const string = STRING_ORDER[slot];
      const position = support?.[slot];
      const had = hadCandidate?.[slot] ?? false;
      const state = position == null ? undefined : states[position];
      if (position != null && state === "candidate" && !incomplete) evidence[string] = "selected";
      else if (had || position != null) evidence[string] = "unresolved";
      else evidence[string] = "silent";
    }
    return evidence;
  }
  const state: PositionState[] = Array.from({ length: P }, () => "rejected");
  const reason: Array<string | undefined> = Array.from({ length: P }, () => undefined);
  const wasCandidate = new Uint8Array(P);
  let cfg = ctx.cfg;

  function positionAt(p: number): PositionSnapshot {
    const row = meta[p];
    if (!row) throw new Error(`position ${p} is outside the dictionary`);
    const snap: PositionSnapshot = {
      key: row.key,
      string: row.string,
      fret: row.fret,
      midi: row.midi,
      activation: activation[p] ?? 0,
      rel: rel[p] ?? 0,
      margin: marginOf[p] ?? 0,
      score: scoreOf[p] ?? 0,
      state: state[p] ?? "rejected",
      sustainShare: sustainShareOf[p] ?? 0,
    };
    const why = reason[p];
    if (why) snap.reason = why;
    return snap;
  }

  function columnsOf(positions: number[]): number[] {
    const out: number[] = [];
    const seen = new Uint8Array(dictionary.K);
    for (const p of positions) {
      const attack = columns[p * 2] ?? -1;
      const sustain = columns[p * 2 + 1] ?? -1;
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

  function empty(relativeResidual: number, gated: boolean, gateReason?: DecodeResult["gateReason"]): DecodeResult {
    positionActivations.fill(0);
    refitActivations.fill(0);
    activation.fill(0);
    rel.fill(0);
    marginOf.fill(0);
    scoreOf.fill(0);
    sustainShareOf.fill(0);
    wasCandidate.fill(0);
    for (let p = 0; p < P; p++) {
      state[p] = "rejected";
      reason[p] = undefined;
    }
    return {
      positionActivations,
      selected: [],
      inspection: [],
      pitches: [],
      relativeResidual,
      gated,
      gateReason,
      refitActivations,
      selectionByString: blankSelection(),
      hypotheses: [],
      removals: [],
      searchIncomplete: false,
      refitCount: 0,
      candidates: [],
      rejections: [],
      stringEvidence: blankEvidence(),
      positionAt,
    };
  }

  function decode(input: DecodeInput): DecodeResult {
    const solve = input.solve;
    if (solve.status === "silent" || solve.status === "invalid") {
      return empty(solve.status === "silent" ? 0 : 1, solve.status === "invalid", solve.status === "invalid" ? "solver" : undefined);
    }

    const normB2 = solve.normB2;
    const normB = Math.sqrt(normB2);
    const h = input.h;
    for (let p = 0; p < P; p++) {
      const attack = columns[p * 2] ?? -1;
      const sustain = columns[p * 2 + 1] ?? -1;
      const attackH = attack >= 0 ? Math.max(0, h[attack] ?? 0) : 0;
      const sustainH = sustain >= 0 ? Math.max(0, h[sustain] ?? 0) : 0;
      let sum = attackH + sustainH;
      if (!Number.isFinite(sum) || sum < 0) sum = 0;
      activation[p] = sum;
      sustainShareOf[p] = sum > 0 ? sustainH / sum : 0;
      rel[p] = normB > 0 ? sum / normB : 0;
      positionActivations[p] = sum;
      marginOf[p] = 0;
      scoreOf[p] = 0;
      state[p] = "rejected";
      reason[p] = undefined;
      wasCandidate[p] = 0;
    }

    const relativeResidual = normB > 0 ? Math.sqrt(Math.max(0, solve.residual2)) / normB : 0;
    if (cfg.constrained) return finishConstrained(input, normB2, relativeResidual);
    const candidates: number[] = [];
    for (let p = 0; p < P; p++) {
      const absCut = (leakage[p] ?? 0) * cfg.absMinFactor;
      if (activation[p] < absCut) {
        reason[p] = "below-leakage";
        continue;
      }
      if (rel[p] < cfg.relMin) {
        reason[p] = "below-rel";
        continue;
      }
      wasCandidate[p] = 1;
      candidates.push(p);
    }

    const grouped = new Map<StringNumber, number[]>();
    for (const p of candidates) {
      const string = meta[p].string;
      const list = grouped.get(string);
      if (list) list.push(p);
      else grouped.set(string, [p]);
    }
    for (const list of grouped.values()) {
      list.sort((a, b) => activation[b] - activation[a] || a - b);
    }

    const chosen: Selection[] = [];
    for (const string of STRING_ORDER) {
      const list = grouped.get(string);
      if (!list || list.length === 0) continue;
      const best = list[0];
      const second = list[1];
      const bestAct = activation[best];
      const margin = second === undefined || !(bestAct > 0) ? 1 : (bestAct - activation[second]) / bestAct;
      chosen.push({
        p: best,
        margin,
        refitDelta: null,
        state: "candidate",
        alternatives: [],
        score: 0,
        alive: true,
      });
    }

    let refits = 0;
    const residualCache = new Map<string, number>();
    const selectedSet = (): number[] => chosen.filter((sel) => sel.alive).map((sel) => sel.p);

    function residual(positions: number[]): number | null {
      const key = positions.slice().sort((a, b) => a - b).join(",");
      const cached = residualCache.get(key);
      if (cached !== undefined) return cached;
      if (refits >= REFIT_LIMIT) return null;
      refits += 1;
      const subset = input.solver.solveSubset(columnsOf(positions), solve.lambda);
      const value = normB2 > 0 ? subset.residual2 / normB2 : 0;
      residualCache.set(key, value);
      return value;
    }

    for (const sel of chosen) {
      const list = grouped.get(meta[sel.p].string);
      const second = list && list.length > 1 ? list[1] : undefined;
      if (second === undefined || sel.margin >= cfg.stringMargin) continue;
      const current = selectedSet();
      const swapped = current.map((p) => (p === sel.p ? second : p));
      const base = residual(current);
      const alt = residual(swapped);
      if (base === null || alt === null) continue;
      const delta = alt - base;
      sel.refitDelta = delta;
      if (Math.abs(delta) < cfg.ambiguityDelta) {
        sel.state = "ambiguous";
        sel.alternatives = [second];
        sel.reason = "string-ambiguous";
      } else if (delta < 0) {
        sel.p = second;
        sel.reason = "swapped-by-refit";
      }
    }

    applySustainTieBreak(chosen, input.lowFlux === true, wasCandidate, sustainShareOf);

    const dropped = new Set<number>();
    let limitHit = false;
    const markLimit = (from: number): void => {
      for (let index = from; index < chosen.length; index++) {
        const sel = chosen[index];
        if (!sel.alive || !qualifying(sel.p)) continue;
        sel.state = "ambiguous";
        sel.reason = "refit-limit";
      }
    };

    function qualifying(p: number): boolean {
      const alts = ctx.alternatives[p];
      if (!alts) return false;
      for (const q of alts) {
        if (q === p || q < 0 || q >= P) continue;
        if (activation[q] >= (leakage[q] ?? 0)) return true;
      }
      return false;
    }

    function ownerOf(string: StringNumber, except: number): boolean {
      for (const sel of chosen) {
        if (!sel.alive || sel.p === except) continue;
        if (meta[sel.p].string === string) return true;
      }
      return false;
    }

    for (let index = 0; index < chosen.length; index++) {
      const sel = chosen[index];
      if (!sel.alive) continue;
      let guard = 0;
      while (sel.alive && guard < 8) {
        guard += 1;
        const origin = sel.p;
        const alts = ctx.alternatives[origin] ?? [];
        let moved = false;
        for (const q of alts) {
          if (q === origin || q < 0 || q >= P) continue;
          if (activation[q] < (leakage[q] ?? 0)) continue;
          if (limitHit) break;
          const active = new Set(selectedSet());
          if (!active.has(sel.p)) break;
          if (active.has(q)) {
            const rBoth = residual(selectedSet());
            const rP = residual(selectedSet().filter((p) => p !== q));
            const rQ = residual(selectedSet().filter((p) => p !== sel.p));
            if (rBoth === null || rP === null || rQ === null) {
              limitHit = true;
              break;
            }
            if (Math.min(rP, rQ) - rBoth > cfg.ambiguityDelta) continue;
            const dropQ = rQ >= rP;
            const drop = dropQ ? q : sel.p;
            const kept = chosen.find((item) => item.alive && item.p === (dropQ ? sel.p : q));
            const victim = chosen.find((item) => item.alive && item.p === drop);
            if (victim) victim.alive = false;
            dropped.add(drop);
            reason[drop] = "unison-rejected";
            if (kept && Math.abs(rP - rQ) < cfg.ambiguityDelta) {
              kept.state = "ambiguous";
              if (!kept.alternatives.includes(drop)) kept.alternatives.push(drop);
              kept.reason = "same-pitch-ambiguous";
            }
            if (!sel.alive) break;
          } else {
            if (dropped.has(q)) continue;
            if (ownerOf(meta[q].string, sel.p)) continue;
            const current = selectedSet();
            const replaced = current.map((p) => (p === sel.p ? q : p));
            const base = residual(current);
            const alt = residual(replaced);
            if (base === null || alt === null) {
              limitHit = true;
              break;
            }
            const delta = alt - base;
            sel.refitDelta = delta;
            if (Math.abs(delta) < cfg.ambiguityDelta) {
              sel.state = "ambiguous";
              if (!sel.alternatives.includes(q)) sel.alternatives.push(q);
              sel.reason = "same-pitch-ambiguous";
            } else if (delta < 0) {
              sel.p = q;
              sel.state = "candidate";
              sel.alternatives = [];
              sel.reason = "swapped-by-refit";
              moved = true;
              break;
            }
          }
        }
        if (limitHit) {
          markLimit(index);
          break;
        }
        if (!moved || sel.p === origin) break;
      }
      if (limitHit) break;
    }

    const fitPenalty = 1 - Math.min(1, relativeResidual);
    function scoreFor(sel: Selection): number {
      let margin = sel.margin;
      if (sel.refitDelta !== null && cfg.ambiguityDelta > 0) {
        const boosted = Math.min(1, (Math.abs(sel.refitDelta) / cfg.ambiguityDelta) * cfg.stringMargin);
        margin = Math.max(margin, boosted);
      }
      const scoredAt = sel.scoreAnchor ?? sel.p;
      const relTerm = cfg.relRef > 0 ? clamp01(rel[scoredAt] / cfg.relRef) : 0;
      const marginTerm = cfg.marginRef > 0 ? clamp01(margin / cfg.marginRef) : 0;
      return relTerm * marginTerm * fitPenalty;
    }

    let ranked = chosen.filter((sel) => sel.alive);
    for (const sel of ranked) sel.score = scoreFor(sel);
    ranked.sort((a, b) => b.score - a.score || activation[b.p] - activation[a.p] || a.p - b.p);
    if (ranked.length > cfg.maxPositions) {
      for (const extra of ranked.slice(cfg.maxPositions)) reason[extra.p] = "cap";
      ranked = ranked.slice(0, cfg.maxPositions);
    }
    const kept = new Set(ranked.map((sel) => sel.p));

    for (let p = 0; p < P; p++) {
      if (wasCandidate[p] && !kept.has(p) && !reason[p]) reason[p] = "string-competitor";
    }
    for (const sel of ranked) {
      state[sel.p] = sel.state;
      reason[sel.p] = sel.reason;
      marginOf[sel.p] = sel.margin;
      scoreOf[sel.p] = sel.score;
    }
    for (let p = 0; p < P; p++) {
      if (kept.has(p)) continue;
      state[p] = "rejected";
      if (wasCandidate[p] || reason[p]) {
        const rawMargin = marginOf[p] ?? 0;
        const relTerm = cfg.relRef > 0 ? clamp01(rel[p] / cfg.relRef) : 0;
        const marginTerm = cfg.marginRef > 0 ? clamp01(rawMargin / cfg.marginRef) : 0;
        scoreOf[p] = relTerm * marginTerm * fitPenalty;
      }
    }

    let gated = false;
    let gateReason: DecodeResult["gateReason"];
    if (relativeResidual > cfg.residualMax) {
      gated = true;
      gateReason = "residual";
    } else if (solve.status === "budget" || solve.status === "maxIter") {
      gated = true;
      gateReason = "solver";
    } else if (input.sessionSevere) {
      gated = true;
      gateReason = "session";
    }

    const selected: SelectedPosition[] = ranked.map((sel) => {
      const row = meta[sel.p];
      const item: SelectedPosition = {
        p: sel.p,
        key: row.key,
        string: row.string,
        fret: row.fret,
        midi: row.midi,
        activation: activation[sel.p],
        rel: rel[sel.p],
        margin: sel.margin,
        refitDelta: sel.refitDelta,
        score: sel.score,
        state: sel.state,
        alternatives: sel.alternatives.slice(),
        sustainShare: sustainShareOf[sel.p] ?? 0,
      };
      if (sel.reason) item.reason = sel.reason;
      return item;
    });

    const groups = new Map<number, { indices: number[]; selected: Selection[] }>();
    for (const sel of ranked) {
      const midi = meta[sel.p].midi;
      let group = groups.get(midi);
      if (!group) {
        group = { indices: [], selected: [] };
        groups.set(midi, group);
      }
      group.selected.push(sel);
      if (!group.indices.includes(sel.p)) group.indices.push(sel.p);
      for (const q of sel.alternatives) {
        if (q >= 0 && q < P && !group.indices.includes(q)) group.indices.push(q);
      }
    }
    const pitches: PitchHypothesis[] = [...groups.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([midi, group]) => {
        let relSum = 0;
        for (const p of group.indices) relSum += rel[p] ?? 0;
        const pitchScore = (cfg.relRef > 0 ? clamp01(relSum / cfg.relRef) : 0) * fitPenalty;
        const resolvedSel = group.selected.filter((sel) => sel.state === "candidate");
        const keys = group.indices.slice().sort((a, b) => a - b).map((p) => meta[p].key);
        return {
          midi,
          pitchScore,
          positions: keys,
          resolved: resolvedSel.length === 1 ? meta[resolvedSel[0].p].key : null,
        };
      });

    const refitOf = new Map<number, number | null>();
    for (const sel of chosen) refitOf.set(sel.p, sel.refitDelta);

    const inspection: CompactPosition[] = [];
    for (let p = 0; p < P; p++) {
      if (rel[p] < cfg.inspectionRel) continue;
      const row: CompactPosition = {
        key: meta[p].key,
        activation: activation[p],
        rel: rel[p],
        score: scoreOf[p],
        margin: marginOf[p],
        state: state[p],
        sustainShare: sustainShareOf[p] ?? 0,
      };
      if (reason[p]) row.reason = reason[p];
      if (refitOf.has(p)) row.refitDelta = refitOf.get(p) ?? null;
      inspection.push(row);
    }
    inspection.sort((a, b) => b.activation - a.activation || a.key.localeCompare(b.key));

    return {
      positionActivations,
      selected,
      inspection,
      pitches,
      relativeResidual,
      gated,
      gateReason,
      refitActivations: copyActivations(positionActivations),
      selectionByString: selectionFrom(selected),
      hypotheses: [],
      removals: [],
      searchIncomplete: false,
      refitCount: refits,
      candidates: [],
      rejections: [],
      stringEvidence: legacyEvidence(selected),
      positionAt,
    };
  }

  function legacyEvidence(rows: SelectedPosition[]): StringEvidenceState[] {
    const evidence = blankEvidence();
    for (const row of rows) evidence[row.string] = row.state === "candidate" ? "selected" : "unresolved";
    return evidence;
  }

  function copyActivations(source: Float32Array): Float32Array {
    refitActivations.set(source);
    return refitActivations;
  }

  function selectionFrom(rows: SelectedPosition[]): Array<number | null> {
    const selection = blankSelection();
    for (const row of rows) selection[row.string] = row.p;
    return selection;
  }

  function finishConstrained(input: DecodeInput, normB2: number, relativeResidual: number): DecodeResult {
    const outcome = runConstrainedDecode({
      dictionary,
      cfg,
      alternatives: ctx.alternatives,
      meta,
      activation,
      solver: input.solver,
      lambda: input.solve.lambda,
      normB2,
      previousSelection: input.previousSelection,
      h: input.h,
      observation: input.solver.observation(),
      deterministicBudget: input.deterministicBudget,
      tol: input.tol,
    });
    refitActivations.fill(0);
    const fit = outcome.fit;
    if (fit) {
      for (let position = 0; position < P; position++) refitActivations[position] = fit.activation[position] ?? 0;
    }
    for (const candidate of outcome.candidates) wasCandidate[candidate.position] = 1;
    const removalOf = new Map(outcome.removals.map((row) => [row.position, row]));
    const switchOf = new Map<number, SwitchComparison>(outcome.switches.map((row) => [row.position, row]));
    const selected: SelectedPosition[] = [];
    for (let slot = 0; slot < STRING_ORDER.length; slot++) {
      const position = outcome.support[slot];
      if (position == null) continue;
      const row = meta[position];
      const removal = removalOf.get(position);
      const known = cfg.alternatives ? removal?.known === true : true;
      let chosenState: "candidate" | "ambiguous" = "candidate";
      let why: string | undefined;
      if (outcome.searchIncomplete) {
        chosenState = "ambiguous";
        why = "search-incomplete";
      } else if (
        cfg.alternatives &&
        (!known || (removal?.costMargin ?? 0) < cfg.minCostMargin || (removal?.removalFitGain ?? 0) < cfg.minRemovalFitGain)
      ) {
        chosenState = "ambiguous";
        why = known ? "alternative-close" : "unverified";
      }
      const margin = removal?.costMargin ?? 0;
      const relTerm = cfg.relRef > 0 ? clamp01((rel[position] ?? 0) / cfg.relRef) : 0;
      const marginTerm = known && cfg.minCostMargin > 0 ? clamp01(Math.max(0, margin) / cfg.minCostMargin) : known ? 1 : 0.5;
      const gain = removal?.removalFitGain ?? 0;
      const fitTerm =
        known && cfg.minRemovalFitGain > 0 ? clamp01(Math.max(0, gain) / cfg.minRemovalFitGain) : known ? 1 : 0.5;
      const score = relTerm * marginTerm * fitTerm * (1 - Math.min(1, relativeResidual));
      state[position] = chosenState;
      reason[position] = why;
      marginOf[position] = margin;
      scoreOf[position] = score;
      const item: SelectedPosition = {
        p: position,
        key: row.key,
        string: row.string,
        fret: row.fret,
        midi: row.midi,
        activation: fit?.activation[position] ?? 0,
        rel: rel[position] ?? 0,
        margin,
        refitDelta: removal?.removalFitGain ?? null,
        score,
        state: chosenState,
        alternatives: (ctx.alternatives[position] ?? []).slice(),
        sustainShare: sustainShareOf[position] ?? 0,
        costMargin: removal?.costMargin ?? null,
        removalFitGain: removal?.removalFitGain ?? null,
        marginKnown: known,
      };
      const compared = switchOf.get(position);
      if (compared) {
        item.switchEvidence = {
          incumbentActivation: compared.incumbentActivation ?? 0,
          challengerActivation: compared.challengerActivation ?? 0,
          known: compared.known && compared.incumbentActivation != null && compared.challengerActivation != null,
        };
      }
      if (why) item.reason = why;
      selected.push(item);
    }

    let gated = false;
    let gateReason: DecodeResult["gateReason"];
    if (relativeResidual > cfg.residualMax) {
      gated = true;
      gateReason = "residual";
    } else if (input.solve.status === "budget" || input.solve.status === "maxIter") {
      gated = true;
      gateReason = "solver";
    } else if (input.sessionSevere) {
      gated = true;
      gateReason = "session";
    }

    const groups = new Map<number, { indices: number[]; resolved: SelectedPosition[] }>();
    for (const sel of selected) {
      let group = groups.get(sel.midi);
      if (!group) {
        group = { indices: [], resolved: [] };
        groups.set(sel.midi, group);
      }
      group.indices.push(sel.p);
      if (sel.state === "candidate") group.resolved.push(sel);
      for (const alias of sel.alternatives) {
        if (!group.indices.includes(alias)) group.indices.push(alias);
      }
    }
    const pitches: PitchHypothesis[] = [...groups.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([midi, group]) => ({
        midi,
        pitchScore: cfg.relRef > 0 ? clamp01(group.indices.reduce((sum, position) => sum + (rel[position] ?? 0), 0) / cfg.relRef) : 0,
        positions: group.indices.slice().sort((a, b) => a - b).map((position) => meta[position].key),
        resolved: group.resolved.length === 1 ? meta[group.resolved[0].p].key : null,
      }));

    const inspection: CompactPosition[] = [];
    for (let position = 0; position < P; position++) {
      if ((rel[position] ?? 0) < cfg.inspectionRel && state[position] === "rejected") continue;
      const row: CompactPosition = {
        key: meta[position].key,
        activation: activation[position] ?? 0,
        rel: rel[position] ?? 0,
        score: scoreOf[position] ?? 0,
        margin: marginOf[position] ?? 0,
        state: state[position] ?? "rejected",
        sustainShare: sustainShareOf[position] ?? 0,
      };
      if (reason[position]) row.reason = reason[position];
      const removal = removalOf.get(position);
      if (removal) {
        row.refitDelta = removal.removalFitGain;
        row.costMargin = removal.costMargin;
        row.removalFitGain = removal.removalFitGain;
      }
      inspection.push(row);
    }
    inspection.sort((a, b) => b.activation - a.activation || a.key.localeCompare(b.key));

    return {
      positionActivations,
      selected,
      inspection,
      pitches,
      relativeResidual,
      gated,
      gateReason,
      refitActivations,
      selectionByString: selectionFrom(selected),
      hypotheses: outcome.hypotheses,
      removals: outcome.removals,
      searchIncomplete: outcome.searchIncomplete,
      refitCount: outcome.refitCount,
      candidates: outcome.candidates,
      rejections: outcome.rejections,
      stringEvidence: evidenceFor(
        outcome.hadCandidate,
        outcome.support,
        state as Array<"candidate" | "ambiguous" | undefined>,
        outcome.searchIncomplete,
      ),
      positionAt,
    };
  }

  return {
    decode,
    setConfig(next: DecoderConfig) {
      cfg = next;
    },
  };
}
