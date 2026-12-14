import type { FeatureConfig } from "./config";

/**
 * Inclusive FFT bin range for `cfg`.
 * `binLo = ceil(fMinHz * fftSize / analysisRate)`, `binHi = floor(fMaxHz * fftSize / analysisRate)`.
 */
export function featureBinRange(cfg: FeatureConfig): { binLo: number; binHi: number; F: number } {
  if (!(cfg.fMinHz < cfg.fMaxHz && cfg.fMaxHz < cfg.analysisRate / 2)) {
    throw new Error("fMinHz < fMaxHz < analysisRate/2");
  }
  const binLo = Math.ceil((cfg.fMinHz * cfg.fftSize) / cfg.analysisRate);
  const binHi = Math.floor((cfg.fMaxHz * cfg.fftSize) / cfg.analysisRate);
  return { binLo, binHi, F: binHi - binLo + 1 };
}

/**
 * Sorted feature fields plus the bin range. `hop` is excluded.
 * Whitening parameters join the fingerprint only for inverse-magnitude weighting,
 * so an identity dictionary keeps the hash it was built with.
 */
export function canonicalFeatureJson(cfg: FeatureConfig): string {
  const { binLo, binHi, F } = featureBinRange(cfg);
  const payload: Record<string, string | number | boolean> = {
    analysisRate: cfg.analysisRate,
    fftSize: cfg.fftSize,
    window: cfg.window,
    fMinHz: cfg.fMinHz,
    fMaxHz: cfg.fMaxHz,
    representation: cfg.representation,
    highpassHz: cfg.highpassHz,
    noiseSubtract: cfg.noiseSubtract,
    noiseSubtractFactor: cfg.noiseSubtractFactor,
    weighting: cfg.weighting,
    preprocVersion: cfg.preprocVersion,
    binLo,
    binHi,
    F,
  };
  if (cfg.weighting === "inverse-magnitude") {
    payload.whiteningGamma = cfg.whiteningGamma;
    payload.maxRelativeWeight = cfg.maxRelativeWeight;
  }
  const sorted: Record<string, string | number | boolean> = {};
  for (const key of Object.keys(payload).sort()) {
    const value = payload[key];
    if (value === undefined) throw new Error(`Missing fingerprint field ${key}`);
    sorted[key] = value;
  }
  return JSON.stringify(sorted);
}

/** `"f1-"` plus the SHA-256 hex of {@link canonicalFeatureJson}. */
export async function featureFingerprint(cfg: FeatureConfig): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonicalFeatureJson(cfg)));
  const hex = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `f1-${hex}`;
}

/** FNV-1a 32-bit over UTF-8 bytes, as 8 lowercase hex characters. */
export function fnv1a32(s: string): string {
  let hash = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(s)) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}
