import { percentileOf } from "@/lib/audio-detection/nnls/benchmark";

/**
 * Display scale for absolute heatmap cells.
 * The 99th percentile of `values`. An empty or non-positive result is 1,
 * so a silent ring still divides cleanly.
 */
export function heatmapScale(values: ArrayLike<number>): number {
  const n = values.length;
  if (n === 0) return 1;
  const p = percentileOf(values, n, 0.99);
  return p > 0 ? p : 1;
}

export function clamp01(value: number): number {
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}
