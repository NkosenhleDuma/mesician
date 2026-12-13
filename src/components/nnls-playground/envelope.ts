export type Envelope = { min: Float32Array; max: Float32Array };

/**
 * Min and max of `pcm` in `buckets` equal-width sample groups.
 * Empty buckets stay at 0. A non-positive bucket count returns empty arrays.
 */
export function envelope(pcm: ArrayLike<number>, buckets: number): Envelope {
  const count = Math.max(0, Math.floor(buckets));
  const min = new Float32Array(count);
  const max = new Float32Array(count);
  if (count === 0 || pcm.length === 0) return { min, max };
  min.fill(Number.POSITIVE_INFINITY);
  max.fill(Number.NEGATIVE_INFINITY);
  const n = pcm.length;
  for (let i = 0; i < n; i++) {
    const bucket = Math.min(count - 1, Math.floor((i * count) / n));
    const value = pcm[i];
    if (value < min[bucket]) min[bucket] = value;
    if (value > max[bucket]) max[bucket] = value;
  }
  for (let bucket = 0; bucket < count; bucket++) {
    if (!Number.isFinite(min[bucket])) {
      min[bucket] = 0;
      max[bucket] = 0;
    }
  }
  return { min, max };
}
