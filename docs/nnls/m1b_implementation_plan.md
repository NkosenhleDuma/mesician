# M1B — NNLS Solvers: TypeScript, Rust/WASM (scalar + SIMD), Fixtures, Parity and Benchmarks

Status: Desktop recorded. wasm-simd p95 is 0.438 ms at K = 264 on an i7-9700K (target ≤ 1.5 ms). Android phone numbers are still a manual pass.
Last updated: 2026-12-13
Links: [README](README.md) · [Requirements draft](requirements_draft.md) §4 · Previous: [M1A](m1a_implementation_plan.md) · Next: [M2A](m2a_implementation_plan.md)

## 1. Goal and outcome

Implement the L1-regularised non-negative least-squares solver that turns each feature frame `b` (length F = 1479) into non-negative template activations `h` (length K, up to about 300):

\[ \min_{h \ge 0} \tfrac12 \lVert A h - b \rVert_2^2 + \lambda \lVert h \rVert_1 \]

There are three backends behind one interface (`NnlsSolver`):
- **`ts`:** pure TypeScript. The reference and fallback.
- **`wasm-scalar`:** Rust compiled to `wasm32-unknown-unknown`.
- **`wasm-simd`:** the same Rust built with `+simd128`. This is the default on modern Android Chrome.

When this phase is done:
- All three backends agree with an independent Lawson-Hanson reference and with SciPy-generated fixtures. They are compared on objective and reconstruction, at a relative tolerance of 1e-4.
- The detection worker solves every frame with the best available backend against a synthetic dictionary.
- A benchmark records p50/p95/p99 solve time on desktop and on the Android phone.

WASM is required from the start because the main target is a phone with an iRig.

## 2. Prerequisites

- M0 (Vitest, `shared/types.ts` with `SolverStatus` and `SolverBackendName`, and `shared/config.ts` with `SolverConfig` and `DEFAULT_SOLVER_CONFIG`).
- M1A (`FeatureExtractor`, which writes into a caller-supplied buffer; `nnls.worker.ts`; `protocol.ts`; `NnlsWorkerClient`; the smoke panel).
- Toolchain, verified on the dev machine on 2026-12-13:
  - `rustc 1.87.0`, `cargo 1.87.0`
  - **wasm32 target not installed.** Run `rustup target add wasm32-unknown-unknown`; the build script does this automatically.
  - Python with `numpy 1.26.4` and `scipy 1.11.4`
  - Node v24
- The Docker build doesn't need Rust: the `.wasm` artifacts are committed under `public/wasm/`.

## 3. Context: current code

- There is no Rust or WASM in the repo today, and no `wasm/` directory. [Dockerfile](../../Dockerfile) copies `public/` into the image, so committed artifacts ship automatically.
- The worker from M1A posts `ready{backend:"none"}`. It extracts features into an internal buffer and has a "solver stub" location in `drain()`.
- `SolverConfig` defaults (canonical, from the README):
  - `backend: "auto"`, `lambdaMode: "relative"`, `alpha: 0.02`, `lambdaAbs: 0`
  - `maxSweeps: 30`, `tol: 1e-3`, `timeBudgetMs: 8`, `silenceGateFactor: 3`
  - All are initial values, tuned in M4.
- No `SharedArrayBuffer` is available (no COOP/COEP). WASM memory is private to the worker, which is fine.

## 4. Scope and non-goals

- In scope:
  - `solver-types.ts`, `solver-ts.ts` and `solver-reference-lh.ts`
  - fixture generation
  - the Rust crate, its build and check scripts, and the committed artifacts
  - the `solver-wasm.ts` loader
  - parity tests
  - worker integration and backend selection
  - benchmarks (a Node CLI and an in-worker button)
- Non-goals:
  - real dictionaries from calibration (M2A; use synthetic dictionaries here)
  - decoder and tracker (M3A)
  - multithreading or WASM threads (no SAB)
  - GPU

## 5. Design

### 5.1 Algorithm (identical in every backend)

**Storage:**
- `A`: F × K, **column-major Float32**, columns L2-normalised by the builder. In WASM it lives in linear memory and is written directly by JS.
- `G = AᵀA`: K × K **Float64**, computed once in `loadDictionary`.
- `q`, `h`, `Gh`: Float64 length K, preallocated.
- `b`: Float32 length F, written by `FeatureExtractor.extract(frame, solver.observation())`, so there is no copy.

**Per frame `solve(params, warm)`:**
1. `normB2 = Σ b²` (accumulate in f64).
2. **Silence gate:** if `sqrt(normB2) < silenceGateFactor × noiseNorm` (and `noiseNorm > 0`), set `h = 0` and return `status:"silent"`, `iterations:0`.
3. If any `b` is non-finite, set `h = 0`, call `reset()`, and return `status:"invalid"`.
4. `q = Aᵀb`, with `qMax = max(q)`.
5. Lambda: `lambda = lambdaMode === "relative" ? alpha × max(qMax, 0) : lambdaAbs`.
6. Start point:
   - If `warm` (the frame is contiguous, so the caller passes `!gapBefore`) and the previous status was not `invalid`, keep `h` and recompute `Gh = G h`. This costs O(K²); to save time, skip it when `h` is all zero.
   - Otherwise set `h = 0` and `Gh = 0`.
7. **Coordinate-descent sweeps,** `for sweep in 1..maxSweeps`:
   ```
   for i in 0..K-1:
     if G[i,i] < 1e-12: continue
     hNew = max(0, h[i] + (q[i] - lambda - Gh[i]) / G[i,i])
     d = hNew - h[i]
     if d != 0: h[i] = hNew; Gh += d * G[:, i]      // G symmetric -> column i contiguous in column-major
   kkt = max_i viol_i / (qMax + 1e-12), where grad_i = Gh[i] - q[i] + lambda,
         viol_i = h[i] > 0 ? |grad_i| : max(0, -grad_i)   (skip i with G[i,i] < 1e-12)
   if kkt < tol: status = "ok"; break
   if nowMs() - t0 > timeBudgetMs: status = "budget"; break
   ```
   If the loop ends without a break, `status = "maxIter"`.
8. **Outputs** (`hq = h·q`, `hGh = h·Gh`, `sumH = Σh`):
   - `objective = 0.5·normB2 − hq + 0.5·hGh + lambda·sumH`
   - `residual2 = max(0, normB2 − 2·hq + hGh)`, which is ‖Ah − b‖²
   - plus `iterations` (sweeps run), `kkt`, `lambda`, `normB2` and `solveMs`
9. If anything is NaN or Infinity after solving, zero `h`, `reset()`, and return `status:"invalid"`.

**`solveSubset(indices, lambda)`** is used by the M3A decoder's swap refits:
- Take the sub-Gram `G[S,S]` and sub-vector `q[S]` from the **cached** `G` and the `q` of the **last** `solve`. There is no new Aᵀb.
- Cold start. Run the same sweeps with `maxSweeps = 100`, `tol = 1e-6` and no time budget. `|S| ≤ 16`.
- Write the subset solution to `subsetH[0..n)` and return `objective` and `residual2` (computed with `q[S]` and `G[S,S]`). Leave the main `h` untouched.

**`reconstruct(out)`** computes `out = A h` (F, Float32). It's for debug views only and is never on the per-frame hot path unless requested.

### 5.2 Interface `src/lib/audio-detection/nnls/solver-types.ts`

```ts
import type { SolverStatus, SolverBackendName } from "../shared/types";
import type { SolverConfig } from "../shared/config";

export type SolverParams = Pick<SolverConfig, "lambdaMode" | "alpha" | "lambdaAbs" | "maxSweeps" | "tol" | "timeBudgetMs" | "silenceGateFactor">;
export interface SolveResult {
  status: SolverStatus; iterations: number; objective: number; kkt: number;
  lambda: number; normB2: number; residual2: number; solveMs: number;
}
export interface SubsetResult { objective: number; residual2: number; iterations: number; h: Float64Array /* view, length n */ }
export interface NnlsSolver {
  readonly backend: SolverBackendName;
  readonly F: number;
  readonly K: number;
  /** Writable F*K column-major view; write columns then call loadDictionary(). */
  dictionary(): Float32Array;
  loadDictionary(): void;                       // computes G; resets h
  /** Writable length-F view; FeatureExtractor writes b here before solve(). */
  observation(): Float32Array;
  /** Read-only length-K view of the current solution (valid until next solve/reset). */
  solution(): Float64Array;
  setNoiseNorm(norm: number): void;             // L2 norm of the noise feature vector (0 disables gate)
  solve(params: SolverParams, warm: boolean): SolveResult;
  solveSubset(indices: ArrayLike<number>, lambda: number): SubsetResult;
  reconstruct(out: Float32Array): void;         // out = A h
  reset(): void;                                // h = 0
  dispose(): void;
}
export type SolverFactory = (F: number, K: number) => Promise<NnlsSolver>;
export const SOLVER_STATUS_CODES: Record<number, SolverStatus> = { 0: "ok", 1: "silent", 2: "budget", 3: "maxIter", 4: "invalid" };
```

**Views can be invalidated.** In WASM, `dictionary()`, `observation()` and `solution()` return views over `memory.buffer`. Callers must call the getter again after `loadDictionary`/`reset`, and never cache a view across an `await`. The WASM wrapper also re-creates its views whenever `memory.buffer !== this.lastBuffer` (cheap guard).

### 5.3 TypeScript backend `src/lib/audio-detection/nnls/solver-ts.ts`

`export function createTsSolver(F: number, K: number, now: () => number = () => performance.now()): NnlsSolver`

- Allocate everything up front: `A` (Float32 F·K), `G` (Float64 K·K), `q/h/Gh` (Float64 K), `b` (Float32 F), `subsetH` (Float64 16), and subset scratch (`Gs` 16×16, `qs`, `Ghs`).
- Compute `q` with f64 accumulation (JS numbers).
- Allocate nothing in `solve`.

### 5.4 Reference `src/lib/audio-detection/nnls/solver-reference-lh.ts`

An independent Lawson–Hanson active-set NNLS, used **only in tests**:
- Dense, Float64, unoptimised.
- For λ > 0, solve the equivalent problem through the normal equations: minimise `½hᵀGh − (q − λ)ᵀh`, `h ≥ 0`, via an active set on `G`.
- Export `nnlsLawsonHanson(A: Float64Array, F: number, K: number, b: Float64Array, lambda: number): Float64Array`.

### 5.5 Fixtures `scripts/nnls/gen_fixtures.py` → `src/lib/audio-detection/nnls/__fixtures__/*.json`

Each case is seeded (`numpy.random.default_rng(seed)`):

| Case | F × K | Notes |
| --- | --- | --- |
| `random_sparse` | 200×40 | 5 active columns, noise 1e-3 |
| `duplicate_columns` | 200×30 | columns 3 and 17 identical |
| `rank_deficient` | 100×60 | K > F |
| `zero_input` | 200×40 | b = 0 |
| `near_zero_column` | 200×40 | one column norm 1e-14 (not normalised) |
| `ill_conditioned` | 200×40 | pairs with cosine 0.999 |
| `guitar_sized` | 1479×264 | harmonic-comb columns (synthetic guitar-like), 3 active |

- Every case runs with `lambda ∈ {0, 0.02·max(Aᵀb)}`.
- For λ = 0, use `scipy.optimize.nnls`. For λ > 0, use `scipy.optimize.minimize(method="L-BFGS-B", bounds=[(0,None)]*K, jac=True)` on the penalised objective, with `ftol=1e-15, gtol=1e-12, maxiter=20000`.
- JSON shape:
  ```
  {name, F, K, lambda, A_b64 (f32 LE col-major), b_b64 (f32 LE),
   h_ref_b64 (f64 LE), objective_ref, residual2_ref, seed, scipy, numpy}
  ```
- Columns are L2-normalised except in `near_zero_column`.
- Keep the total committed size under 8 MB: `guitar_sized` uses f32 for A, about 1.5 MB per case.
- Add `src/lib/audio-detection/nnls/__fixtures__/README.md` with the regenerate command: `python3 scripts/nnls/gen_fixtures.py`.

**Comparison rule** (all tests): compare objective and reconstruction (`‖A h − A h_ref‖ / max(‖A h_ref‖, 1e-12)`) at a relative tolerance of 1e-4. **Don't compare raw coefficients.** Duplicate columns make `h` non-unique.

### 5.6 Rust crate `wasm/nnls/`

```
wasm/nnls/
  Cargo.toml            # [lib] crate-type = ["cdylib","rlib"]; no dependencies
  rust-toolchain.toml   # [toolchain] channel = "1.87.0"; targets = ["wasm32-unknown-unknown"]
  src/lib.rs            # extern "C" ABI, State, exports
  src/solver.rs         # algorithm (generic over dot/axpy kernels)
  src/kernels.rs        # scalar + #[cfg(target_feature = "simd128")] SIMD kernels
  src/time.rs           # now_ms(): wasm -> extern "env" import; native -> std::time::Instant
  tests/fixtures.rs     # reads ../../src/lib/audio-detection/nnls/__fixtures__/*.json (minimal hand-written JSON+base64 parse; no deps)
```

`Cargo.toml` release profile: `opt-level=3, lto=true, codegen-units=1, panic="abort", strip=true, debug=false`.

**ABI (version 1)**. All functions are `#[no_mangle] pub extern "C"`:

```rust
nnls_abi_version() -> u32                       // 1
nnls_create(f: u32, k: u32) -> *mut State       // allocates ALL buffers; null on failure
nnls_dict_ptr(s) -> *mut f32                    // F*K col-major
nnls_obs_ptr(s) -> *mut f32                     // F
nnls_h_ptr(s) -> *mut f64                       // K
nnls_subset_idx_ptr(s) -> *mut i32              // capacity 16
nnls_subset_h_ptr(s) -> *mut f64                // capacity 16
nnls_stats_ptr(s) -> *mut f64                   // [iterations, objective, kkt, lambda, status, normB2, residual2, solveMs]
nnls_load_dictionary(s)                         // computes G, resets h
nnls_set_noise_norm(s, norm: f64)
nnls_solve(s, lambda_mode: u32 /*0 rel,1 abs*/, lambda_abs: f64, alpha: f64, max_sweeps: u32,
           tol: f64, budget_ms: f64, silence_gate: f64, warm: u32) -> u32   // status code
nnls_solve_subset(s, n: u32, lambda: f64) -> u32   // reads subset_idx[0..n), writes subset_h, stats[1]=objective, stats[6]=residual2, stats[0]=iterations
nnls_reconstruct(s, out: *mut f32)              // out must point into wasm memory (use nnls_alloc_f32)
nnls_alloc_f32(n: u32) -> *mut f32              // for debug buffers; call only at init (may grow memory)
nnls_reset(s); nnls_destroy(s)
// import: env.now_ms() -> f64
```

**Kernels:**
- **Scalar build:** `q[j]` accumulates in f64 from f32 products.
- **SIMD build:** `q[j]` uses `f32x4` lanes over the column, with a 4-way unrolled accumulation, a horizontal sum, then promotion to f64. The `Gh += d·G[:,i]` update uses `f64x2`.
- **`G` computation:** f64 accumulation in both builds (it runs once).

**Rules:**
- No allocation after `nnls_create`, except `nnls_alloc_f32`, which is called at init.
- No panics in exports: validate pointers and sizes, and return status 4 (`invalid`) on bad input.

**Native tests:** `cargo test --manifest-path wasm/nnls/Cargo.toml` runs every fixture through the rlib, scalar path only, with the same comparison rule.

### 5.7 Build and check script `scripts/build-nnls-wasm.sh`

```bash
#!/usr/bin/env bash
set -euo pipefail
# 1. cd repo root; rustup target add wasm32-unknown-unknown (idempotent)
# 2. common flags: RUSTFLAGS_BASE="--remap-path-prefix=$PWD=/src --remap-path-prefix=$HOME/.cargo=/cargo"
# 3. scalar:  RUSTFLAGS="$RUSTFLAGS_BASE" cargo build --release --target wasm32-unknown-unknown \
#               --manifest-path wasm/nnls/Cargo.toml --target-dir "$OUT/target-scalar"
#    simd:    RUSTFLAGS="$RUSTFLAGS_BASE -C target-feature=+simd128" ... --target-dir "$OUT/target-simd"
# 4. copy nnls.wasm -> $DEST/nnls-scalar.wasm, $DEST/nnls-simd.wasm
# 5. write $DEST/nnls-manifest.json: {abiVersion:1, rustc:"$(rustc --version)", files:{"nnls-simd.wasm":{sha256,bytes},"nnls-scalar.wasm":{...}}}
# Modes: default DEST=public/wasm, OUT=target/nnls-wasm.
#        --check: OUT=$(mktemp -d), DEST=$OUT/dest; build, then compare sha256 with public/wasm/nnls-manifest.json and the
#        committed files; exit 1 with a diff message on mismatch; rm -rf temp.
```

- The crate name is `nnls`, so the artifact is `target/wasm32-unknown-unknown/release/nnls.wasm`.
- Add `target/` (Rust build output) to `.gitignore` if it isn't already ignored. Commit `public/wasm/*`.

### 5.8 Loader `src/lib/audio-detection/nnls/solver-wasm.ts`

```ts
export const SIMD_PROBE: Uint8Array;  // minimal module using v128 (e.g. the 30-byte wasm-feature-detect simd probe; inline bytes)
export function simdSupported(): boolean;           // WebAssembly.validate(SIMD_PROBE), cached
export async function loadWasmModule(url: string, fetchImpl?: typeof fetch): Promise<WebAssembly.Module>;
  // compileStreaming(fetch(url)) when available + content-type ok, else compile(await (await fetch(url)).arrayBuffer())
export async function createWasmSolver(module: WebAssembly.Module, backend: "wasm-simd" | "wasm-scalar", F: number, K: number): Promise<NnlsSolver>;
  // instantiate with { env: { now_ms: () => performance.now() } }; check nnls_abi_version() === 1;
  // s = nnls_create(F,K) (throw if 0); THEN build views; guard memory.buffer identity on each getter
export async function createBestSolver(opts: { wasmBaseUrl: string; preferred: SolverConfig["backend"]; F: number; K: number }):
  Promise<{ solver: NnlsSolver; backend: SolverBackendName; simd: boolean; fallbackReason?: string }>;
  // order for "auto": wasm-simd (if simdSupported) -> wasm-scalar -> ts; explicit backend: try it, else fall back and report reason
```

- Cache the compiled `WebAssembly.Module` per URL in the worker so a new dictionary (different K) only re-instantiates.
- For a new `K`, call `dispose()` on the old solver (`nnls_destroy`) and create a new one.
- Node tests read the files with `fs.readFileSync("public/wasm/…")` and use `WebAssembly.compile`.

### 5.9 Worker integration

- `init` stores `wasmBaseUrl` and preloads the modules (both are about 20–60 KB). It posts `ready{backend, simd}` from `createBestSolver` using a probe size (`F` from the feature config, `K = 2`). The real solver is created when a dictionary loads.
- New inbound message `{ type: "loadSyntheticDictionary"; K: number; seed: number }`. It exists for M1B testing only and is removed or kept dev-only after M2A:
  - it builds harmonic-comb columns for K/2 positions × 2 variants (the same generator as the fixture `guitar_sized`)
  - it creates the solver and loads the dictionary
- In `drain()`, for each frame:
  1. `features.extract(frame, solver.observation())`
  2. `r = solver.solve(params, !frame.gapBefore)`
  3. record `solverMs`, `iterations` and `status`
- Telemetry adds `solverMsP50`, `solverMsP95`, `solverMsP99`, `maxIterRate`, `budgetRate`, `silentRate` and `backend`.
- `setConfig({solver:{backend}})` re-creates the solver with the requested backend and reloads the current dictionary columns, which are kept in a JS-side `Float32Array` copy.
- **New inbound message** `{ type: "benchmark"; requestId: number; K: number; F: number; frames: number; backends: SolverBackendName[] }`. It produces the outbound `{ type: "benchmarkResult"; requestId; results: BenchResult[] }`:
  ```ts
  type BenchResult = { backend: SolverBackendName; K: number; F: number; frames: number;
    p50: number; p95: number; p99: number; maxIterRate: number; budgetRate: number; meanIterations: number };
  ```
  Use synthetic observations: random mixes of 1–6 positions plus noise, seeded, with warm starts across a sequence of similar frames.

### 5.10 Benchmarks

- **`scripts/nnls/benchmark-solver.ts`** (`npm run nnls:bench-solver -- --frames 2000 --k 264,300`):
  - runs in Node with `ts` and both WASM files
  - prints a Markdown table and writes `reports/nnls/solver-bench-<ISO>.json` (`reports/` is gitignored in M4; create that ignore entry now if it's missing)
- **Playground:** a "Solver benchmark" button in the smoke panel (and later in M3B's `TelemetryPanel`). It posts `benchmark` to the worker, shows the same table, and copies it as Markdown.
- **Targets** (initial, revisit in M4): at K = 264, F = 1479, `wasm-simd` p95 ≤ 4 ms on the Android phone and ≤ 1.5 ms on desktop. Combined feature + solve p95 must stay under the hop period (23.2 ms) with margin; the budget is 8 ms solve.

## 6. Step-by-step todos

- [ ] **M1B-01 Solver types**
  - Files: `src/lib/audio-detection/nnls/solver-types.ts`
  - Steps: implement 5.2.
  - Done when: tsc passes. Every member has a JSDoc comment.
  - Tests: none.
- [ ] **M1B-02 TypeScript solver**
  - Files: `nnls/solver-ts.ts`, `nnls/solver-ts.test.ts`
  - Steps: implement 5.1 and 5.3.
  - Done when the unit tests pass:
    - 2×2 hand-worked cases (λ = 0 and λ > 0)
    - the silence gate
    - NaN input returns `invalid` and zeroes `h`
    - warm start reduces iterations on a repeated frame
    - `solveSubset` on the full support equals `solve`
    - `residual2` equals the directly computed ‖Ah − b‖² within 1e-9 relative
    - no allocations in `solve` (code review)
  - Tests: as listed.
- [ ] **M1B-03 Lawson-Hanson reference**
  - Files: `nnls/solver-reference-lh.ts`, `solver-reference-lh.test.ts`
  - Steps: implement 5.4.
  - Done when: it satisfies KKT to 1e-8 on random small problems and matches `solver-ts` by the comparison rule.
  - Tests: as listed.
- [ ] **M1B-04 Fixture generator**
  - Files: `scripts/nnls/gen_fixtures.py`, `src/lib/audio-detection/nnls/__fixtures__/*.json` + `README.md`
  - Steps: implement 5.5 and commit the output.
  - Done when: running it twice produces byte-identical files, and the total size is under 8 MB.
  - Tests: determinism check (run twice, `diff`).
- [ ] **M1B-05 TypeScript fixture tests**
  - Files: `nnls/fixtures.test.ts` (shared loader `nnls/__fixtures__/load.ts`)
  - Steps: run every fixture through `solver-ts` with `maxSweeps: 2000, tol: 1e-7, timeBudgetMs: 1e9` and through Lawson–Hanson.
  - Done when: the objective and reconstruction are within 1e-4 relative of `objective_ref` and `A·h_ref`.
  - Tests: as listed.
- [ ] **M1B-06 Rust crate skeleton and toolchain pin**
  - Files: `wasm/nnls/{Cargo.toml,rust-toolchain.toml,src/lib.rs,src/time.rs}`, `.gitignore` (`target/`)
  - Steps: create the crate and the ABI stubs.
  - Done when: `cargo build --release --target wasm32-unknown-unknown --manifest-path wasm/nnls/Cargo.toml` succeeds, and `nnls_abi_version` is exported (check with `node -e` and `WebAssembly.Module.exports`).
  - Tests: build.
- [ ] **M1B-07 Scalar algorithm and cargo tests**
  - Files: `wasm/nnls/src/{solver.rs,kernels.rs}`, `wasm/nnls/tests/fixtures.rs`
  - Steps: port 5.1 exactly, including `solveSubset` and `reconstruct`.
  - Done when: `cargo test --manifest-path wasm/nnls/Cargo.toml` passes on all fixtures.
  - Tests: as listed.
- [ ] **M1B-08 SIMD kernels**
  - Files: `wasm/nnls/src/kernels.rs`
  - Steps: add the `#[cfg(target_feature="simd128")]` dot (f32x4) and axpy (f64x2) kernels, with a scalar remainder loop.
  - Done when: the SIMD build compiles, and `wasm-objdump`-style inspection (or a size difference, or a `v128` opcode grep via `node`) shows SIMD instructions.
  - Tests: covered by M1B-11.
- [ ] **M1B-09 Build/check script and artifacts**
  - Files: `scripts/build-nnls-wasm.sh`, `public/wasm/{nnls-simd.wasm,nnls-scalar.wasm,nnls-manifest.json}`
  - Steps: implement 5.7, then run `npm run wasm:build` and commit the output.
  - Done when: `npm run wasm:check` exits 0 on a clean tree, and exits 1 after editing a constant in `solver.rs` without rebuilding.
  - Tests: as described.
- [ ] **M1B-10 WASM loader**
  - Files: `nnls/solver-wasm.ts`
  - Steps: implement 5.8.
  - Done when:
    - `createBestSolver` returns `wasm-simd` in desktop Chrome
    - it falls back to scalar when `simdSupported` is forced false (test hook)
    - it falls back to `ts` when the fetch fails, with `fallbackReason` set
  - Tests: covered by M1B-11 plus a fallback unit test that mocks `fetch`.
- [ ] **M1B-11 Parity tests**
  - Files: `nnls/parity.test.ts`
  - Steps: for every fixture, run `ts`, `wasm-scalar` and `wasm-simd` (Node 24 supports SIMD) with the same params.
  - Done when: the objective and reconstruction are within 1e-4 relative across backends and against the reference. Activations under 1e-3 × max are logged as borderline, not failed. A 500-frame warm-started random sequence gives the same statuses in at least 99 % of frames across backends.
  - Tests: as listed.
- [ ] **M1B-12 Worker integration**
  - Files: `worker/nnls.worker.ts`, `worker/protocol.ts`, `worker/nnls-worker-client.ts`, `SmokePanel.tsx`
  - Steps: implement 5.9: backend selection, `loadSyntheticDictionary`, a solve per frame, telemetry, and backend switching.
  - Done when: the smoke panel shows the backend, solver p95 and the status rates live. Switching the backend works mid-stream without errors.
  - Tests: manual.
- [ ] **M1B-13 Benchmarks, including Android**
  - Files: `scripts/nnls/benchmark-solver.ts`, the worker `benchmark` handler, and the smoke panel button
  - Steps: implement 5.10, then run it on desktop and on the Android phone (Chrome and the installed PWA).
  - Done when: results are recorded in §9. If the targets are missed, write down the options (lower `maxSweeps`, a pruned candidate set, attack-only columns) for M4 to decide; don't silently change defaults.
  - Tests: manual. Record the results.

## 7. Verification

- `npm run lint`, `npx tsc --noEmit`, `npm run test`, `npm run build`.
- `cargo test --manifest-path wasm/nnls/Cargo.toml`, `npm run wasm:build`, `npm run wasm:check`.
- Manual checks: the smoke panel on desktop and on the Android phone with iRig.

## 8. Exit criteria

- All fixture and parity tests pass for `ts`, `wasm-scalar` and `wasm-simd`.
- The artifacts are committed and `wasm:check` is green.
- The worker solves every frame live on Android with `wasm-simd`. The benchmark numbers are recorded.

## 9. Findings log (fill in)

| Device | Browser | Backend | K | p50 | p95 | p99 | maxIter % | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| i7-9700K desktop | Node 24.11.0 | wasm-simd | 264 | 0.361 | 0.438 | 0.501 | 0.1 | CLI, F = 1479, 2000 frames, default solver config. Target ≤ 1.5 ms met. |
| i7-9700K desktop | Node 24.11.0 | wasm-scalar | 264 | 0.635 | 0.709 | 0.754 | 0.1 | Same run. |
| i7-9700K desktop | Node 24.11.0 | ts | 264 | 0.399 | 0.512 | 0.661 | 0.1 | Same run. |
| i7-9700K desktop | Node 24.11.0 | wasm-simd | 300 | 0.408 | 0.491 | 0.558 | 0.3 | Same run. |
| i7-9700K desktop | Node 24.11.0 | wasm-scalar | 300 | 0.723 | 0.810 | 0.858 | 0.3 | Same run. |
| i7-9700K desktop | Node 24.11.0 | ts | 300 | 0.618 | 0.749 | 0.851 | 0.3 | Same run. |
| Android phone | Chrome | | | | | | | Not run. |
| Android phone | installed PWA | | | | | | | Not run. |

`DEFAULT_SOLVER_CONFIG` is unchanged. The desktop wasm-simd target is met, so no sweep or dictionary cut is proposed.

Fixture and parity runs use `maxSweeps: 8000` (the spec's 2000 stops the cosine-0.999 case before the 1e-4 reconstruction tolerance). `rank_deficient` is stored as 60×100 so K > F. `guitar_sized` adds 1e-3 noise so the objective is not ~1e-16. The reported objective is the definition `½‖Ah−b‖² + λ‖h‖₁`. The cancelled form `½‖b‖² − h·q + ½h·Gh` misses 1e-4 when the SIMD dot for `q` is f32 and the residual is ~1e-4.

## 10. Risks and gotchas

- **Detached views.** Memory growth after `nnls_create` detaches every typed array. Allocate everything in `nnls_create`, re-acquire views through the getters, and keep the `memory.buffer` identity guard.
- **f32 vs f64 differences** (SIMD dot products in f32) are why parity is checked on objective and reconstruction, not coefficients.
- **`compileStreaming` needs `Content-Type: application/wasm`.** Next serves `public/*.wasm` with that type, but keep the `arrayBuffer` fallback.
- **Build reproducibility.** Absolute paths can leak into the wasm through panic locations. That's why the script uses `--remap-path-prefix` and `panic="abort"`. If `--check` still differs between directories, compare the build inside the same `target-dir` and document it.
- **Turbopack and the worker bundle.** Don't `import` `.wasm` files. Always `fetch` them from `/wasm/...`.
- **Duplicate and near-duplicate columns** (same pitch on different strings) make `h` non-unique by design. The decoder handles this in M3A.

## 11. Handoff

- `NnlsSolver`, `SolverParams`, `SolveResult`, `SubsetResult` and `SOLVER_STATUS_CODES` (`solver-types.ts`).
- `createTsSolver`, `createWasmSolver`, `createBestSolver`, `simdSupported`, `loadWasmModule`, and `nnlsLawsonHanson` (tests only).
- Fixtures plus `__fixtures__/load.ts`. The Rust crate `wasm/nnls`, `scripts/build-nnls-wasm.sh`, and the artifacts in `public/wasm/`.
- Worker:
  - the per-frame solve and the backend selection
  - `loadSyntheticDictionary` (dev only)
  - `benchmark`/`benchmarkResult`
  - telemetry fields `solverMsP50/P95/P99`, `maxIterRate`, `budgetRate`, `silentRate`, `backend`
- M2A replaces `loadSyntheticDictionary` with `loadDictionary(CompiledDictionary)`, which calls `dictionary().set(columns)`, `loadDictionary()` and `setNoiseNorm(...)`.
