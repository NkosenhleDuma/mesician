import type { SolverConfig } from "@/lib/audio-detection/shared/config";
import type { SolverBackendName, SolverStatus } from "@/lib/audio-detection/shared/types";

/**
 * Fields of `SolverConfig` read by `NnlsSolver.solve`.
 * `lambdaMode` selects relative (`alpha * max(q)`) or absolute (`lambdaAbs`) regularisation.
 * `maxSweeps` caps coordinate-descent passes. `tol` is the normalised KKT tolerance.
 * `timeBudgetMs` stops a solve after the budget, checked once per sweep.
 * `silenceGateFactor` scales the noise norm; the gate is off when the noise norm is 0.
 */
export type SolverParams = Pick<
  SolverConfig,
  "lambdaMode" | "alpha" | "lambdaAbs" | "maxSweeps" | "tol" | "timeBudgetMs" | "silenceGateFactor"
>;

/** One frame's solver outcome. `solution()` holds `h` until the next solve or reset. */
export interface SolveResult {
  /** Why the solve stopped. */
  status: SolverStatus;
  /** Coordinate-descent sweeps actually run. Zero when the frame never enters the loop. */
  iterations: number;
  /** Penalised objective `½‖Ah−b‖² + λ‖h‖₁`. */
  objective: number;
  /** Normalised KKT residual of the last sweep. Zero when no sweep ran. */
  kkt: number;
  /** Regularisation weight used for this frame. */
  lambda: number;
  /** `‖b‖²`, accumulated in f64. */
  normB2: number;
  /** `‖Ah−b‖²`, clipped at zero. */
  residual2: number;
  /** Wall time of this `solve` call, in milliseconds. */
  solveMs: number;
  /** `½ Σ mu (z − zPrev)²`. Zero when continuity is off. */
  temporal?: number;
}

/** Result of a cold subset refit. `h` is a view valid until the next `solveSubset`. */
export interface SubsetResult {
  /** Penalised objective of the subset solution, using the cached observation energy. */
  objective: number;
  /** `‖A_S h_S − b‖²` from the cached `q` and Gram. */
  residual2: number;
  /** Sweeps run on the subset. */
  iterations: number;
  /** Length-`n` view of the subset coefficients. The main solution is left unchanged. */
  h: Float64Array;
  /** Why the subset solve stopped. */
  status?: SolverStatus;
  /** Continuity energy included in `objective`. */
  temporal?: number;
}

/** Per-frame continuity state. `mu` of all zeros leaves the objective unchanged. */
export type TemporalParams = {
  /** Length P. */
  mu: ArrayLike<number>;
  /** Length P. Previous constrained or raw position activation. */
  zPrev: ArrayLike<number>;
  /** Length K. Column → position index, or -1. */
  columnPosition: ArrayLike<number>;
};

export type SubsetSolveOptions = {
  maxSweeps?: number;
  tol?: number;
};

/**
 * L1-regularised non-negative least squares, `min_{h≥0} ½‖Ah−b‖² + λ‖h‖₁`.
 * `dictionary()`, `observation()` and `solution()` are views. Call the getter again
 * after `loadDictionary`, `reset`, or any `await` — a WASM memory growth detaches them.
 */
export interface NnlsSolver {
  /** Backend that produced this instance. */
  readonly backend: SolverBackendName;
  /** Observation length. */
  readonly F: number;
  /** Dictionary width (number of templates). */
  readonly K: number;
  /** Writable `F*K` column-major dictionary. Call `loadDictionary` after writing it. */
  dictionary(): Float32Array;
  /** Builds the Gram matrix from `dictionary()` and sets `h = 0`. */
  loadDictionary(): void;
  /** Writable length-`F` observation. The feature extractor writes `b` here. */
  observation(): Float32Array;
  /** Length-`K` view of `h`, valid until the next `solve` or `reset`. */
  solution(): Float64Array;
  /** L2 norm of the noise feature vector. `0` disables the silence gate. */
  setNoiseNorm(norm: number): void;
  /**
   * Position continuity for the next `solve` and `solveSubset`.
   * `null` or a zero `mu` reproduces the unregularised objective.
   */
  setTemporal(params: TemporalParams | null): void;
  /**
   * Solves the current observation.
   * Pass `warm` for a contiguous frame (`!gapBefore`) so the previous `h` is reused.
   */
  solve(params: SolverParams, warm: boolean): SolveResult;
  /**
   * Cold refit on at most 16 cached columns. Uses `G` and `q` from the last full solve.
   * Does not read `A` again and does not modify `solution()`.
   */
  solveSubset(indices: ArrayLike<number>, lambda: number, options?: SubsetSolveOptions): SubsetResult;
  /** Writes `out = A h` into the first `F` entries of `out`. */
  reconstruct(out: Float32Array): void;
  /** Sets `h = 0`. */
  reset(): void;
  /** Releases WASM memory. A no-op for the TypeScript backend. */
  dispose(): void;
}

/** Async constructor used by the worker when the backend is chosen at runtime. */
export type SolverFactory = (F: number, K: number) => Promise<NnlsSolver>;

/**
 * Numeric status codes shared with the WASM ABI.
 * `0` ok, `1` silent, `2` budget, `3` maxIter, `4` invalid.
 */
export const SOLVER_STATUS_CODES: Record<number, SolverStatus> = {
  0: "ok",
  1: "silent",
  2: "budget",
  3: "maxIter",
  4: "invalid",
};
