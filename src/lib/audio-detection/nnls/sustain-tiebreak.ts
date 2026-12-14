export type SustainChoice = {
  p: number;
  margin: number;
  refitDelta: number | null;
  state: "candidate" | "ambiguous";
  alternatives: number[];
  reason?: string;
  alive: boolean;
  /**
   * When set, the tracker score keeps using this position's relative activation
   * so a sustain preference cannot drop a note below the exit gate.
   */
  scoreAnchor?: number;
};

/**
 * On a low-flux frame, an already string-ambiguous pair takes the candidate
 * with the higher sustain-column share. Clear margins and rejected positions
 * are left alone. The original margin and score anchor stay, so enter/exit
 * still follow the spectral score.
 */
export function applySustainTieBreak(
  chosen: SustainChoice[],
  lowFlux: boolean,
  wasCandidate: ArrayLike<number>,
  sustainShare: ArrayLike<number>,
  ): void {
  if (!lowFlux) return;
  for (const sel of chosen) {
    if (!sel.alive || sel.state !== "ambiguous" || sel.reason !== "string-ambiguous") continue;
    const options = [sel.p, ...sel.alternatives].filter((p) => wasCandidate[p] === 1);
    if (options.length < 2) continue;
    let winner = sel.p;
    let winnerShare = sustainShare[sel.p] ?? 0;
    for (const p of options) {
      if (p === sel.p) continue;
      const share = sustainShare[p] ?? 0;
      if (share > winnerShare + 1e-9) {
        winner = p;
        winnerShare = share;
      }
    }
    if (winner === sel.p) continue;
    sel.scoreAnchor = sel.p;
    sel.p = winner;
    sel.state = "candidate";
    sel.alternatives = [];
    sel.reason = "sustain-tiebreak";
  }
}
