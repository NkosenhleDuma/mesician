import type { SolverStatus } from "@/lib/audio-detection/shared/types";

export function solverColor(status: SolverStatus): string {
  switch (status) {
    case "ok":
      return "#34d399";
    case "silent":
      return "#71717a";
    case "budget":
      return "#f59e0b";
    case "maxIter":
      return "#fb923c";
    case "invalid":
      return "#f87171";
  }
}

export function fmt(value: number | null | undefined, digits = 3): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  const abs = Math.abs(value);
  if (abs !== 0 && (abs < 0.001 || abs >= 10000)) return value.toExponential(2);
  return value.toFixed(digits);
}
