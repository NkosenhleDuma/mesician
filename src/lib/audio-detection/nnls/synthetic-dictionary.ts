/** Standard tuning, string 6 → 1. */
export const OPEN_MIDI = [40, 45, 50, 55, 59, 64] as const;

/** Feature grid for the default 22050 Hz / 4096 / 40–8000 Hz extractor (`F = 1479`). */
export type HarmonicGrid = {
  F: number;
  binLo: number;
  analysisRate: number;
  fftSize: number;
  fMaxHz: number;
};

export const DEFAULT_HARMONIC_GRID: HarmonicGrid = {
  F: 1479,
  binLo: 8,
  analysisRate: 22050,
  fftSize: 4096,
  fMaxHz: 8000,
};

export type HarmonicPosition = { string: number; fret: number; midi: number };

/**
 * First `count` positions, string 6→1 and fret 0 upward.
 * 132 positions is 6 strings × frets 0..21. Larger counts extend the fret range.
 */
export function harmonicPositions(count: number): HarmonicPosition[] {
  const strings = [6, 5, 4, 3, 2, 1];
  const fretsPerString = Math.max(1, Math.ceil(count / strings.length));
  const positions: HarmonicPosition[] = [];
  for (let s = 0; s < strings.length && positions.length < count; s++) {
    for (let fret = 0; fret < fretsPerString && positions.length < count; fret++) {
      positions.push({ string: strings[s], fret, midi: OPEN_MIDI[s] + fret });
    }
  }
  return positions;
}

/**
 * Column-major `F*K` harmonic-comb dictionary. `K` is even: attack then sustain
 * for each position. Attack amplitudes are `k^-0.6`, sustain `k^-1.4`.
 * Each partial is split across the two neighbouring bins. Columns are L2-normalised.
 * The matrix is a function of `K` and the grid only.
 */
export function synthHarmonicDictionary(K: number, grid: HarmonicGrid = DEFAULT_HARMONIC_GRID): Float32Array {
  if (!Number.isInteger(K) || K < 0 || K % 2 !== 0) throw new Error("K must be a non-negative even integer");
  const { F, binLo, analysisRate, fftSize, fMaxHz } = grid;
  const out = new Float32Array(F * K);
  const positions = harmonicPositions(K / 2);
  const column = new Float64Array(F);
  for (let p = 0; p < positions.length; p++) {
    const f0 = 440 * 2 ** ((positions[p].midi - 69) / 12);
    for (let variant = 0; variant < 2; variant++) {
      column.fill(0);
      const slope = variant === 0 ? -0.6 : -1.4;
      for (let partial = 1; partial * f0 < fMaxHz; partial++) {
        const amp = partial ** slope;
        const t = (partial * f0 * fftSize) / analysisRate - binLo;
        const i0 = Math.floor(t);
        const frac = t - i0;
        addBin(column, F, i0, (1 - frac) * amp);
        addBin(column, F, i0 + 1, frac * amp);
      }
      let norm = 0;
      for (let i = 0; i < F; i++) norm += column[i] * column[i];
      norm = Math.sqrt(norm);
      const base = (p * 2 + variant) * F;
      if (norm > 0) {
        for (let i = 0; i < F; i++) out[base + i] = column[i] / norm;
      }
    }
  }
  return out;
}

function addBin(column: Float64Array, F: number, index: number, value: number): void {
  if (index >= 0 && index < F && value !== 0) column[index] += value;
}
