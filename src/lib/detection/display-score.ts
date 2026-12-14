export const DISPLAY_SCORE_KEY = "mesician_display_score_v1";
export const DEFAULT_DISPLAY_SCORE = 0.5;
export const DISPLAY_SCORE_STEP = 0.05;

const DISPLAY_SCORE_EVENT = "mesician-display-score";

export const SCORE_CAPTION = {
  nnls: "Display threshold. NNLS match score is a heuristic, not a probability.",
  "basic-pitch": "Display threshold on Basic Pitch confidence.",
  yin: "Display threshold on YIN confidence (1 − CMNDF).",
} as const;

export type ScoreCaptionKind = keyof typeof SCORE_CAPTION;

export function clampDisplayScore(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_DISPLAY_SCORE;
  const steps = Math.round(value / DISPLAY_SCORE_STEP);
  const snapped = steps * DISPLAY_SCORE_STEP;
  if (snapped < 0) return 0;
  if (snapped > 1) return 1;
  return Number(snapped.toFixed(2));
}

function browserStorage(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function readDisplayScore(storage: Storage | null = browserStorage()): number {
  const raw = storage?.getItem(DISPLAY_SCORE_KEY);
  if (raw == null || raw === "") return DEFAULT_DISPLAY_SCORE;
  return clampDisplayScore(Number(raw));
}

export function writeDisplayScore(value: number, storage: Storage | null = browserStorage()): number {
  const next = clampDisplayScore(value);
  storage?.setItem(DISPLAY_SCORE_KEY, String(next));
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(DISPLAY_SCORE_EVENT, { detail: next }));
  }
  return next;
}

export function subscribeDisplayScore(onChange: (value: number) => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  const handle = (event: Event) => {
    const detail = event instanceof CustomEvent ? event.detail : undefined;
    onChange(typeof detail === "number" ? clampDisplayScore(detail) : readDisplayScore());
  };
  window.addEventListener(DISPLAY_SCORE_EVENT, handle);
  window.addEventListener("storage", handle);
  return () => {
    window.removeEventListener(DISPLAY_SCORE_EVENT, handle);
    window.removeEventListener("storage", handle);
  };
}
