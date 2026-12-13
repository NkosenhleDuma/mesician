/** Five confident readings whose spread is at most ±3 cents lock the median. */
export function pushTuningReading(
  buffer: number[],
  cents: number | null,
  confidence: number,
): { buffer: number[]; locked: number | null } {
  if (cents === null || !Number.isFinite(cents) || confidence < 0.8) return { buffer: [], locked: null };
  const next = [...buffer, cents];
  if (next.length < 5) return { buffer: next, locked: null };
  const window = next.slice(-5);
  const min = Math.min(...window);
  const max = Math.max(...window);
  if (max - min > 6) return { buffer: window.slice(-4), locked: null };
  const sorted = [...window].sort((a, b) => a - b);
  return { buffer: [], locked: sorted[2] ?? null };
}
