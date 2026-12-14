# Mesician — NNLS stabilisation and detector profiles

**Follow-on implementation plan · Browser-side · v2**

## 1. Context and objective

The existing calibrated NNLS detector is performing better than the previous Basic Pitch/YIN implementation in initial user testing, but strumming exposes three recurring issues:

- Fret predictions flicker between positions during a sustained note/chord.
- Multiple frets are detected simultaneously on the same string.
- Correct MIDI pitches are sometimes attributed to the wrong string/fret.

Improve the existing detector rather than replace it. Implement guitar-aware constrained decoding, per-string temporal tracking, position-level regularisation and explicit evaluation of competing positions. Add persistent, selectable **NNLS detector profiles** with editable parameters (sliders and numeric text fields) to support reproducible experiments and different playing/input conditions.

This document extends `mesician-nnls-implementation-plan.md`, particularly its solver, decoder, temporal tracking, persistence and playground sections. The reported symptoms are observations, not yet diagnosed root causes. Audit the repository and capture a baseline before changing behaviour.

### Requirements and scope

- Keep inference entirely in the browser, off the audio thread, with TypeScript and WASM backends.
- Reuse the existing full-fretboard calibration dictionary and optional per-session refresh. No mandatory recalibration for this iteration.
- Support clean acoustic/electric guitar, iRig and microphone input, configurable tuning and fret counts (initial Strat: 21 frets, 132 positions).
- Allow one independently sounding stable fretted position per string, including open strings, or no selected position. Preserve unisons across different strings.
- Correct pitch on the wrong string remains incorrect when confidently identified; ambiguous positions are unverified.
- Keep Basic Pitch/YIN baselines and current NNLS behaviour available for comparisons. Do not use expected lesson notes to bias detector output.
- Do not add expressive-technique detection, cloud inference or new calibration templates as part of the core changes.

## 2. Architecture

```mermaid
flowchart TD
    A[Existing audio capture and STFT] --> B[Full-dictionary sparse NNLS]
    B --> C[Position aggregation and candidate generation]
    C --> D[Constrained decoder and restricted refit]
    D --> E[Alternative configuration evaluation]
    E --> F[Per-string temporal tracker]
    F --> G[Detector events / gameplay adapter]
    B --> H[Debug trace]
    C --> H
    D --> H
    E --> H
    F --> H
    I[(Guitar calibration profile)] --> B
    J[(NNLS detector profile)] --> B
    J --> D
    J --> E
    J --> F
    H --> K[Live and recorded sample playground]
```

Keep distinct outputs for raw template coefficients, aggregated raw position activations, constrained frame selections, alternative hypotheses and tracked/verified note events. Never overwrite the raw heatmap with smoothed results. Each new feature must be independently togglable, except that the strict final output must always satisfy the one-position-per-string invariant (legacy mode is for comparison, not strict scoring).

## 3. Detector profiles and configurable parameters

### 3.1 Separate guitar and detector profiles

A **guitar profile** describes the instrument, tuning, fretboard, input setup and calibrated spectral dictionary. An **NNLS detector profile** describes how that dictionary and incoming audio are analysed. Multiple detector profiles can use the same compatible guitar profile without duplicating calibration recordings or templates.

Use IndexedDB and the existing persistence abstraction. Provide built-in read-only presets, a selected detector profile, create/duplicate/rename/delete, reset to preset, import/export and persistence across reloads. Editing a built-in preset should create a named editable copy. Seed a legacy baseline from the actual existing config (not assumed values), and an experimental stabilised preset. Keep existing users on their migrated baseline until validation justifies a new default.

Suggested additive schema (adapt names to repository conventions):

```ts
interface NnlsDetectorProfile {
  id: string;
  name: string;
  schemaVersion: number;
  revision: number;
  settings: NnlsDetectorSettings;
  createdAt: string;
  updatedAt: string;
  basedOnPreset?: string;
}
```

Store selected detector profile ID separately from selected guitar profile ID; optionally remember a preferred detector per guitar. Every analysis session and trace must record both IDs, calibration dictionary version/fingerprint, detector revision and a complete effective settings snapshot (including session refresh overrides and solver backend). Import validates schema, units, finite values, ranges and cross-field constraints; migrations preserve existing settings. Export detector settings independently of guitar data. Do not silently overwrite an existing profile on import.

### 3.2 Parameter editor

Add a `Detector profile` selector and editable settings panel to the NNLS playground. Each numeric setting below has a slider **and** a synchronised numeric input where a bounded range is meaningful; use a numeric field alone for wide/dynamic domains. Booleans use switches, modes use selects. Display units, explanation, default, effective value and whether a change requires state reset or dictionary rebuild. Validate text on commit (allow intermediate editing states); clamp sliders, reject NaN/Infinity, and report invalid values without applying them.

Defaults below are initial experimental seeds, **not measured optimum values**. Preserve the actual legacy values in its preset. Keep a single shared typed parameter registry/schema for UI, defaults, validation, migrations and worker settings. Do not duplicate hard-coded constants in TS, WASM or UI.

| Group / parameter | Initial stabilised value | Suggested range / increment |
|---|---:|---|
| Solver backend | WASM | TS / WASM |
| Sparsity mode | Relative | Off / relative / absolute |
| Relative sparsity alpha | 0.02 | 0–0.10 / 0.001 |
| Absolute lambda | 0 (inactive in relative mode) | Nonnegative; numeric field, scaled units documented |
| Full-solver max sweeps | 30 | 1–100 / 1 |
| Relative KKT tolerance | 0.001 | 1e-6–1e-1 / logarithmic slider |
| Warm start | On | Toggle |
| Constrained decoder | On | Toggle |
| Candidate frets per string (excludes null/forced inclusions) | 3 | 1–6 / 1 |
| Search passes | 2 | 1–5 / 1 |
| Maximum restricted refits/frame | 24 | 1–100 / 1 |
| Restricted solver max sweeps | 15 | 1–100 / 1 |
| Decoder soft budget | 8 ms | 1–20 ms / 1 |
| Joint cross-string substitutions | On | Toggle |
| Temporal regularisation | On | Toggle |
| Position continuity mu | 0.05 | 0–1 / 0.005 (normalised dictionary units) |
| Onset continuity multiplier | 0.25 | 0–1 / 0.05 |
| Temporal tracker / hysteresis | On | Toggle |
| New-note confirmation | 2 frames | 1–8 / 1 |
| Fret-switch confirmation | 3 frames | 1–10 / 1 |
| Fret-switch activation advantage | 20% | 0–100% / 5% |
| Release confirmation | 4 frames | 1–12 / 1 |
| Onset-assisted switch confirmation | 2 frames | 1–5 / 1 |
| Onset association window | 70 ms | 10–200 ms / 5 ms |
| Strum aggregation window | 120 ms | 40–300 ms / 10 ms |
| Alternative evaluation | On | Toggle |
| Minimum alternative cost margin | 0.01 | 0–0.20 / 0.001 (normalised cost) |
| Minimum removal fit gain | 0.005 | 0–0.10 / 0.001 (normalised residual-squared) |
| Spectral weighting | Off | Toggle; experimental |
| Whitening exponent gamma | 0.25 | 0–0.75 / 0.05 |
| Maximum relative bin weight | 4 | 1–10 / 0.25 |

Also expose all existing FFT/window size, hop, frequency range, noise/silence gate, activation enter/exit thresholds, onset detector sensitivity, residual/quality limits, confidence thresholds and UI debug settings. Audit their actual units/scaling first; retain existing defaults and meaningful ranges. Show frame-based timing converted to milliseconds using the active hop (512/22050 ≈ 23.22 ms; three consecutive observations span two hop intervals, excluding acquisition/processing latency). Enforce release threshold <= enter threshold, positive budgets and tolerances, valid sample rate/window/hop and band limits.

### 3.3 Live tuning and reproducibility

- Apply validated solver/decoder/tracker parameter edits at a frame boundary via versioned worker messages, with an acknowledgement displaying the effective revision. Sliders update preview immediately; debounce worker commits (e.g. 150 ms) and commit on release. Do not send an update on every pointer movement.
- Separate draft settings from persisted settings; provide Apply (or auto-apply toggle), Save, Save as, Revert, and an unsaved-changes indicator. Live changes do not silently overwrite the profile. Profile switch loads a complete snapshot atomically; discard stale worker replies by session/config generation.
- Pure visual changes never reset inference. Solver/objective/backend changes invalidate warm-start state; tracker-policy changes reset/reacquire relevant state without emitting spurious note events. On profile switch or substantial analysis change, explicitly signal a detector discontinuity to the event consumer; do not count it as a musical note release.
- Changes to window, sample rate, feature representation, frequency bins or bin weighting require compatible dictionary/Gram rebuild (including normalisation). Build off-thread from retained templates/raw recordings where possible; otherwise mark incompatible and block that configuration until recalibration. Never silently apply a mismatched dictionary. Hop-only change need not rebuild the dictionary if feature extraction is otherwise unchanged, but resets timing/tracking.
- Offline reanalysis must restart from the beginning for each settings snapshot, or restore a valid deterministic checkpoint. Scrubbing displays cached frames and must not alter warm-start history. Support A/B comparison of two selected detector profiles on the same clip, with the same guitar dictionary and ground truth.

## 4. Position aggregation and constrained decoding

### 4.1 Preserve the full-dictionary solve

Reuse the existing sparse solver with weighted/normalised dictionary `A`, observation `b`, coefficients `h` and column-to-position mapping. Let `P` be a sparse aggregation operator with one row per string/fret position. `z = P h` is the sum of consistently scaled attack/sustain template coefficients for each position. Keep this mapping dynamic for the guitar's fret count/tuning.

Do not apply an argmax to each row and call the resulting activations the constrained solution. Removing conflicting templates changes the residual and the optimal amplitudes of the remaining templates. Instead, select a support and solve again.

For stable notes, constrain the selected support to at most one position per string. All template variants of that position remain available. Null is a valid silent/unselected state for every string. Distinguish a confidently silent string from one with unresolved position evidence.

### 4.2 Candidate generation

For each string include the top K eligible raw positions, its previous tracked position (if calibrated/valid), and null. Deduplicate. Include plausible same-pitch alternatives on other strings using precomputed MIDI-to-position maps, with a bounded extra-candidate budget. Optionally use residual correlation to recover a candidate hidden by the initial solution; instrument shortlist recall so pruning does not silently remove correct positions. Never exclude unexpected notes based on lesson context.

Retain activation, template fit, previous state, pitch and reasons for inclusion/rejection. Do not force a note on a quiet string just because it is in the shortlist.

### 4.3 Restricted refit and bounded configuration search

A configuration is a vector of six fret-or-null selections. For each candidate support, solve the same nonnegative objective using only its active template columns; pad the solution back to the full dictionary with zeros. Cache reusable Gram entries/index maps and work buffers; do not copy the full dictionary per candidate. If temporal regularisation is enabled, evaluate its cost over the entire position vector, including removed positions.

Suggested initial algorithm:

```text
raw = fullDictionarySolve(b, previousRawCoefficients, config)
candidates = shortlist(P * raw, previousTrackedPositions, pitchAliases)
current = bestOfFeasibleSeeds(rawArgmax, previousSelection, allNull)
current = restrictedSolve(current)
for each bounded search pass:
    for each string in deterministic order:
        evaluate replacing its position with each candidate (including null)
        accept best strict cost improvement; refit all retained positions
    evaluate bounded joint cross-string swaps for same-pitch alternatives
    stop if no meaningful improvement or refit/iteration budget exhausted
return best evaluated feasible configuration, alternatives, telemetry
```

A single-string search may get stuck when a pitch must move to another string occupied by a competing fret. Test paired moves (remove or replace old source and add new source in the same hypothesis); also test retaining both strings for legitimate unisons. Deterministically order ties and track how many alternatives were evaluated. All-null must be valid; a note with zero/insufficient refitted activation is not confirmed. Compare the full objective with identical weighting, lambda, continuity and scaling for all configurations. Avoid using raw activation alone as a selection score. Report search as approximate, not globally optimal.

A refit count and iteration limit provide reproducible work bounds; a wall-clock budget is an additional live safeguard, not the sole stopping rule. On exhaustion, return best feasible result with `searchIncomplete` and avoid strong confidence for unexplored competing hypotheses. Offline benchmarking should support fixed deterministic budgets without time-based early termination.

## 5. Temporal regularisation (TS and WASM)

The original objective uses `0.5 ||b - A h||² + lambda ||h||₁`. Extend it consistently (do not introduce a factor-of-two discrepancy):

```text
J(h) = 0.5 ||b - A h||² + lambda * sum(h)
       + 0.5 * sum_p mu_p * ((P h)_p - zPrev_p)^2
h >= 0
```

Use the preceding contiguous valid **constrained** position vector as `zPrev` for both the unrestricted solve and restricted refits; when constrained mode is off, use the preceding raw position vector. Do not use tracker hold/ghost activations as measured energy. Set mu to zero on first frame or when history is invalid. `mu_p` is fixed during each frame, reduced for reliable onset evidence at that position; if only broadband onset is available, use a conservative global relaxation rather than treating all strings as re-attacked. Reset on silence, discontinuities, incompatible changes or seek. Warm-start the numerical solve separately; this alone is not regularisation.

For coordinate `i` belonging to position `p`, with `G=AᵀA`, `q=Aᵀb`, and `z=P h`, the coordinate-descent update is:

```text
grad_i = (G h)_i - q_i + lambda + mu_p * (z_p - zPrev_p)
curvature_i = G_ii + mu_p
hNew_i = max(0, h_i - grad_i / curvature_i)
delta = hNew_i - h_i
G h += delta * G[:, i]
z_p += delta
```

This assumes the aggregation row uses unit weights; if existing coefficient scaling requires non-unit weights, use the corresponding derivative and squared weight in curvature. Maintain `z` incrementally; no dense `P` allocation needed. Guard zero curvature/nonfinite values. Update KKT/objective diagnostics and TS/WASM parity tests to include the temporal term. `mu=0` must reproduce the previous objective. Evaluate whether continuity helps position accuracy, not just smoother plots; excessive mu can sustain false assignments or delay chord changes.

## 6. Per-string temporal tracker and strum handling

### 6.1 State and transitions

```ts
type StringTracker = {
  string: number;
  activeFret: number | null;
  candidateFret: number | null;
  activeActivation: number;
  candidateActivation: number;
  candidateFrames: number;
  releaseFrames: number;
  lastOnsetMs?: number;
  lastEvidenceMs?: number;
  activeEventId?: string;
};
```

- **Enter:** sufficient evidence above the entry threshold for 2 contiguous frames; do not confirm a near-tied position without discriminating evidence.
- **Hold:** retain the active position through short fluctuations using the lower release threshold. Mark held but unsupported positions provisional; do not invent fresh measured activations.
- **Switch:** candidate must be independently eligible and beat the incumbent by the configured relative activation margin for 3 contiguous frames, with alternative-fit evidence where available. Use independently refitted incumbent/candidate hypotheses (not a zero for an incumbent simply excluded from the selected support). For a reliable local onset, allow the shorter confirmation setting. Do not permanently lock the first detection.
- **Release:** after 4 contiguous low-evidence frames, close the note using audio time and the last defensible evidence/offset. A global silence gate may close all notes according to the existing lifecycle. A dropped frame is not an observation; reset confirmation counters and handle long gaps explicitly.
- **Re-attack:** preserve same-position repeated-note semantics using onset evidence; distinguish sustain from a new attack. Close/open events once, retain existing event IDs for confidence/position updates where applicable.

Coordinate cross-string moves atomically: if the decoder reassigns one pitch from string A to B, do not create a phantom unison by combining stale held state from A with a new B. Require evidence for both before confirming both. An ambiguous pitch-only result is not proof of any specific fret.

### 6.2 Strums and event times

Use the existing short-window onset detector where available and group nearby per-string onsets into a strum window (initial 120 ms from first onset). Grouping is for diagnostics/chord evaluation, not a forced chord prior. Keep individual note onset timestamps and current sustained states. Do not clear all strings on each transient, force every note to begin together or wait for the entire strum window to emit an otherwise verified note. Reconcile chord evaluation after the collection window; distinguish newly attacked positions from notes already ringing. Measure latency from actual sample-derived onsets; include any extra collection time in chord decision latency.

## 7. Same-pitch ambiguity and confidence

### 7.1 Dictionary similarity diagnostics

Precompute cosine similarities from the actual weighted/normalised dictionary columns (or reuse Gram entries). Summarise maximum variant similarity per position pair, show same-MIDI pairs and highly similar harmonic-related pairs. Report exact variant pair; similarity is a diagnostic, not a probability or a hard ban on co-occurrence. Add held-out pluck confusion matrices, since template similarity alone does not measure classification accuracy. Recompute on dictionary/weighting changes.

### 7.2 Alternative configurations and removal evidence

For every position proposed for verification, compare the selected solution with the best evaluated configuration that excludes it, including null, different fret and same-pitch other-string substitutions. Allow joint changes and refit amplitudes. When verifying two same-pitch positions, test removal of either and compare against single-source alternatives. Keep residual-only evidence distinct from the continuity/sparsity-influenced objective so a previous assignment does not masquerade as acoustic proof.

```text
energy = ||b||² + eps
fitLoss(config) = ||b - A h_config||² / energy
cost(config) = 2 * J(h_config) / energy
costMargin = cost(bestAlternative) - cost(selected)
removalFitGain = fitLoss(refitWithoutPosition) - fitLoss(selected)
```

Use a common per-frame energy denominator and common objective settings; gate near-silence separately. Negative margins mean the alternative wins or search is incomplete; do not clamp away diagnostic evidence. A comparison is only valid if both fits are sufficiently converged and the relevant alternatives have been evaluated. Treat missing comparison as unknown, not infinite confidence. For cross-string reassignment compare both acoustic fit and temporal score. If continuity selects a candidate but spectral fit cannot distinguish it, report unverified.

Keep the existing heuristic match score and extend it with fit gain, alternative margin, quality flags and stability. Clearly label scores as heuristic, never calibrated probabilities unless independently validated. Separate pitch confidence from position confidence. A verified position requires adequate signal, solver quality, activation, evidence against alternatives and temporal confirmation; otherwise return ambiguous/provisional with candidate positions. Preserve strict scoring semantics and never automatically accept an ambiguous position as correct.

### 7.3 Optional spectral weighting experiment

After the core decoder/tracker improvements are benchmarked, test bounded inverse-average magnitude weighting using `d_k = (meanTemplateMagnitude_k + eps)^(-gamma)` with documented normalisation, capped relative weights and noise-aware handling. Apply weights identically to observations and unweighted dictionary templates, then rebuild normalised columns, Gram and similarity cache. Do not double-weight preweighted templates. If underlying unweighted features are unavailable, defer or require rebuild/recalibration. Treat this as an independently toggleable experiment; retain only if held-out string discrimination improves without unacceptable false positives.

## 8. Playground and observability

Extend the existing debug route rather than building another recorder. Retain live audio, WAV import, record/replay, timeline scrub/step, observed/reconstructed/residual spectra, exports and ground-truth annotations.

```text
[Guitar profile ▼] [NNLS detector profile ▼] [Duplicate] [Save] [Revert]
[Live / WAV] [Record] [Play / Pause] [Timeline and frame cursor]
[Raw NNLS | Constrained refit | Tracked/verified] [Side-by-side A/B]
[6 × (configured frets+1) heatmap]     [Position evidence / alternatives]
[Raw vs constrained reconstruction / residual] [Activation timeline]
[Solver | Constraints | Temporal | Confidence | Analysis] settings panel
[Similarity matrix] [Metrics] [Export trace / settings]
```

- Heatmaps: raw aggregated activations (may show multiple frets per string), refitted activations, tracked positions with verified/held/ambiguous outlines; use consistent scales for comparable activation values and a separate match-score mode. Cell detail shows string/fret, MIDI, template coefficients, incumbent/alternative costs, fit margins and state transition reason. Distinguish unavailable measurements from zero.
- Timeline: per-string selected/verified fret, raw activations, candidate changes, note on/off, switches, strum IDs, discontinuities and parameter changes. Clicking a change seeks to the associated audio frame. Mark raw flicker separately from output flicker.
- Metrics: conflicts before/after constraints, active positions, alternative comparisons, residuals (raw/constrained), objective components, solver iterations/KKT, search/refit counts, budget hits, frame gaps, processing time per stage, switch count and verification coverage. Show the configuration snapshot alongside every trace.
- A/B mode: re-run the same recording with two profile snapshots, synchronise audio cursor, compare events/metrics and optionally show heatmaps side-by-side. Avoid running two full solvers concurrently during live analysis unless profiling confirms capacity.
- Export: include profile metadata/snapshot, stage-specific activation arrays, hypotheses, margins, reasons, timings and events in existing JSON/CSV conventions. Optional WAV remains explicit. Throttle live UI updates, bound trace buffers and retain full-rate diagnostic frames only during requested recordings/analysis.

## 9. Validation and acceptance criteria

### 9.1 Baseline and experiments

Before implementation, record/retain failing real strums and matching ground truth (string/fret and approximate onset/offset). Use held-out takes rather than calibration plucks. Run legacy NNLS, then ablate constraints, tracker, temporal penalty, alternative evaluation and optional weighting on the same corpus. Save each detector profile and benchmark result. Tune on development/validation takes, reserve a final held-out set.

Include open E/C/G/D/A chords, barre chords, power chords, fast/slow up/down strums, weak/missing strings, unintended ringing, transitions, same-fret re-attacks, silence, identical pitches at different positions and actual unisons. Test clean DI and acoustic microphone. Synthetic mixtures of held-out PCM plucks with adjustable onset offsets/amplitudes are useful deterministic fixtures; they do not replace real strums. Include deliberate wrong-string performances and intentionally ambiguous recordings.

### 9.2 Tests

- Numerical: verify extended coordinate updates against an independent convex reference on small matrices; KKT/objective correctness, rank deficiency, correlated columns, mu=0 regression and TS/WASM parity. Compare objectives/reconstructions rather than requiring identical coefficients for nonunique fits.
- Decoder: conflicting raw positions, all-null solution, single-string and joint substitutions, same-pitch unisons, candidate recall, deterministic ties, zero coefficients, incomplete search and budget exhaustion. Validate support invariants for arbitrary fret counts and tuning.
- Tracker: flicker, genuine rapid changes, weak sustain, re-attack, ambiguous incumbent, cross-string migration, contiguous-frame counting, gaps, profile switch and silence. No duplicate or impossible confirmed states.
- Profiles/UI: migration, round trip, multiple presets, sliders/text synchronisation, validation, save/revert, reload, worker revisions, dictionary incompatibility, deterministic offline reanalysis and unchanged Basic Pitch behaviour.

### 9.3 Metrics and rollout gates

| Metric | Initial acceptance target / reporting requirement |
|---|---|
| Multiple confirmed frets per string | Zero frames/events violating invariant in stable-note mode |
| False fret switches during labelled sustained chords | At least 80% fewer vs legacy on held-out sustained takes; report per active-string-second |
| String/fret accuracy | Position F1 improves vs legacy; report same-pitch confusion subset and abstentions |
| Pitch accuracy | No material regression (initial tolerance: <= 1 percentage-point absolute F1 drop) |
| Exact chord voicing | Improve vs legacy; count extras, missing notes and unverified separately |
| Verified precision/coverage | Report both; retain original plan goals of >=98% precision and >=90% coverage before strict rollout |
| Wrong-string false acceptance | Original target <=2% of deliberately wrong-string trials |
| Real fret transitions / re-attacks | Report recall and added transition latency; do not trade all responsiveness for stability |
| Worker processing | Existing p95 <= one hop (~23 ms at baseline); report p50/p95/p99 per stage and budget-hit rates |
| Confirmed note latency | Existing p95 <=300 ms on reference device; measure real capture-to-event latency and chord delay separately |
| Audio reliability | No glitches in five-minute live run; bounded queue/memory and explicit discontinuities |

These are proposed engineering gates, not achieved results. For the 80% reduction report baseline counts and avoid meaningless ratios when baseline has zero switches. Measure stability jointly with recall/coverage so silence or abstention cannot trivially satisfy stability. Use the original plan's independently labelled event matching rules and report per-input/per-instrument results. Run a desktop and lower-powered target browser. If search exceeds budget, reduce search work or return provisional results rather than blocking capture or inventing confidence.

## 10. Implementation order

| Milestone | Work | Completion gate |
|---|---|---|
| M0 — Audit and baseline | Inspect current solver/decoder/tracker, profile storage and traces; reproduce failures | Saved legacy profile, labelled failing recordings, measured baseline |
| M1 — Detector profiles | Shared settings registry, IndexedDB, UI controls, worker revisions, snapshots | Edit/save/switch/replay settings; legacy reproducible |
| M2 — Constrained decoder | Position aggregation, candidate selection, restricted refit, joint swaps and trace | Zero conflicting final selections; bounded work; unisons preserved |
| M3 — Tracker | Per-string hysteresis, onset/release, cross-string reconciliation and strum grouping | Reduced false switches without suppressing true changes |
| M4 — Temporal solver | TS/WASM regularisation, warm start/reset, objective/KKT parity | Numerical tests and ablation results |
| M5 — Alternatives and diagnostics | Margin/refit evidence, ambiguity, similarity matrix, A/B playground | Wrong-string evaluations and uncertainty visible/reproducible |
| M6 — Benchmark and tune | Full regression corpus, performance profiling, optional weighting | Publish metric comparisons and recommended preset; strict rollout only if validated |

M2 must expose basic competing-hypothesis information for M3; M5 completes confidence gating and diagnostics. Keep each stage independently configurable; do not ship unverified heuristic improvements as guaranteed correctness.

## 11. Decisions and limitations

- This is an incremental plan based on the existing Mesician specification and reported symptoms, not a review of the current repository or its runtime traces. Inspect actual APIs and configuration before implementing.
- Bounded greedy support search with joint swaps is proposed instead of exhaustive optimisation. It is not guaranteed to find the global optimum; report incomplete/ambiguous outcomes.
- Defaults, search budgets, fit margins, temporal parameters and the 80% flicker-reduction gate are proposed starting points. Validate on real recordings and device benchmarks.
- A mixed mono signal cannot always uniquely identify a string, particularly in unisons or highly correlated spectral templates. No detector profile can eliminate that fundamental limitation; abstention remains necessary.
- Existing calibrated dictionaries and browser architecture should be retained. Spectral weighting is optional and may require rebuild/recalibration; new calibration variants and multi-resolution decomposition are deferred unless benchmarks justify them.
