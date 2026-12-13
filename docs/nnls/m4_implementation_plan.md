# M4 — Validation Round, Ground Truth, Metrics, Benchmark and Reports

Status: Not started
Last updated: 2026-12-13
Links: [README](README.md) · [Requirements draft](requirements_draft.md) §9 (gates), §10 · Previous: [M3A](m3a_implementation_plan.md), [M3B](m3b_implementation_plan.md), [M2B](m2b_implementation_plan.md)

## 1. Goal and outcome

Measure the detector honestly, on real recordings, against the draft's §9 provisional gates. Then tune its thresholds on development data only, and publish a report with the failure modes.

1. A **validation round** in the calibration wizard: held-out prompts and chords, auto-labelled traces, a confusion list and "Recapture cell". These traces are **never** used for templates.
2. An **annotation format** plus a `GroundTruthPanel` in the playground for labelling and verifying traces.
3. **`metrics.ts`:** event matching and all the §9 metrics, stratified.
4. **A benchmark CLI** that runs the same `DetectionEngine` offline on a local corpus and writes Markdown and JSON reports.
5. **A corpus split convention** (`dev`/`test`) and **threshold tuning on `dev` only**.
6. **Device runs** on desktop and on Android with iRig, and a **report** against the §9 gates. Gates are never relaxed automatically.

## 2. Prerequisites

- M3A (`DetectionEngine`, `NnlsDetector`, `synth-guitar.ts`, decoder and tracker configs).
- M3B (the playground, `TraceRecord` persistence, `TraceView`, exports, `SettingsPanel` experiments, `ComparisonView`).
- M2B (the wizard and its reducer: this phase adds the `"validation"` step) and M2A (`duplicatePitchPairs`, the repository).
- A calibrated real profile on the target guitar and iRig (from M2B), plus the time to record a corpus (about 1–2 hours of playing).

## 3. Context: current code

- **Initial gates from the draft §9.** They're provisional engineering goals, not demonstrated accuracy:

  | Metric | Initial goal |
  | --- | --- |
  | Pitch F1 (single / polyphonic) | ≥ 0.98 / ≥ 0.95 |
  | String/fret F1 (abstentions count as misses) | ≥ 0.90 |
  | Exact chord voicing accuracy | ≥ 0.90 |
  | Same-pitch wrong-string false acceptance | ≤ 0.02 of deliberate wrong-string trials |
  | Verified-position precision | ≥ 0.98 (also report coverage) |
  | Verified-position coverage | ≥ 0.90 of ground-truth events |
  | Silence | ≤ 1 false note-on per minute of labelled silence |
  | Duplicate note-on | < 5 % of sustained-note trials |
  | End-to-end processing | p95 feature + solve + decode ≤ one hop (about 23 ms) on the reference device |
  | Confirmed detection latency | p50 ≤ 150 ms; p95 ≤ 300 ms on the target hardware |
  | Stability | no capture glitches in a 5-minute live run; bounded queues and memory |

- The event onset tolerance is ±50 ms initially.
- **Pitch vs position scoring:** pitch metrics match on MIDI and **don't collapse** duplicate-pitch instances: each annotated note is one pitch event. Position metrics match on string and fret. Document this in the report.
- **Splits:** keep the calibration, dev/validation and final test data separate by pluck and take. Never use the same frames for calibration and test.
- **No auto-relaxing:** if gates fail, report the failures and confusion matrices. Don't relax strict scoring without explicit product approval.
- **Repo:**
  - `reports/` and `fixtures/nnls-corpus/` don't exist yet and must be gitignored: the audio is the user's own.
  - `tsx` is available for the CLI (`npm run nnls:bench` was defined in M0).
  - Node can't use the WASM `fetch` loader, so the CLI loads the `.wasm` from `public/wasm` with `fs`, as the M1B parity tests do.

## 4. Scope and non-goals

- In scope:
  - the wizard validation step
  - `debug/annotations.ts`, `GroundTruthPanel`, auto-labels
  - `debug/metrics.ts`
  - `scripts/nnls/benchmark.ts`
  - the corpus conventions
  - threshold tuning (with the playground experiments and the CLI)
  - device runs and the report
- Non-goals:
  - gameplay integration (draft M5, conditional, out of scope)
  - ML fusion
  - bends, vibrato and slides (inspect abstention only)

## 5. Design

### 5.1 Validation round (wizard step `"validation"`)

- **Placement:** after `"summary"`, once a dictionary exists. Extend `WizardStep` and `wizardReducer` (M2B) with `"validation"` and these events: `START_VALIDATION`, `PROMPT_RESULT`, `FINISH_VALIDATION`.
- **Prompt generation** (`calibration/validation-prompts.ts`, deterministic for a seed):
  - **Duplicate-pitch pairs first:** for up to 12 pairs from `duplicatePitchPairs(profile)`, prompt each side.
  - **Wrong-string trials:** for 6 of those pairs, show a *target* position (for example "E4 at string 2, fret 5"), then tell the player exactly which alternative to play instead ("play it at string 1, fret 0"). The annotation records the played position as `string`/`fret`, the displayed target as `promptedString`/`promptedFret`, and `intent:"wrong-string"`. A false acceptance is the detector outputting a **verified** note at the target position.
  - **Random held-out singles:** 20 positions across the board, with mixed intensities.
  - **Chords:** 5 presets (open C, open G, open D, E minor, A power chord), each strummed down and up.
  - **Silence:** one 10 s "stay silent" prompt.
- **Running:** use `NnlsDetector` live, with the current profile and session. For each prompt:
  1. Show the prompt and start recording into a validation trace segment (the worker's `startRecording`).
  2. Wait for the first onset, plus `pluckPostMs`, or a 6 s timeout.
  3. Collect the detected events.
- **Live confusion list:** prompted vs detected, with the verdict `correct`, `wrong-position`, `pitch-only`, `missed` or `extra`. Each row has a "Recapture cell" button that jumps to the grid with `SELECT_CELL`.
- **Saving:** at the end, save **one `TraceRecord`** with:
  - `source:"validation"`, the PCM and the offline re-analysis (as in M3B 5.8)
  - `annotations` auto-generated from the prompts (5.3)
  - `labelsSource:"auto-validation"`

  Validation traces are excluded from every template build. The builder only reads `plucks`, so this holds structurally; add a test anyway.

### 5.2 Annotation format `src/lib/audio-detection/debug/annotations.ts`

```ts
export type AnnotationIntent = "correct" | "wrong-string" | "wrong-fret" | "extra" | "missing";
export interface AnnotatedEvent {
  onsetSample: number;              // source-rate sample index in the trace PCM
  offsetSample?: number;
  string: StringNumber; fret: number; midi: number;
  chordId?: string;
  intent: AnnotationIntent;         // what the PLAYER did relative to the prompt/exercise
  verified?: boolean;               // human-verified (auto-labels start false)
}
export interface Annotation {
  version: 1;
  sampleRate: number;               // source rate of the trace PCM
  events: AnnotatedEvent[];
  silenceRegions: Array<{ start: number; end: number }>;   // sample ranges explicitly labelled silent
  split?: "calibration" | "dev" | "test";
  provenance?: { instrument?: string; inputChain?: string; profileId?: string; recordedAt?: string; consent?: boolean; notes?: string };
}
export const AnnotationSchema: z.ZodType<Annotation>;
export function parseLabelsFile(json: string): Annotation;      // .labels.json, zod-validated
export function serializeLabels(a: Annotation): string;          // stable key order, 2-space indent
export function eventsInRange(a: Annotation, fromSample: number, toSample: number): AnnotatedEvent[];
```

`midi` must equal `openMidi(string) + fret` for the trace's profile tuning; `parseLabelsFile` validates this when given a profile.

### 5.3 Auto-labels from the validation round

`debug/auto-labels.ts`: `autoLabelValidation(prompts, onsets, events, profile, sampleRate): Annotation`.

- Each prompt's expected positions are aligned to the **first detected onset** after the prompt start (from the worker onset stream during recording, not from detector events). If no onset arrives, the expected events become `missing` placeholders, which a human must verify or delete.
- `offsetSample` is left unset.
- Chord prompts give one `AnnotatedEvent` per string in the voicing, sharing a `chordId`, with all onsets at the strum's first onset. Humans refine the per-string onsets in the `GroundTruthPanel` if needed.
- The silence prompt gives a `silenceRegions` entry.
- Every event starts with `verified:false`. The report counts unverified labels separately, and the CLI can exclude them (`--verified-only`).

### 5.4 GroundTruthPanel (playground tab)

`src/components/nnls-playground/GroundTruthPanel.tsx`, active in trace mode:
- Step through frames (uses `WaveformTimeline`).
- **Place a label:** tap a cell on the `FretHeatmap` while a frame is selected. That creates an `AnnotatedEvent` at the onset nearest the frame (snap to detected onsets within ±50 ms, else the frame start), with `intent:"correct"` by default.
- **Edit a label:** string, fret, intent, chordId, offset (set from the current frame), verified.
- **Bulk actions:** "Accept detected events as labels" (pre-fill from detections; all `verified:false`), "Mark selection as silence", and "Verify all visible".
- Show labels as an overlay lane on `ActivationTimeline` and `WaveformTimeline`.
- Import and export `.labels.json`. Save into `TraceRecord.annotations` (narrowed to `Annotation`) with `labelsSource:"manual"` once edited.

### 5.5 Metrics `src/lib/audio-detection/debug/metrics.ts`

```ts
export type MetricsInput = {
  annotation: Annotation; events: DetectorEvent[]; summaries?: FrameSummary[];
  sourceSampleRate: number; toleranceMs?: number /*50*/; verifiedOnly?: boolean;
};
export type PRF = { tp: number; fp: number; fn: number; precision: number; recall: number; f1: number };
export type MetricsReport = {
  counts: { labelled: number; detected: number; unverifiedLabels: number };
  pitch: { all: PRF; single: PRF; poly: PRF };
  position: { all: PRF };                                       // abstentions (unverified/unsupported) count as misses
  verified: { precision: number; coverage: number; n: number };
  wrongStringFalseAcceptance: { rate: number; trials: number; accepted: number };
  chordExact: { accuracy: number; chords: number };
  silenceFalseOnsPerMin: { rate: number; minutes: number; falseOns: number };
  duplicateNoteOnRate: { rate: number; sustained: number; duplicates: number };
  onsetErrorMs: { p50: number; p95: number; n: number };       // |detected startMs - label onset| for matched
  latencyMs: { p50: number; p95: number; n: number };           // emittedAtMs-based, LIVE traces only (liveEvents)
  timings?: { featureMs: Pctl; solverMs: Pctl; decodeMs: Pctl; e2eMs: Pctl; maxIterRate: number; budgetRate: number };
  strata: Record<"byString" | "byFret" | "byPolyphony" | "bySamePitch", Record<string, { pitch: PRF; position: PRF }>>;
  confusion: Array<{ label: CellKey; detected: CellKey | "none" | "pitch-only"; count: number }>;
};
export type Pctl = { p50: number; p95: number; p99: number };
export function computeMetrics(input: MetricsInput): MetricsReport;
export function matchEvents(labels: AnnotatedEvent[], notes: DetectorNote[], key: "pitch" | "position", toleranceMs: number, sr: number):
  { matches: Array<[number, number]>; unmatchedLabels: number[]; unmatchedNotes: number[] };
export const GATES: Array<{ id: string; label: string; metric: (r: MetricsReport) => number; op: ">=" | "<=" | "<"; target: number }>;
export function evaluateGates(r: MetricsReport): Array<{ id: string; value: number; target: number; pass: boolean }>;
```

**Definitions:**
- **Matching:** greedy one-to-one in time order. A label matches the closest unmatched note with the same key (`pitchMidi`, or `string:fret` for a **verified** note) whose `|startMs − onsetMs| ≤ tolerance`. `onsetMs = onsetSample / sr × 1000`, relative to the trace start; trace event times are offline ctx-ms with the same origin, because `ctxFrameAtStart = startSample` offline.
- Labels with `intent:"missing"` are expected-but-not-played, so they're excluded from recall. Labels with `extra` *are* played, and count normally.
- **single vs poly:** a label is poly if any other label's onset is within ±`strumWindowMs`.
- **Position metrics:**
  - TP is a verified note at the correct `s:f`.
  - Unverified or unsupported notes, or a verified note at the wrong position, count as FN for the label. A wrong verified position also counts as an FP.
- **Verified precision** = correct verified / all verified notes that matched a label by pitch. **Coverage** = correct verified / labelled events.
- **Wrong-string false acceptance:** over labels with `intent:"wrong-string"`, the fraction where the detector output a **verified** note at the *prompted* (not played) position. It needs the prompt position: store it in `AnnotatedEvent` as an optional `promptedString`/`promptedFret` (add these fields).
- **Chord exact:** for each `chordId`, the set of verified detected positions within the strum window equals the labelled set exactly, with no extras.
- **Silence:** `note_on`s whose `startMs` falls inside `silenceRegions`, per labelled minute.
- **Duplicate note-on:** for labels with `offsetSample − onsetSample ≥ 500 ms`, more than one matching-pitch `note_on` within `[onset, offset]` (excluding `endReason:"reattack"` pairs that coincide with a labelled re-pluck).
- **Latency:** only from live traces (`liveEvents`). It's `emittedAtMs` mapped to ctx time minus the label onset. Store the mapping `ctxMsAtRecordingStart` and `perfMsAtRecordingStart` in the `TraceRecord`, and add those fields in this phase.

### 5.6 Benchmark CLI `scripts/nnls/benchmark.ts`

```
npm run nnls:bench -- --profile path/to/p.mesician-profile.json --corpus fixtures/nnls-corpus/dev \
  [--backend ts|wasm-scalar|wasm-simd|all] [--config experiments.json#name] [--verified-only] [--out reports/nnls]
```

- **Loading:**
  - Load the profile export (M2A format; it must include the dictionary) with the same validation as `previewImport`, adapted for Node: a `readFileSync` path variant (`parseProfileFile(json)`).
  - For each `*.wav` with a sibling `*.labels.json`: `decodeWav` → `toMono` → `DetectionEngine` (offline, the chosen backend; WASM loaded through `fs`), then `computeMetrics`.
- **Aggregation:** pool the matches across files (micro-averaged) and also list per-file numbers.
- **Output:** `reports/nnls/<ISO timestamp>/report.md` and `report.json`:
  - the environment: Node version, CPU (`os.cpus()[0].model`), backend, profile id and fingerprint, config
  - the gate table with PASS/FAIL
  - all metrics, strata tables and the top-20 confusion list
  - timing percentiles and the iteration-limit rate
  - an "unverified labels" count
- **Self-test mode:** `--synthetic` runs on `synth-guitar.ts` scenarios with generated labels. It's used in CI-safe smoke tests and in `benchmark.test.ts`.
- Exit code 0 always (it's a reporting tool). With `--fail-on-gates`, exit 1 when any gate fails (for future CI use).

### 5.7 Corpus conventions

```
fixtures/nnls-corpus/          # gitignored
  README.md                    # (this file IS committed via a negated ignore rule) explains layout + consent
  dev/<take>.wav + <take>.labels.json
  test/<take>.wav + <take>.labels.json
  calibration/                 # optional: exported plucks/audio for provenance; never evaluated
reports/                       # gitignored
```

- Add to `.gitignore`: `fixtures/nnls-corpus/*`, `!fixtures/nnls-corpus/README.md`, and `reports/`.
- **Split rules:**
  - A take is entirely `dev` or entirely `test`.
  - Validation-round traces go to `dev` by default.
  - The test set is recorded in a **separate session** after tuning. If possible, use a different day and a refreshed session.
  - When assessing generalisation, split by instrument and input chain too.
- Record provenance in `Annotation.provenance`. Never commit user audio.
- **Coverage checklist** (from the draft §9 table), to tick in the report:
  - single notes at all positions, with several strengths
  - every accessible duplicate-pitch pair, plus deliberate wrong-string trials
  - chords: open, barre, inversions, power chords, 2–6 strings, up and down strums
  - wrong performances
  - unisons and octaves
  - repetitions and muted attacks
  - input variation: iRig DI, plus another gain setting
  - out-of-scope probes (bends, vibrato, slides, distortion) to inspect abstention

### 5.8 Threshold tuning (dev only)

1. **Parameters**, from `DecoderConfig` and `TrackerConfig`: `relMin`, `absMinFactor`, `stringMargin`, `ambiguityDelta`, `residualMax`, `enterScore`, `exitScore`, `onFrames`, `offFrames`, `reattackRatio`. Optionally `SolverConfig.alpha`.
2. **Method:** coordinate search, one parameter at a time over a small grid (5–7 values), on `dev` with the CLI's `--config`. **Objective:** maximise position F1 subject to verified precision ≥ 0.98 and wrong-string false acceptance ≤ 0.02. Iterate up to 3 rounds. Write the grid results to `reports/nnls/tuning-<ISO>/`.
3. Save the winner as a named experiment (M3B `experiments.ts`). **Update the canonical defaults** in `shared/config.ts` and in the README table, with a dated note "tuned on dev corpus <id>, report <path>".
4. **Then** run `test` once with the frozen config. The test numbers are the ones reported. Don't re-tune after looking at test.

### 5.9 Device runs

- **Desktop:** Chrome (record the CPU model, OS, `AudioContext.sampleRate` and backend).
- **Android:** the target phone, in Chrome **and** the installed PWA, with the iRig. Record the model, Android version, Chrome version, sample rate, `channelCount` and backend.
- **Each run:**
  - a live 5-minute session in the playground: stability, telemetry p95/p99, dropped frames, gaps, queue depth, and memory (`performance.memory` if available, else the task manager)
  - record and analyse a validation-round trace
  - live latency from `liveEvents`
  - the in-worker solver benchmark (M1B)
- Export the telemetry and traces. Put the CLI-equivalent numbers from the device traces (export the trace and run it through the CLI on desktop for the accuracy metrics; latency and timings come from the device) into the report.

### 5.10 Report `docs/nnls/m4_report.md` (committed; no audio)

- Summary: the gates table with PASS/FAIL against the §9 initial goals, the dev vs test numbers, and the environment per device.
- Methodology: matching, tolerance, how duplicate pitches are counted, the splits, and the label verification status.
- Strata and confusion matrices, especially same-pitch.
- Failure modes, with linked trace ids and frame numbers, and hypotheses for each.
- Calibration time and retake rates (from M2B §9).
- Recommendations: whether gameplay integration (draft M5) is justified, and which features to try next (window size, weighting, dictionary variants, regularisation).
- **Gates that fail stay failing.** Don't relax strict scoring without explicit product approval.

## 6. Step-by-step todos

- [ ] **M4-01 Validation round in the wizard**
  - Files: `calibration/validation-prompts.ts` + test, `calibration/wizard-state.ts` (extend), `src/components/nnls-calibrate/ValidationStep.tsx`
  - Steps: implement 5.1.
  - Done when: a 40-prompt round runs hands-free on Android with the iRig. The confusion list appears with working "Recapture cell" buttons. A `TraceRecord{source:"validation"}` is saved with auto-labels. A test asserts that `buildDictionary` inputs never include trace data.
  - Tests: prompt-generator determinism, reducer transitions, a builder-input test.
- [ ] **M4-02 Annotation format**
  - Files: `debug/annotations.ts`, `annotations.test.ts`
  - Steps: implement 5.2, including `promptedString`/`promptedFret`.
  - Done when: round-trip serialisation is stable, invalid files give specific errors, and the MIDI-vs-tuning validation works.
  - Tests: as listed.
- [ ] **M4-03 GroundTruthPanel**
  - Files: `GroundTruthPanel.tsx`, the label overlays in `ActivationTimeline.tsx`/`WaveformTimeline.tsx`, `profiles/schema.ts` (narrow `annotations`)
  - Steps: implement 5.4.
  - Done when: you can label a 1-minute trace end to end on desktop. Labels persist in the trace and export and import as `.labels.json`.
  - Tests: manual. A unit test for the snap-to-onset helper.
- [ ] **M4-04 Auto-labels from the validation round**
  - Files: `debug/auto-labels.ts`, `auto-labels.test.ts`
  - Steps: implement 5.3. Store `ctxMsAtRecordingStart` and `perfMsAtRecordingStart` in `TraceRecord`.
  - Done when: synthetic prompts plus onsets yield the expected labels, including chords, missing onsets and silence.
  - Tests: as listed.
- [ ] **M4-05 Metrics**
  - Files: `debug/metrics.ts`, `metrics.test.ts`
  - Steps: implement 5.5.
  - Done when: hand-constructed label/event sets produce exact expected values for every metric, including edge cases (tolerance boundary, duplicate pitches not collapsed, unverified counted as a position miss, `missing` intent excluded, wrong-string acceptance, chord exactness, silence rate, duplicate note-on, latency from liveEvents). `evaluateGates` matches the §9 table.
  - Tests: as listed.
- [ ] **M4-06 Benchmark CLI**
  - Files: `scripts/nnls/benchmark.ts`, `scripts/nnls/benchmark.test.ts`, `profiles/import.ts` (the `parseProfileFile` Node-friendly split)
  - Steps: implement 5.6.
  - Done when: `npm run nnls:bench -- --synthetic` writes a report with a full gate table. The test runs the synthetic mode in Vitest in under 60 s. `--backend all` produces the per-backend sections.
  - Tests: as listed.
- [ ] **M4-07 Corpus conventions and gitignore**
  - Files: `.gitignore`, `fixtures/nnls-corpus/README.md`
  - Steps: implement 5.7.
  - Done when: `git status` shows no corpus audio or reports after a run, and the README explains the layout, consent and splits.
  - Tests: manual.
- [ ] **M4-08 Threshold tuning on the dev split**
  - Files: `reports/nnls/tuning-*` (local), `shared/config.ts` + `docs/nnls/README.md` (defaults update with a note), a named experiment
  - Steps: implement 5.8 steps 1–3.
  - Done when: the tuned defaults are committed with provenance, and the tuning grid results are summarised in `m4_report.md`.
  - Tests: the existing config tests are updated to the new defaults.
- [ ] **M4-09 Device runs**
  - Files: `m4_report.md` (environment sections)
  - Steps: implement 5.9 on desktop, Android Chrome and the Android PWA.
  - Done when: each device has stability, timing and latency numbers. Any glitches are linked to trace ids.
  - Tests: manual.
- [ ] **M4-10 Report against the draft §9 gates**
  - Files: `docs/nnls/m4_report.md`, README status board
  - Steps: run `test` once with the frozen config (5.8 step 4) and write 5.10.
  - Done when: the report is complete, with PASS/FAIL for every gate, the failure modes and a recommendation. The README status board is updated.
  - Tests: none.

## 7. Verification

`npm run lint`, `npx tsc --noEmit`, `npm run test`, `npm run build`, `npm run nnls:bench -- --synthetic`. Manual: a validation round and the device runs.

## 8. Exit criteria

- The validation round, labelling, metrics and CLI all work. The tuned defaults are committed with provenance.
- `m4_report.md` reports dev and held-out test results against every §9 gate, with honest PASS/FAIL, device environments, latency and failure modes.
- No user audio is committed.

## 9. Findings log (fill in)

- Corpus size (dev/test minutes, events, chords, wrong-string trials):
- Tuning rounds and the chosen values:
- Test-set gate results (summary):
- Biggest failure modes:

## 10. Risks and gotchas

- **Label quality dominates the metrics.** Verify the auto-labels, report the unverified count, and offer `--verified-only`.
- **Overfitting thresholds to dev.** Keep test sealed until the end, and record the tuning in the report.
- **Same-pitch identification may fail the gates on mono input.** That's a valid, reportable outcome (draft §11). Don't hide it with lower thresholds or by collapsing positions.
- **Latency measurement** needs live traces with the clock mapping. Offline traces have no meaningful `emittedAtMs`.
- **Node vs browser timing differences:** report device timings from the device, not from the CLI.

## 11. Handoff

- **Code:** `validation-prompts.ts`, `ValidationStep`, `annotations.ts` (`Annotation`, `AnnotatedEvent`, `parseLabelsFile`, `serializeLabels`), `auto-labels.ts`, `GroundTruthPanel`, `metrics.ts` (`computeMetrics`, `matchEvents`, `GATES`, `evaluateGates`), and `scripts/nnls/benchmark.ts`.
- **Process:** the corpus layout and split rules, and tuned defaults in `shared/config.ts` and the README.
- **Results:** `docs/nnls/m4_report.md`, the input for any decision about the draft's conditional M5 (gameplay adapter), which is outside this plan's scope.
