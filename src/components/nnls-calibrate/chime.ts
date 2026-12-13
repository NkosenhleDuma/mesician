export const CHIME_MS = 200;

export type ChimeKind = "accept" | "flag" | "reject";

/** Short oscillator beeps through the capture context. A closed context is ignored. */
export function chime(kind: ChimeKind, ctx: AudioContext | null, enabled = true): void {
  if (!enabled || !ctx || ctx.state === "closed") return;
  const now = ctx.currentTime;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.connect(gain);
  gain.connect(ctx.destination);
  gain.gain.setValueAtTime(0.0001, now);
  if (kind === "accept") {
    osc.frequency.setValueAtTime(880, now);
    osc.frequency.setValueAtTime(1320, now + 0.06);
    gain.gain.exponentialRampToValueAtTime(0.15, now + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.12);
    osc.stop(now + 0.13);
  } else if (kind === "flag") {
    osc.frequency.setValueAtTime(660, now);
    gain.gain.exponentialRampToValueAtTime(0.15, now + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.12);
    osc.stop(now + 0.13);
  } else {
    osc.frequency.setValueAtTime(220, now);
    gain.gain.exponentialRampToValueAtTime(0.15, now + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.2);
    osc.stop(now + 0.21);
  }
  osc.start(now);
}
