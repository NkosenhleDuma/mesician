# Mesician — Polyphonic calibration and automatic NNLS parameter optimisation

**Implementation specification · v1 · Browser-only · Follow-on to NNLS stabilisation**

## 1. Context and objective

Mesician already uses a guitar-specific spectral dictionary learned from isolated string/fret recordings and a browser-side NNLS detector. Initial user testing indicates that it performs better than Basic Pitch/YIN, but strumming can produce flickering frets, multiple candidates on one string and incorrect string attribution for the correct pitch.

Extend `/detector/nnls/calibrate` to collect labelled polyphonic recordings and automatically tune an NNLS detector profile against them. The existing single-note dictionary remains fixed. The result is a new, editable detector profile with evidence of improvement on independent recordings, not a new transcription model.

Read the existing `mesician-nnls-implementation-plan.md` and `mesician-nnls-stabilisation-plan.md` before implementation. Inspect the repository and reconcile their proposed interfaces with the actual implementation. Reuse existing components, storage, WASM bindings and configuration registry instead of building parallel detection pipelines.

### Requirements

- Support new guitar profiles and existing guitar/detector profiles from the same calibration route.
- Keep full-fretboard single-note calibration and optional session refresh. Chord calibration is an optional, separately repeatable extension; it must not require re-recording an otherwise compatible dictionary.
- Support clean acoustic/electric guitar, audio interface (primarily iRig) and microphone input; configurable tuning and fret count (initial Strat: 21 frets).
- Record the entire selected chord exercise sequence twice, in separate passes. Include upper-fret voicings, sparse and full chords, unisons and muted strings.
- Optimise parameters using recorded PCM, not live user replay for each trial. Run entirely locally using the existing TS/WASM detector in workers.
- Never silently modify an existing guitar dictionary or detector profile. Updating an existing detector creates a new derived profile after explicit save. All compatible profiles reference the same dictionary.
- Keep parameters editable via existing sliders and numeric inputs. Persist data in IndexedDB and support reproducible benchmarking and profile comparison.
- Score actual string/fret positions, not chord names or pitch classes alone. Correct pitch on the wrong string is incorrect; ambiguous positions remain unverified.

### Non-goals

No dictionary adaptation, new learned chord templates, chord classifier, FretNet integration, cloud processing, expressive technique recognition, or changes to gameplay scoring in this iteration. Do not tune detector outputs by giving the detector the expected chord. Labels are visible to the evaluator only.

## 2. Calibration route and user flow

Extend the existing route rather than introduce a competing calibration wizard. Reuse the current guitar selection, input device, recording quality and progress components.

| Step | New guitar | Existing guitar |
|---|---|---|
| 1. Select mode | Create guitar profile; select initial NNLS settings | Select existing guitar and source detector profile |
| 2. Input check | Silence, input gain, tuning/open strings | Optional refresh; skipping uses existing compatible setup |
| 3. Base dictionary | Existing full-fretboard calibration | Reuse compatible immutable dictionary; no full recapture |
| 4. Polyphonic calibration | Optional | Add, repeat or extend calibration independently |
| 5. Optimisation | Initial detector settings as baseline | Snapshot selected detector revision as baseline |
| 6. Review | Compare candidate and baseline | Compare candidate and baseline |
| 7. Save | Save guitar via existing flow; save a new optimised detector if requested | Save as new derived detector; leave originals unchanged |

Existing single-note calibration remains usable without chord calibration. If a new guitar has no complete compatible dictionary, allow saving its draft but block strict chord optimisation until compatible coverage exists. If a source profile is edited elsewhere mid-run, the run continues against its immutable starting snapshot; show the version discrepancy on save.

### Wizard states

`setup → exercise_selection → recording_pass_1 → recording_pass_2 → validation_exercises → review_recordings → baseline → optimising → validating → results → saved`.

Allow back, pause, cancel, resume and retake. Persist accepted recordings after each take. A retake invalidates cached evaluation results for that dataset revision. Do not lose existing calibration on cancellation. Show separate progress for recording, trials and final validation. On quota or worker failure, preserve recordings and last completed trial where possible.

## 3. Exercise corpus and ground truth

### 3.1 Exercise representation

Represent exercises as explicit positions, not a chord name. Use strings 6→1 consistently in display arrays; `null` means intentionally silent. Internally use the existing canonical string numbering and derive MIDI from `openMidi + fret`. Validate against per-string max fret and tuning. Chord names are optional display metadata and should not be carried unchanged into alternate tunings if no longer accurate.

Each exercise specifies a shape, strum direction or pluck instruction, nominal intensity (soft/normal), allowed technique (stable fretted notes), and intended hold. Include instructions to mute unplayed strings, avoid bends/vibrato, and allow previous notes to decay. For a unison on nonadjacent strings use simultaneous finger plucks or mute intervening strings; do not require an impossible shape.

### 3.2 Suggested initial exercise catalogue

The following standard-tuning examples are starter exercises, not a fixed universal set. Six values are ordered low E to high e. Adapt to configured fret range, tuning and accessibility.

| Shape (6→1) | Category | Diagnostic purpose |
|---|---|---|
| `0 2 2 1 0 0` | E major | Six strings, octave/harmonic overlap |
| `x 0 2 2 1 0` | A minor | Five strings, silent bass |
| `3 2 0 0 0 3` | G major | Mixed open/fretted notes |
| `1 3 3 2 1 1` | F major | Full barre |
| `0 2 2 x x x` | E5 | Low-register harmonic overlap |
| `x x x x 5 0` | E4 unison | Same pitch, different strings |
| `x 7 9 9 x x` | E5 upper voicing | Mid-register power chord |
| `8 10 10 9 8 8` | C major barre | Mid/upper fretboard |
| `x x 12 12 12 x` | G major triad | Three high-position strings |
| `x x x 14 13 12` | A minor triad | Upper-register, compact shape |
| `x x x x 17 12` | E5 unison | Upper-register same-pitch ambiguity |
| `x x 7 7 6 x` | Dissonant triad | Nonstandard combinations and silent strings |

Example held-out shapes: `x 3 2 0 1 0` (C major), `5 7 7 6 5 5` (A major barre), `x x 15 14 13 x` (upper-register triad), `x x x 9 5 x` (E4 unison; alternate plucking if needed). Also include held-out single notes and rapid repeated/alternating notes for regression. The exact catalogue must be editable and validated in the UI; use a fretboard diagram, not concatenated digits for frets >=10.

**Default size:** around 10–12 optimisation shapes, plus 3–4 held-out shapes and a small single-note/transition regression set. Users may choose a shorter or extended session. Use coverage indicators for fret regions (0–4, 5–9, 10–14, 15+ where available), all strings, polyphony counts, open/fretted balance, unisons and mute patterns. Do not imply this small corpus covers every possible voicing. Offer high-fret alternatives and skip/replace difficult shapes.

Optional targeted exercise generation: use the existing dictionary similarity matrix to select confusing same-pitch or harmonically overlapping positions. Generate physically playable shapes or two-note tests. Do not optimise on held-out labels via adaptive exercise selection; freeze splits before optimisation.

### 3.3 Two complete recording passes

- Pass 1: play the complete optimisation catalogue in sequence.
- Pass 2: loop through the same catalogue again as independent takes. Vary natural strum dynamics; use alternate direction/intensity instructions where practical and retain metadata. Do not duplicate the PCM from pass 1.
- Additional held-out shapes: reserve entirely unseen voicings for final generalisation testing. Record separate single-note and transition samples (or reuse independently labelled held-out samples from the existing playground).
- Initial capture suggestion: one 1.5–2.5 s clip per exercise per pass, including 200–400 ms quiet lead-in, a clear attack, ~0.8–1.2 s sustain and decay/mute. Timing is configurable; capture enough actual silence around clips and preserve sample timestamps. Optionally add additional takes for dynamics.

Pass 1 is the development/search set. Pass 2 is an independent repeatability test, and the extra held-out voicings are the generalisation test. Freeze the finalist using pass 1 only before opening these results. Neither validation set is used to choose the winner, tune thresholds, or early-stop. If validation fails and the user wishes to tune again using those recordings, designate them as development data and collect fresh independent validation recordings. Repeated optimisation on the same holdout is not independent validation.

For a 12-shape catalogue this is 24 chord takes plus the reserved/regression takes. Display estimated work as a count, not a fixed duration guarantee.

### 3.4 Recording and label quality

Capture raw PCM through the existing AudioWorklet path. Record device/channel, sample rate, input settings, pickup/mic setup, tuning, gain, refresh metadata and actual sample bounds. Preserve raw audio (or lossless PCM) for repeatable evaluation; do not normalise each recording independently if doing so changes runtime thresholds. Reject hard failures: empty/truncated data, clipping above configured limit, insufficient SNR, inadequate hold, multiple unintended attacks, capture discontinuity or obvious wrong input. Show softer warnings for suspected missing/unexpected pitches and muted-string noise.

Do not reject an otherwise valid take merely because current NNLS disagrees with the expected label; that would remove precisely the failures we need to optimise. Use independent onset/energy and optional pitch sanity checks, playback, a fretboard confirmation and user retakes. An instructed shape is an intended label, not independently verified physical ground truth. Allow `confirmed`, `suspect`, `rejected` quality states; exclude suspect/rejected samples from automatic evaluation by default and disclose exclusions. Never automatically relabel a clip from the detector's predictions.

Use sample-level timestamps where available. A complete held chord can be scored within a stable interval after the strum, with bounds estimated from independent onset/energy detection and confirmed/adjustable in review. Do not label all strings active at the first attack; per-string onset labels require separate reliable annotation (e.g. known synthetic timing or manual annotation). Evaluate unknown per-string onset timing only as an aggregate chord acquisition measure, not a fabricated per-string timing metric.

## 4. Architecture

```mermaid
flowchart TD
  A[Existing calibration route] --> B[Exercise catalogue and two-pass capture]
  B --> C[(IndexedDB recordings and labels)]
  D[(Immutable guitar dictionary)] --> E[Replay / optimisation coordinator]
  F[(Source detector snapshot)] --> E
  C --> E
  E --> G[WASM detector worker: baseline and candidate trials]
  G --> H[Evaluator: labels separate from detector]
  H --> E
  E --> I[Freeze best feasible candidate]
  I --> J[Independent validation replay]
  J --> K[Results and save as derived profile]
  K --> L[(IndexedDB detector profiles)]
```

Use one shared analysis entry point for live and offline paths (same resampling, STFT, preprocessing, sparse NNLS, decoder, temporal tracker and event semantics). Offline replay advances a virtual sample clock; never use wall-clock intervals for simulated tracking. Replay frames in chronological order, reset solver/tracker/onset state per independent clip and process pre-roll and tail with the same rules. Do not drop frames during offline scoring. Report processing cost separately from simulated detection delay. Stream/transfer typed buffers to workers; never perform numerical optimisation on the UI or audio thread. Reuse feature extraction, dictionary Gram matrices and compatible transformed data only where configuration fingerprints prove equivalence. Keep memory bounded with per-clip processing and cache eviction.

## 5. Automatic parameter search

### 5.1 Parameter registry and compatibility

Use the existing typed detector configuration registry (actual repo names/units prevail). Introduce `optimisable`, search range, search scale, compatibility/reset requirements, dependencies and optional cost classification metadata. Keep one validation path for manually entered values and generated candidates.

| Parameter group | Initial search candidates (illustrative) |
|---|---|
| Relative sparsity alpha | 0, 0.005, 0.01, 0.02, 0.04 |
| Position continuity mu | 0, 0.015, 0.05, 0.10, 0.20 |
| Whitening exponent gamma | 0, 0.25, 0.50; when weighting enabled |
| Max relative bin weight | 2, 4, 6; only when weighting enabled |
| Activation enter/exit | Actual registry bounds; local multipliers 0.75, 1, 1.25 around baseline; exit <= enter |
| Alternative cost margin / removal gain | Actual scaled units; 0.5, 1, 2 × baseline or valid nonzero seeds |
| Fret-switch advantage | 10%, 20%, 30%, 40% |
| New-note / switch confirmation | 1–3 / 1–4 frames |
| Release confirmation | 2–6 frames |
| Onset continuity multiplier | 0, 0.25, 0.5, 1 |
| Strum aggregation window | 60, 90, 120, 180 ms |
| Onset sensitivity | Existing registry bounds; local sweep |
| Candidate frets per string / search passes | 2–4 / 1–3; optional performance tuning |

Preserve source settings for parameters not selected. Users choose tunable groups and optionally lock individual parameters or narrow search ranges. Keep one-fret-per-string output invariant, silence support and cross-string unisons fixed in strict mode; do not optimise them away. Preserve legacy raw results for diagnostic comparison only.

Lock dictionary-defining settings (analysis sample rate, FFT size/window, representation, band selection, template format) in v1. Spectral weighting is tunable only if the implementation can derive compatible weighted dictionary and observations from retained base data, rebuild normalisation/Gram matrices and fingerprint the result without altering the stored dictionary. Otherwise lock weighting and explain why. Lock hop and solver backend initially so timing and runtime results are comparable; enable separate compatible sweeps later if needed. No automatic dictionary re-learning or mandatory recalibration.

### 5.2 Search algorithm

Use a bounded, seeded random/coarse-to-fine search, not a Cartesian grid. Defaults: 48 coarse candidates and 24 local refinements (plus baseline); quick/extended budgets such as 24/144 total candidate evaluations. These are provisional; profile runtime and expose a maximum trials/time setting. Candidate lists are deterministic given seed, settings registry version, baseline and development results. Canonicalise validated settings, deduplicate by fingerprint and skip inactive dimensions.

1. Snapshot dictionary, source detector revision, session overrides, accepted clip set and frozen split. Evaluate baseline on development clips using the same replay pipeline.
2. Generate coarse candidates across enabled groups, including baseline-near and one-group perturbations. Validate each candidate before replay; enforce dependencies and caps.
3. Run candidates on the same development clips. Compute objective and feasibility. Record metrics, settings, runtime, failures and convergence/budget diagnostics.
4. Refine around the best feasible development configurations (e.g. top 3), perturbing numeric values on registry increments and testing adjacent discrete values. Keep baseline as an incumbent.
5. Select one finalist on development scores with deterministic tie-breaking (prefer fewer changes and lower work). Freeze settings and fingerprint before evaluating validation.
6. Replay baseline and frozen finalist on pass 2, held-out voicings and regression samples. Do not use results to select an alternative finalist within the same independent run.
7. Present recommendation only if validation gates are met; save as experimental with warning or retain baseline when not met. Never auto-activate or overwrite.

```ts
// Illustrative integration contract; use existing repo types.
const base = freezeRunInputs(sourceProfile, dictionary, dataset, seed);
const baseline = await evaluate(base.settings, base.development);
const trials = await searchDevelopmentOnly(base, baseline, budget, onProgress, signal);
const finalist = freeze(selectFeasibleIncumbent(trials, baseline));
const validation = await compareOnFrozenHoldouts(base, finalist, signal);
return buildReviewReport(base, baseline, finalist, trials, validation);
```

Use cancellation between clips/candidates, optional pause/resume from completed-trial checkpoints, and bounded worker concurrency (start 1 worker, optional 2 if resources permit). Do not compete with active gameplay/capture. Show trial progress, best development score and cancellation. Use deterministic iteration/refit budgets for accuracy replay; wall-clock soft cutoffs can make traces machine-dependent, so disable those cutoffs for reproducible scoring or explicitly tag nondeterministic mode. Separately benchmark the finalist and baseline with actual runtime budgets enabled at normal cadence on target hardware, and rerun accuracy there to catch dropped-work regressions. Record environment/backend/version and budget mode.

## 6. Evaluation and optimisation objective

Evaluate final verified positions, not raw activations alone. Keep raw/constrained/tracked matrices available for diagnostics. Use exact `(string, fret)` identifiers; preserve unisons on distinct strings. One active fret per string is a hard invariant of the final strict output. Report ambiguous/unverified and silence separately; abstention on an expected position counts as missed for strict recall.

For stable labelled frames, compare expected and verified position sets; TP = intersection, FP = detected minus expected, FN = expected minus detected. Aggregate frame counts within a fixed stable interval, report per-clip and macro-by-shape results so longer clips do not dominate. Exact chord accuracy is the proportion of labelled stable frames with exact position-set equality (and separately the proportion of clips with a correct consolidated voicing under one fixed evaluator rule). Report pitch-only F1 as a diagnostic, not the target. Define wrong-string as unexpected position matching an expected MIDI while the corresponding expected position is missing, using one-to-one pairing among unmatched positions; report count and denominator. Legitimate unisons must not be collapsed.

| Metric | Interpretation |
|---|---|
| Strict string/fret precision, recall, F1 | Core accuracy; macro by shape and overall counts |
| Exact voicing accuracy | All expected positions and no extras |
| Wrong-string attribution rate | Same pitch assigned to wrong physical position |
| False positives / muted-string activation | Unexpected notes and incorrectly sounding strings |
| False fret switches/sec | Unexpected position-to-position transitions during stable labelled sustain, separately report drop/reacquire events |
| Verified coverage / ambiguity | Expected positions confidently resolved vs missed/abstained |
| Chord acquisition latency | Audio-time delay from independently annotated strum-end (or first onset if end unknown, separately) until correct stable detection; report non-acquired clips |
| Single-note/fast transition regression | Event onset recall, missed/merged/repeated notes, pitch and position F1 using reliable event labels |
| Computational cost | p50/p95/p99 frame processing, real-time factor, overruns, search budget hits |
| Reconstruction error | Diagnostic only; not an optimisation target alone |

Define a fixed scoring interval and post-strum evaluation tolerance independently of trial settings. For example a 200 ms post-attack grace interval before stable evaluation, bounded by confirmed sustain, plus acquisition metric to penalise delayed responses; do not let trial strum aggregation change the scoring labels. Evaluate silence outside labelled active intervals where independently known. Use timestamps from capture, not callback arrival. For event scoring use existing one-to-one timestamp matching and tolerances, and separately test repeated notes on the same fret.

### 6.1 Proposed initial objective and gates

Use a transparent weighted score, with weights and metric definitions fixed in the run manifest. Example normalised development score (all terms in [0,1]):

`J = 0.55 * F1_position_macro + 0.25 * exact_voicing_macro + 0.10 * (1 - wrong_string_rate) + 0.10 * stability_score`

`stability_score = 1 - min(1, false_fret_switches_per_second / 5)` (initial normalisation). Define wrong-string rate denominator as expected-position opportunities in the labelled scoring frames, with matched wrong-string counts bounded by that denominator. Silence-only output cannot win through stability: gate recall and verified coverage relative to baseline. Report individual metrics alongside J; do not present J as a probability.

Proposed configurable recommendation gates (starting values, not measured guarantees):

- Zero multiple confirmed frets on the same string, no NaN/invalid output, compatible settings.
- Validation macro position F1 improves by >= 2 percentage points, or exact voicing improves by >= 5 pp with position F1 non-inferior (within 1 pp); neither held-out subset may regress in position F1 by >1 pp. Show both pass 2 and unseen-voicing results separately, as well as combined.
- Verified recall/coverage and pitch F1 do not regress by >1 pp; wrong-string rate and false switches do not materially worsen (report raw counts; proposed tolerance 1 pp and 0.2 switches/sec respectively).
- Single-note and fast-transition event recall/F1 do not regress by >1 pp on the regression set. If missing reliable labels, report not evaluated and withhold a fully validated recommendation.
- Runtime budget: p95 total processing <= hop duration (~23.2 ms at baseline) and acquisition latency target <=300 ms for the applicable chord metric; compare against source profile and report misses. Measure end-to-end live latency separately if claiming it. A faster offline replay does not itself prove live latency.

On small sample sizes show counts, per-voicing scores and uncertainty/limited-coverage warnings. Do not claim statistical significance from two takes. If both baseline and finalist fail absolute performance targets, show relative improvement but mark the recommendation experimental. Use baseline as fallback if no feasible improvement. Keep weights/gates independent of adjustable detector settings, so a candidate cannot change its own evaluation rules.

## 7. Persistence and schemas

Use existing IndexedDB abstraction and migration/versioning conventions. Suggested additive logical records (adapt names to actual repo):

```ts
type Position = { string: number; fret: number };
type Split = 'development' | 'repeat_validation' | 'unseen_validation' | 'regression';
interface ChordExercise {
  id: string;
  name: string;
  positions: Position[];
  silentStrings: number[];
  category: string;
  direction: 'down' | 'up' | 'pluck';
  intensity: 'soft' | 'normal';
}
interface CalibrationTake {
  id: string; exerciseId: string; datasetId: string;
  pass: 1 | 2 | null; split: Split;
  pcmBlobId: string; pcmHash: string; sampleRate: number;
  captureContext: CaptureContext; // reuse existing device/setup metadata
  expectedPositions: Position[]; expectedSilentStrings: number[];
  stableStartSample: number; stableEndSample: number;
  onsetSample?: number; strumEndSample?: number;
  quality: 'confirmed' | 'suspect' | 'rejected';
  qualityFlags: string[]; createdAt: string;
}
interface PolyphonicCalibrationDataset {
  id: string; revision: number; guitarProfileId: string;
  dictionaryId: string; dictionaryFingerprint: string;
  exercises: ChordExercise[]; takeIds: string[];
  schemaVersion: number; createdAt: string; updatedAt: string;
}
interface OptimisationRun {
  id: string; datasetId: string; datasetRevision: number;
  sourceDetectorId: string; sourceDetectorRevision: number;
  dictionaryFingerprint: string; seed: number;
  effectiveBaselineSettings: NnlsDetectorSettings;
  frozenSplitManifest: Record<Split, string[]>;
  searchSpec: SearchSpec; evaluationSpec: EvaluationSpec;
  algorithmVersion: string; detectorBuildVersion: string;
  status: 'draft' | 'running' | 'paused' | 'cancelled' | 'failed' | 'complete';
  trialIds: string[]; finalistSettings?: NnlsDetectorSettings;
  reportId?: string;
}
// Add optional provenance to existing detector profile type.
interface OptimisationProvenance {
  parentDetectorId: string; parentDetectorRevision: number;
  guitarProfileId: string; dictionaryFingerprint: string;
  runId: string; datasetId: string; datasetRevision: number;
  baselineSettingsSnapshot: NnlsDetectorSettings;
  validationStatus: 'passed' | 'failed' | 'insufficient';
  reportId: string; createdAt: string;
}
```

Store trial settings and metrics, frozen finalist and baseline results, objective weights, timing mode, environment, validation gates, excluded takes and failure reasons. Use typed PCM blobs/ArrayBuffers; deduplicate recordings by references, not copies across profiles. Store raw PCM only locally; expose storage usage, delete/export controls and quota handling. If source recordings are deleted, retain summary/provenance and mark exact replay unavailable. Protect referenced dictionary revisions from deletion or warn/require explicit cascade. Do not share recorded audio without explicit user action.

Save a derived profile using a new UUID/name and parent revision, referencing the same compatible guitar/dictionary. Save metadata/report/profile transactionally; do not mutate original detector or auto-select new one. Offer `Save as new profile`, `Save and activate` (explicit) and `Keep original`. Manual edits after save use existing detector editor; preserve original optimisation snapshot and mark validation stale when settings change. Import/export can include settings/provenance alone or an opt-in bundle of recordings, dictionary and manifest. Handle missing references gracefully and verify compatibility before replay.

## 8. User interface and debug tooling

### 8.1 Calibration and recording

- On `/detector/nnls/calibrate`, show selected guitar and source NNLS detector profile separately; offer `New guitar`, `Continue existing guitar`, `Chord calibration only` for a ready compatible guitar, and resume a draft session.
- Show exercise catalogue, coverage summary, current pass and next chord. Draw the exact positions, muted strings, fret numbers, expected pitches and strum direction. Include optional click/metronome cues without feeding playback into input where avoidable.
- Show input meter, recording status, quality flags, waveform and playback/retake/accept controls. Let user confirm shape and stable scoring interval; mark suspect captures visibly.
- Show progress as e.g. `Pass 2 of 2 · 4 of 12` and separate additional validation progress. Allow selective retake without re-recording all chords. Freeze corpus revision before starting a run.

### 8.2 Optimisation controls

Show selected source profile and dictionary fingerprint/compatibility, search preset (Quick / Standard / Extended / Custom), trial budget, selected groups, seed, and advanced parameter locks/ranges. Reuse existing sliders and synchronised numeric inputs from the detector profile settings registry. Keep draft settings independent of persisted source settings. Display units and dependencies; explain locked feature settings and incompatible combinations. The optimiser must respect user locks. Do not expose UI-only settings as optimisable variables.

During search show completed / planned candidates, current group or phase, elapsed time, development baseline/best scores, feasible trial count, and pause/cancel actions. Validation metrics remain unopened until the candidate is frozen. Avoid fabricated progress or time estimates; if estimating remaining time, derive from completed trial timings and label estimates. Keep the UI responsive, throttle progress updates, and provide explicit retry for failures.

### 8.3 Results and A/B inspection

Show original and candidate profiles side-by-side, with a distinct section for development, repeat validation, unseen voicings, single-note regression and performance. Include absolute values, signed deltas, counts and recommendation status. Do not hide regressions behind a composite score. Allow sorting development trials by score or performance; inspecting another trial does not turn it into an independently validated finalist.

Provide a parameter diff table (original → optimised) with units, plus a link/action to inspect the candidate in the existing NNLS playground. Support identical PCM and time-aligned replay using both profiles:

- Waveform, cursor and playback/scrubbing; expected fret positions and stable scoring region.
- Raw activations, constrained selection, tracked/verified heatmaps, per-string competing hypotheses and confidence/margin evidence, separately for A and B.
- Detected vs expected positions, misses, false positives, wrong-string substitutions and flicker markers; use separate indicators for unverified results.
- Per-clip metrics, residual spectra/reconstruction diagnostics and processing latency; export JSON/CSV with settings and dataset/clip identifiers.

Avoid recomputing solver history on every scrub: replay once per profile from a clean state and cache frame traces on demand. Do not retain full debug traces for all search trials by default; store aggregate metrics and reanalyse selected trials for detail. Editing the finalist manually creates an unvalidated draft; require fresh independent validation for a new recommendation.

## 9. Tests and acceptance criteria

### Unit / integration tests

- Catalogue generation and validation: alternate tuning, 21/22/24 frets, silent strings, high frets, unison positions, valid shapes and missing dictionary positions; no hard-coded 22-column grid.
- Two-pass state machine: complete pass 1 before pass 2; independently captured takes and correct split membership; resume, retake and exclusion; invalidation of stale results.
- Replay parity: same recording/configuration through the shared live analysis core and offline replay produces equivalent frame outputs and event times under deterministic work budgets; no carryover between independent clips.
- Search: reproducible candidate generation and ranking with same seed/versions, respects locks/ranges/dependencies, deduplication, baseline fallback, cancellation, budget exhaustion, invalid candidates and worker failure.
- Holdout isolation: mock evaluator asserts no validation reads before finalist freeze; changing validation PCM/labels cannot change selected finalist. Prevent resumed runs from leaking final metrics into search decisions.
- Scoring fixtures: exact chord, omitted string, wrong fret, same-pitch wrong-string substitution, true unison, silence, ambiguous output, flicker, drop/reacquire, strum onset delay, repeated notes. Confirm empty/silent predictions cannot score as good chord detection.
- Compatibility: feature-locked settings, dictionary mismatch handling, weighted transforms applied consistently and no dictionary mutation; TS/WASM numerical and output parity within existing tolerances.
- Profile persistence: new ID and correct lineage on save, original detector settings/revision and dictionary content unchanged, multiple derived profiles reference same dictionary, explicit activation only, save transaction rollback, IndexedDB migration/reload/import/export/deletion and quota errors.
- UI: two-pass progress, numeric/slider synchronisation, invalid settings, responsiveness during worker search, replay and A/B view, validation failures clearly indicated.

### Real-audio acceptance

Use held-out recordings from at least the user's clean electric Strat/iRig setup, then clean acoustic microphone and another supported device if available. Compare the actual current profile, not assumed historical defaults. Include multiple strumming directions/intensities, weak/muted strings, octave overlap, low/high frets, wrong-string examples and rapid single notes. Synthetic PCM mixtures may augment diagnostics but do not replace real strums or independent validation.

Feature completion gates:

1. A new user can complete existing full calibration and optional chord calibration; an existing user can perform chord calibration only with no base dictionary change.
2. Each selected optimisation exercise has two distinct accepted takes before a full run, plus reserved voicings and regression set (or visible incomplete-validation status). Excluded samples are shown.
3. Optimisation completes entirely in browser workers; cancel/resume works without losing accepted takes or original profiles.
4. Each candidate is evaluated under the same frozen labels and settings-independent evaluator; validation is isolated. Saved report can reproduce the run given retained recordings, dictionary, version and seed.
5. Final verified output respects one fret per string, preserves cross-string unisons, and handles ambiguity without false certainty.
6. User sees baseline vs candidate metrics and can save a new editable profile without changing the original. Unvalidated or regressing candidates are not silently recommended/activated.
7. Benchmark on a representative desktop and lower-powered supported browser; report p95 frame processing, real-time factor and memory use. Recommendation thresholds in §6 are empirical release gates, not required to claim the feature exists. If unmet, ship the tool as experimental rather than claiming detection improvement.

## 10. Implementation milestones

| Milestone | Work | Completion gate |
|---|---|---|
| M0 — Audit | Inspect route, guitar/detector schema, storage, worker, registry, replay and existing metrics | Current baseline reproduced; repository-specific integration map documented |
| M1 — Chord catalogue and capture | Exercise UI, two-pass wizard, validation shapes, PCM/labels, review, persistence | New and existing flows work; data resumable; no source dictionary mutation |
| M2 — Shared offline evaluator | Deterministic replay, fixed scoring intervals, per-position metrics and regression fixtures | Replay parity and scoring tests pass; dataset splits frozen |
| M3 — Optimisation worker | Parameter registry metadata, seeded search, locks, budgets, checkpoints | Reproducible development trials; finalist freeze; cancellation; holdout isolation tests |
| M4 — Review and profile lineage | Validation replay, result tables, recommendation gates, derived profile save/import/export | Independent results shown; original unchanged; manual parameter editing retained |
| M5 — Debug and benchmark | A/B replay, heatmaps, traces, runtime tests, real recordings | Publish baseline vs candidate results and known failure cases; no unverified accuracy claims |

Implement M0 first. Prefer small additive commits with tests and retain current calibration route behaviour behind an optional extension. Avoid introducing unrelated architecture or modifying the NNLS numerical solver except for necessary configuration/replay hooks. Any proposed change to scoring semantics must be explicit, covered by tests and backwards-compatible with existing consumers.

## 11. Decisions, assumptions and limitations

- This plan chooses parameter-only optimisation (option 1A). Polyphonic NMF dictionary adaptation and full chord templates are explicitly deferred.
- Two passes are independent repetitions of the same shapes. Pass 2 and unseen voicings are validation, not additional training samples, unless a new run deliberately reclassifies them and captures fresh holdouts.
- Updating an existing profile means creating a new **detector** profile, sharing the immutable guitar dictionary. New guitar profiles continue to use the existing full single-note calibration flow.
- Suggested exercise catalogue, recording durations, objective weights, trial counts and gates are implementation defaults subject to measurement. No evidence yet establishes that chord calibration improves this detector or that these targets are achievable.
- User-confirmed shapes are imperfect ground truth; mono audio cannot guarantee string identity. Independent validation and ambiguity handling remain necessary. Optimisation must not turn uncertainty into forced confident scoring.
- The current repository and runtime recordings were not inspected when drafting this spec. The referenced earlier implementation and stabilisation plans were reviewed; actual code names, scaling and data contracts must be reconciled in M0.
