> **Status: requirements draft (historical input).** This document was written before the repository was audited. The phase implementation docs in this folder (see [README.md](README.md)) **override this draft wherever they conflict** — notably module paths (`src/lib/audio-detection/` instead of `src/features/`), the absence of an existing detector event bus, MessagePort instead of SharedArrayBuffer, the new streaming worklet, and the validation round moving to M4. Keep this file for the product requirements, rationale and target gates (Section 9).

# Mesician — Calibrated Polyphonic Guitar Detection

**Implementation plan · Browser-first · v1**

## 1. Objective and scope

Implement an interchangeable guitar detection engine using a user-calibrated spectral dictionary and sparse non-negative least squares (NNLS). Given a continuous mono audio signal, estimate which string/fret positions are sounding, their pitches, onsets, activation strengths and uncertainty. Support single notes and full six-string chords, including different strings sounding the same MIDI pitch.

The first deliverable is a standalone detector playground with complete calibration, live and offline analysis, benchmark tooling and a reusable event API. Integrate into gameplay only after validating detection accuracy. Retain Basic Pitch unchanged as a selectable baseline.

### Confirmed requirements

| Area | Requirement |
|---|---|
| Execution | Entirely client-side in the existing Next.js browser app; no inference backend |
| Instruments | Clean acoustic and clean electric guitar; iRig/audio interface preferred, microphone supported |
| Calibration | Full fretboard, three plucks per string/fret position (soft, normal, hard) |
| Profiles | Multiple guitar profiles; quick refresh before each session, optionally skipped |
| Tuning | Configurable per string; standard E2 A2 D3 G3 B3 E4 by default |
| Frets | Entire configured fretboard (including open strings; default 21 for the initial Strat profile; allow 22, 24 and other counts) |
| Techniques | Stable notes initially; design for bends, vibrato, slides and legato later |
| Scoring | Correct pitch on the wrong string/fret is incorrect; uncertain positions are unverified |
| Persistence | IndexedDB, profile import/export; no cloud requirement |
| Solver | TypeScript reference implementation and WASM implementation from the first release |
| Debug | Live audio, record/replay, WAV import, scrub/step, heatmap, scores, spectra, parameter tuning and JSON/CSV export |

### Non-goals

Distorted tones, arbitrary multi-instrument transcription, mandatory cloud services, training neural networks, automatic chord naming, reliable expressive-technique assessment, or replacing the existing gameplay scoring system in the initial milestone. Do not claim exact string identification is always possible from a mixed mono signal.

## 2. Repository integration and architecture

Inspect the existing repository first. Reuse the current AudioWorklet, ring buffer, device selection, open-string setup, detector lifecycle and event bus where applicable. The existing Basic Pitch specification defines the audio timebase, asynchronous worker processing and backpressure conventions. Do not assume its implementation is present or its windowing is suitable for NNLS.

```mermaid
flowchart TD
    A[Mic / iRig / imported WAV] --> B[Shared PCM input adapter]
    B --> C[AudioWorklet capture / offline reader]
    C --> D[Ring buffer + sample timestamps]
    D --> E[Detection Web Worker]
    E --> F[Resample + spectral features]
    F --> G[TS or WASM sparse NNLS]
    H[(IndexedDB guitar profiles)] --> G
    G --> I[Position decoding + note tracker]
    I --> J[Detector event bus]
    I --> K[Debug frame stream]
    K --> L[Playground UI + export]
    J --> M[Future gameplay adapter]
    F --> N[Calibration feature extractor]
    N --> H
```

Suggested logical modules (adapt paths to repository conventions):

```text
src/features/audio-detection/
  capture/             # shared audio source and sample clock
  engines/basic-pitch/  # existing adapter, retained
  engines/nnls/         # worker, feature pipeline, solver, decoder, tracker
  calibration/         # guided acquisition, QA, dictionary builder
  profiles/            # IndexedDB repository, versioned import/export
  debug/               # recorder, offline runner, trace export, playback clock
  shared/              # types, detector interface, configuration
wasm/nnls/             # reproducible Rust/WASM build and tests
```

Create a development route such as `/dev/detector/nnls`; keep it out of normal lesson navigation until ready. All audio, calibration features and inference remain local by default. Do not place FFT, solver, or IndexedDB operations in the audio callback. Avoid React state updates at audio-frame frequency; throttle render updates and use canvas/PixiJS if useful.

## 3. Audio and timing

- Use `getUserMedia` with the chosen input device; request `echoCancellation: false`, `noiseSuppression: false`, `autoGainControl: false`. Check actual track settings and warn if processing cannot be disabled. Provide a channel selector for stereo interfaces rather than blindly mixing channels (one may be silent or contain unrelated audio).
- Capture Float32 PCM at the actual `AudioContext.sampleRate`. Share via a ring buffer using SharedArrayBuffer when cross-origin isolated; otherwise transfer pooled PCM chunks through MessagePort. Preserve capture sample indices, sequence IDs and gap markers. Keep audio capture independent of inference load.
- Resample continuously with an anti-aliasing filter to a fixed 22,050 Hz feature rate. Preserve source sample-to-analysis-time mapping and account for filter delay. Apply the identical preprocessing to calibration, live and offline audio. No per-frame gain normalisation that erases activation strength.
- Use a two-second or larger ring buffer. The worker consumes sequential overlapping windows at hop cadence. If overloaded, skip stale analysis windows, mark gaps and avoid emitting fabricated note-offs; reset/reacquire tracker state after significant discontinuities. Never silently treat skipped frames as consecutive observations.
- Use sample-derived timestamps for event onsets/offsets, not `Date.now()` or worker receipt time. Track analysis window start/end, estimated onset and emission time separately. Record source/device latency separately; do not equate algorithmic latency with acoustic-to-UI latency.
- Use a secure context, permission/device-loss handling, clean lifecycle teardown, and explicit recording duration/memory limits. Recommend headphones for microphone exercises with backing playback.

### Initial analysis configuration (tunable, not validated)

| Parameter | Initial value |
|---|---|
| Analysis rate | 22,050 Hz |
| FFT/window | 4,096 samples, Hann, causal trailing window (~186 ms) |
| Hop | 512 samples (~23.2 ms) |
| FFT bins | 2,049 real FFT bins; initial usable band 40 Hz–8 kHz, extend for lower custom tunings |
| Optional comparison windows | 2,048 / 8,192 samples (~93 / 372 ms) |
| Fast onset analysis | 512–1,024 sample spectral flux / energy transient detector |
| Debug UI refresh | 10–15 Hz, independent of solver rate |
| Maximum active positions | 6 (one per string for stable-note mode) |

Low E2 and its adjacent semitone are only ~4.9 Hz apart, comparable to the baseline FFT bin spacing (~5.38 Hz); harmonics and temporal evidence are essential. Zero-padding improves spectral interpolation, not true resolving power. Evaluate low notes, alternate tunings and latency before locking FFT settings. Changing analysis rate, window, bin weights or representation invalidates incompatible templates; rebuild from retained calibration audio or require recalibration. Hop size can change without rebuilding if features remain identical.

## 4. Guitar profiles and calibration

### 4.1 Profile identity

Use explicit guitar names and configurations (instrument type, tuning, maximum fret per string, pickup selector/tone controls or mic placement, input device/channel). A device ID may change and must not be the sole profile identity. Capo, tuning, pickup, gain or microphone changes must be handled explicitly; v1 does not assume templates transfer reliably between configurations. Allow creation, duplication, renaming, deletion, import/export, and selecting a profile before a session.

For standard tuning use MIDI `[40,45,50,55,59,64]` in string order 6→1. Store actual tuning in the profile, optionally reference A4 Hz and measured open-string cents. Nominal MIDI pitch is `openMidi[string] + fret`; measured frequency is a separate field. A 21-fret guitar (the initial Strat profile) has 132 positions and 396 accepted plucks; a 22-fret guitar has 138 and 414, and a 24-fret guitar has 150 and 450 respectively. This is a substantial one-time workflow, not a session prerequisite.

### 4.2 Full calibration wizard

1. Select instrument/input, configure tuning and fret count (initial Strat default: 21). Derive dictionary dimensions, calibration progress, heatmap columns and valid positions from the profile rather than hardcoding a fret count. Show input meter, clipping indicator, device channel, silence capture (1–2 seconds) and tuning check for all open strings. Guide the user to mute other strings and avoid bends/vibrato.
2. Present a fretboard/grid; allow string-by-string progression, pause/resume, skipped cells marked incomplete, retake individual plucks or positions. For each position request soft, normal and hard plucks with a short quiet gap, capture attack plus sustain (initially ~0.7–1.2 seconds per pluck), and store accepted samples/features. Explain that exact soft/hard amplitudes are guidance, not absolute gain targets.
3. Detect onset using energy/flux, verify the expected pitch within a configurable cents tolerance (e.g. ±35 cents on sustained region); inspect clipping, RMS/SNR, usable sustain, secondary pitch evidence and multiple attacks. Use independent monophonic pitch estimation (e.g. YIN) plus quality rules, not the incomplete dictionary as the sole verifier. Retry on poor quality; allow user confirmation with a quality flag for ambiguous captures. Pitch verification cannot prove the instructed string was actually played; the user-supplied position is the label.
4. Extract multiple attack and sustain frames per pluck using the runtime feature transform. Build robust aggregate templates by phase and intensity (start with two templates per position: attack and sustain, retain intensity variation for evaluation). Use median or trimmed mean of aligned accepted spectral frames; do not include pre-onset silence or mixed-transition frames. Keep template metadata, variation and quality statistics. Optionally store raw calibration clips locally for rebuilding; warn about storage and provide deletion controls.
5. Validate coverage and show a summary of missing/poor-quality cells. Permit draft saving, but only allow strict full-board detection on a complete compatible profile; partial profiles may be explored in debug mode with prominent missing-position warnings.
6. Offer a separate validation round of random held-out notes, particularly identical pitches on different strings, and representative chords. Do not evaluate using the same recordings that built the dictionary. Show confusion pairs and permit targeted recapture.

### 4.3 Per-session refresh (skip supported)

Reuse the existing open-string flow: capture silence, then each of six open strings, estimate tuning drift, noise floor, gain/headroom and spectral similarity to the saved profile. Record actual device settings. A skipped refresh uses stored parameters and is visibly flagged. Incompatible tuning, missing profiles or feature-version mismatches cannot be bypassed for strict mode simply by skipping refresh.

Initially update session-level noise/gain and tuning tolerance only; retain immutable original dictionary templates. Never silently replace the full profile with six new open-string recordings or assume an open-string spectral shift applies to every fret. If pickup/mic/tuning changes substantially, suggest the correct profile, targeted recapture or full recalibration. If testing supports frequency-axis alignment for small tuning shifts, introduce it as a separate opt-in feature and validate fretted intonation. Session adjustments are reversible; require confirmation to persist long-term changes.

## 5. Mathematical model and feature pipeline

### 5.1 Fixed dictionary (supervised NMF / sparse NNLS)

Use a fixed nonnegative dictionary, not unsupervised factorisation of incoming audio. Let `v_t` be a nonnegative spectrum with F bins, `W` an F×K dictionary and `h_t` its K nonnegative coefficients. Each column maps to an explicit string/fret and template variant; multiple columns can map to one position.

```text
v_t ≈ W h_t
h_t = argmin_(h >= 0)  0.5 ||D(v_t - W h)||² + λ ||h||₁
```

`D` is a fixed diagonal bin-weighting matrix for the profile; start with identity as reference, then evaluate fixed noise/frequency weighting. This is convex for fixed W/D and lambda. The L1 term encourages sparse explanations; lambda=0 gives standard NNLS. Fit all calibrated positions (no chart-dependent filtering); otherwise wrong-string performances or unexpected notes may be forced into expected candidates.

Start with a linear magnitude STFT (not dB/log magnitudes), subtract a fixed or session-derived noise-floor estimate with nonnegative clipping if enabled, and compare against power spectra as an experimental feature variant. Magnitudes of mixed signals are not exactly additive due to phase interference; power additivity is also approximate for coherent components. The model is a practical spectral approximation, not exact waveform source separation. Evaluate unisons and harmonic overlaps explicitly.

For each template, use the same feature transform and L2-normalise the weighted column; keep its original norm for diagnostics/reconstruction. Define `A = D W` with normalised columns and `b = D v`; solve in weighted feature space with consistent scaling. Keep physical reconstruction templates `W` scaled correspondingly (or undo weighting explicitly). Do not normalise each observation independently without restoring its scale. Avoid near-zero dictionary columns and record highly correlated template pairs.

### 5.2 Solver design (TS + WASM)

Implement a deterministic TypeScript reference solver and equivalent Rust/WASM production candidate from the start. Use cyclic coordinate descent with precomputed Gram matrix `G = AᵀA`, projection `q = Aᵀb`, and nonnegative soft-threshold updates:

```text
h_i ← max(0, h_i + (q_i - λ - (G h)_i) / G_ii)
```

Maintain `G h` incrementally when a coefficient changes. Guard near-zero diagonal entries. Warm-start from the preceding contiguous frame; reset on silence, gaps, profile/config changes or seek. Cache dictionary, Gram matrix, work buffers and memory in worker/WASM; avoid per-frame allocations and repeated JS/WASM copies. Single-threaded WASM must work without SharedArrayBuffer; SIMD is optional, feature-detect and provide scalar fallback. Use a pinned, documented build toolchain (e.g. Rust + wasm-bindgen), reproducible build and Next.js static asset loading. Keep TS fallback for unsupported WASM or debugging.

Expose `lambdaAbs` and a scale-relative option `lambda = alpha * max(q)` (constant per frame, with silence gate; start `alpha=0.02`, experimental). Provide max sweeps (initial 30), convergence tolerance (initial relative projected/KKT residual 1e-3 with epsilon guards), and an iteration/time budget. Report objective, iterations, convergence status and solve time. Use a scaled KKT check: active coefficients require near-zero `G h - q + λ`; inactive coefficients require nonnegative gradient up to tolerance. Reject NaN/Infinity. Early/budget-limited solutions are provisional, not automatically high confidence. Evaluate FISTA or active-set methods only if reference solver benchmarks justify them.

The initial 21-fret Strat with two templates per position gives K=264. A 24-fret guitar with two templates per position gives K=300; the Gram matrix is ~0.36 MB in Float32 and 30 dense sweeps can be nontrivial at ~43 frames/s. Profile before increasing variants. Start with a full-dictionary solve; any candidate pruning optimisation must be recall-tested against wrong notes/unisons. Optional fixed-candidate debiasing (lambda=0) after support selection is an experiment, not baseline behaviour.

### 5.3 Position decoding, confidence and rejection

- Aggregate coefficients across variants belonging to the same position (sum with consistent template scaling). Report all raw activations separately from selected positions. Coefficients are strength estimates, not probabilities.
- Calculate evidence from absolute and relative activation, calibrated noise/leakage thresholds, local template fit, overall residual `||b-Ah||/(||b||+eps)` and alternative position scores. For close candidates, compare residual/objective after excluding a candidate and refitting its plausible alternatives. Distinguish same-pitch candidates and allow legitimate unisons across strings.
- Enforce one position per string only in the decoder, not by greedily forcing a high-scoring position in every row. Allow a silent/unknown state. When competing frets are close or strum transitions overlap, defer or refit a constrained candidate subset; report rejected candidates and reason. Cap selected positions at six, never force six notes.
- Start with a documented heuristic match score [0,1], derived from strength, fit and competing-position margin, with separate pitch/position uncertainty. Mark `scoreKind: 'heuristic'`; only call it a probability if calibrated on independent labelled examples (e.g. reliability plots and calibration error). Tune thresholds on validation data, not test data.
- If residual is high, gain/SNR insufficient, solver unconverged or the same pitch has near-equivalent positions, abstain or emit provisional/unverified result; never use the expected lesson position as evidence of correctness. A strong whole-spectrum match alone cannot prove the string.

## 6. Temporal tracking and event contract

Track by `(string, fret)` rather than MIDI pitch so unisons do not collapse. Use hysteresis (separate enter/exit thresholds), consecutive contiguous-frame confirmation (initially 2 on / 3 off), onset association and re-attack detection to separate repeated notes at the same position. Derive onset from transient detector and backdate when justified; preserve raw frame interval and estimated time. Maintain provisional vs confirmed states. Use a configurable strum aggregation window (initially 80–150 ms, measured from first onset); retain per-string timing and do not require perfect simultaneity. Handle sustained previous notes and strum tails without repeatedly re-emitting note_on. A score-informed matcher may later compare the observed events to a chart, but detection remains chart-agnostic.

Adapt to the existing Basic Pitch event API without breaking existing listeners. Suggested additive types (string 1 = highest in standard tuning):

```ts
type Position = { string: number; fret: number; pitchMidi: number };
type PositionEvidence = Position & {
  activation: number;
  matchScore: number;          // heuristic, not probability
  state: 'candidate' | 'confirmed' | 'ambiguous' | 'rejected';
  reason?: string;
};
interface DetectedNote {
  id: string;
  pitchMidi: number;
  startMs: number;
  endMs?: number;
  source: 'basicpitch' | 'nnls';
  position?: Position;         // only if verified
  alternatives?: PositionEvidence[];
  positionStatus: 'verified' | 'unverified' | 'unsupported';
  amplitude?: number;
  matchScore?: number;
  scoreKind?: 'heuristic' | 'calibrated';
  centsDeviation?: number;     // omit until independently estimated
  emittedAtMs: number;        // monotonic clock mapped to audio timeline
}
```

Retain `init/start/stop/setConfig/on` conventions; add engine selection and `loadProfile`, `analyzeBuffer`/offline session APIs as appropriate. `note_on`, `note_off`, telemetry and state must support both engines. Keep event IDs stable; an uncertain pitch-only event must not be duplicated when later resolved to a position (use an update event). Future adapters should treat confidently wrong string/fret as incorrect, correct verified position as correct, and ambiguous position as unverified/retry, not automatically correct or incorrect. Techniques such as bends/slide require future continuous-pitch and position-transition metadata; do not infer them from nearest-template flicker.

## 7. Profile persistence and compatibility

Use IndexedDB through the repository's existing abstraction or a small typed wrapper. Separate profile metadata, per-position calibration records, compiled dictionary blobs, optional raw recordings and debug sessions. Store numeric arrays as typed arrays/ArrayBuffers rather than expanding every value into JSON; make writes transactional and checkpoint each accepted pluck. Use UUIDs, schema versions, created/updated timestamps and a feature compatibility fingerprint (sample rate, window, representation, frequency bins, weighting, normalisation, preprocessing version). Dictionary generation must be deterministic and should run off the UI thread.

Suggested profile schema:

```ts
interface GuitarProfile {
  id: string;
  name: string;
  schemaVersion: number;
  instrumentType: 'acoustic' | 'electric';
  strings: { string: number; openMidi: number; maxFret: number }[];
  referenceA4Hz: number;
  input: { deviceId?: string; channel: number; description?: string };
  setup: { pickup?: string; tone?: string; micPlacement?: string };
  featureFingerprint: string;
  dictionaryId?: string;
  status: 'draft' | 'ready' | 'incompatible';
  createdAt: string;
  updatedAt: string;
}
```

Each position record references accepted plucks, quality metrics, template variants and optional audio; each compiled dictionary includes dimensions, column-to-position mapping, scales, weights, noise metadata and feature version. Quick refresh creates a separate session record; it does not mutate the underlying profile by default.

Export a versioned JSON manifest and dictionary arrays (compact encoded binary or a validated JSON representation); raw calibration audio is optional and explicitly selected. Validate schema, shapes, finite values, nonnegativity, tuning bounds and file size before importing. Offer rename/duplicate rather than silently overwriting. Handle quota exhaustion, unavailable storage, old schemas and browser storage eviction. Request persistent storage if supported, but provide export as the reliable user-controlled backup. No upload or telemetry containing audio without explicit future consent.

## 8. Detector playground

### 8.1 Layout and interactions

```text
[Profile ▼] [Calibrate] [Refresh] [Skip refresh]  [TS / WASM] [Basic Pitch]
[Live input ▼] [Start] [Stop] [Record] [Import WAV] [Replay] [Export]
┌──────────────── Waveform + timeline + analysis window ────────────────┐
│     play / pause / scrub / previous frame / next frame / zoom          │
└───────────────────────────────────────────────────────────────────────┘
┌──────────── String/fret heatmap ─────────────┐ ┌── Detections ────────┐
│ e  0  1  2  3 ... 21                        │ │ pitch/string/fret   │
│ B  ...                                      │ │ activation / score  │
│ G  ...       selected / ambiguous / rejected│ │ margin / state      │
│ D  ...                                      │ │ onset / duration    │
│ A  ...                                      │ │ alternate positions │
│ E  ...                                      │ │ rejection reason    │
└─────────────────────────────────────────────┘ └─────────────────────┘
[Observed vs reconstructed spectrum] [Signed / absolute residual]
[Activation timeline] [Solver diagnostics] [Parameters] [Ground truth]
```

- **Live:** capture selected channel, display waveform, signal level, clipping and current frame. Start/stop without losing the selected profile; record a bounded clip for local inspection.
- **Offline:** import PCM WAV, decode/resample through the same feature path. Process the entire file sequentially with deterministic settings; cache or stream trace results. Playback cursor selects the nearest analysis frame; scrubbing/stepping inspects cached results rather than changing solver warm-start history. Reanalyse from start when parameters change, or explicitly checkpoint solver/tracker state if implementing partial reruns. Imported recordings are not required to contain only the expected notes.
- **Heatmap:** six rows, configurable fret columns, open/muted distinction; absolute activation and relative activation display modes with a fixed scale across the recording (no misleading per-frame auto-normalisation by default). Toggle raw vs filtered view; highlight confirmed, ambiguous and rejected cells with text/outline as well as colour. Click cell for template variants, raw scores, alternatives, fit and temporal history. Mark missing calibration cells distinctly.
- **Text view:** MIDI/note name, string, fret, activation, match score, uncertainty margin, detection state and rejection reason. Include all candidates above an inspection threshold, not only accepted detections. Display pitch-only hypotheses separately when string is unresolved. Scores are heuristic until calibrated.
- **Spectra:** overlay measured and reconstructed linear magnitude or dB display with explicit units; show positive and negative residual separately or signed residual, harmonic markers and selected template contributions. Display objective/residual in weighted feature space separately from the unweighted plot. Ensure dB is presentation only.
- **Comparison:** run TS vs WASM against the same recording and configuration; report activation differences, event differences and timings. Basic Pitch comparison shows pitch-only results without pretending to provide string predictions. Support side-by-side parameter runs on the same audio sample and freeze a selected frame for inspection.
- **Settings:** FFT/window, hop, frequency band, noise gate, lambda mode/value, solver tolerances/budget, template variant selection, activation thresholds, competing-candidate margin, hysteresis and strum interval. Separate feature changes (require rebuild) from runtime changes. Provide reset to baseline and save experiment configuration. Do not hot-switch incompatible profiles during a running session without reset.
- **Telemetry:** feature/solver/decoder times, frame rate, dropped frames, queue depth, residual, iterations, convergence, backend, profile ID/fingerprint and browser/device metadata. Keep UI draw time separate from inference time. Limit trace size and render large heatmaps/timelines efficiently.

### 8.2 Trace and export contract

Store recording/sample metadata, immutable config snapshot, dictionary/profile hash and per-frame arrays. Suggested minimal record:

```ts
interface AnalysisFrame {
  frameIndex: number;
  startSample: number;
  endSample: number;
  timeMs: number;              // analysis-frame endpoint
  observed: Float32Array;
  reconstructed: Float32Array;
  activations: Float32Array;   // template-column order in manifest
  positions: PositionEvidence[];
  relativeResidual: number;
  objective: number;
  iterations: number;
  converged: boolean;
  featureMs: number;
  solverMs: number;
  decodeMs: number;
  gapBefore: boolean;
}
```

Use a compact worker transport, transferable buffers and optional spectrum capture for live traces. Export JSON with manifest, annotations, frame timing, activation matrices, scores and events; CSV in long form (frame/time/string/fret/activation/score/state/expected label) plus separate frame/telemetry CSV. Optional WAV export is explicit. Bound file size, allow selecting a time range, and ensure exports are reproducible from the same input/profile/settings. No need to retain every live spectrum indefinitely.

## 9. Benchmarking and test plan

### Unit and numerical tests

- Validate tuning-to-MIDI mapping, string numbering, frequency conversion, full-board coverage, template dimensions and ordering.
- FFT/resampling tests using known sinusoids, low guitar pitches, sample-rate variations (44.1/48 kHz), noise and clipping.
- Solver tests using synthetic nonnegative matrices with known coefficients, rank-deficient/duplicate columns, zero input, near-zero columns, lambda=0 and sparse lambda, ill-conditioned dictionaries and iteration limits. Compare objectives and reconstructed spectra to an independent SciPy NNLS reference for lambda=0; use an independent convex optimiser or augmented test formulation for lambda>0. Coefficients need not be identical for nonunique solutions. Validate TS/WASM parity on deterministic fixtures (relative reconstruction/objective tolerance initially 1e-4 where numerically appropriate, label borderline activations separately).
- Profile round-trip, compatibility, draft resume, invalid import, storage failure, refresh/skip, device changes and missing-cell handling.
- Timing/tracker tests for repeated notes, same-pitch unisons, one note per string, strums, decay, gaps, seeks, silence and config reset. Verify event deduplication and no note-offs invented from dropped frames.

### Ground-truth recordings

Create a local fixture/annotation format with explicit string/fret labels and sample-aligned onsets/offsets (manual verification as needed). Keep calibration, development/validation and final held-out tests separate by pluck/take; when assessing generalisation, also split by instrument and input chain. Do not use the same frames in calibration and test. Include:

| Test class | Required examples |
|---|---|
| Single notes | All calibrated positions; multiple picking strengths and positions |
| Same-pitch confusions | Every accessible duplicate-pitch pair; correct pitch on deliberately wrong string |
| Chords | Open, barre, inversions, power chords, 2–6 strings, up/down strums |
| Wrong performances | Missing, extra, wrong-fret and wrong-string notes; unintended ringing |
| Unisons / octaves | Simultaneous duplicate pitch on two strings; overlapping harmonics |
| Repetitions | Short notes, repeated same position, chord changes and muted attacks |
| Input variation | Clean DI/iRig, clean acoustic mic, different gains/pickups, reasonable noise/playback leakage |
| Out of scope | Bends, vibrato, slides, distortion and unexpected instruments: inspect abstention rather than claim support |

Use real chord recordings rather than relying solely on sums of isolated WAVs. Synthetic mixtures are useful deterministic tests but do not reproduce coupled strings, guitar resonance or all real playing variations. Include profile refresh vs skip comparisons and held-out plucks at changed input gain. Record test fixture provenance and obtain consent for any shared recordings.

### Metrics and initial target gates

These are provisional engineering goals, not expected or demonstrated accuracy. Report counts and stratify by instrument/input, pitch, string/fret, polyphony and same-pitch cases. Use independently labelled event matching with explicit onset tolerance (initially ±50 ms), and report both pitch-only and position-level metrics. Count duplicate MIDI pitches as multiple positions for string scoring; for pitch scoring, define and document whether duplicate pitch instances are collapsed.

| Metric | Initial goal |
|---|---|
| Pitch F1 (single / polyphonic) | ≥ 0.98 / ≥ 0.95 |
| String/fret F1 (all notes, abstentions count as misses) | ≥ 0.90 |
| Exact chord voicing accuracy (all expected positions, no extras) | ≥ 0.90 |
| Same-pitch wrong-string false acceptance | ≤ 0.02 of deliberate wrong-string trials |
| Verified-position precision | ≥ 0.98; also report verification coverage/recall |
| Verified-position coverage | ≥ 0.90 of ground-truth events; prevents trivial abstention |
| Silence | ≤ 1 false note-on per minute of labelled silence |
| Duplicate note-on | < 5% of sustained-note trials |
| End-to-end processing | p95 feature+solve+decode ≤ one hop (~23 ms) on reference device |
| Confirmed detection latency | p50 ≤ 150 ms; p95 ≤ 300 ms, measured on actual target hardware |
| Stability | No capture glitches in 5-minute live run; bounded queues and memory |

Measure per-note latency relative to annotated acoustic/capture onset; separately measure chord decision latency from first and last strummed note. Include audio input buffering and UI event delivery in end-to-end measurement where instrumentation permits. Do not promise these targets on all devices. Record browser, CPU, sample rate, FFT config, actual profile and solver backend; report p50/p95/p99 and iteration-limit hit rates. Test at least a desktop browser and a lower-powered target device before gameplay rollout. If gates fail, report failures and confusion matrices; do not relax strict scoring without explicit product approval.

## 10. Implementation milestones and acceptance

| Milestone | Deliverables | Completion gate |
|---|---|---|
| M0 — Repository audit | Current capture/detector interfaces, route conventions, worker/build tooling, profile flow | Document integration changes; no Basic Pitch regression |
| M1 — Shared features and numerical baseline | Audio adapters, worker, streaming STFT, TS and WASM NNLS, parity fixtures | Synthetic NNLS tests pass; live/offline features agree; both backends selectable |
| M2 — Calibration and profiles | Guided full-board wizard, QA, dictionary builder, IndexedDB, refresh/skip, import/export | Complete 21/22/24-fret profiles persist and reload; no positions above the configured per-string maximum are generated; partial/incompatible state handled |
| M3 — Playground and trace | Live/record/import, replay/scrub, heatmaps, spectra, candidates, settings and export | Reproduce frame-level output from a saved profile/config/recording; compare backend runs |
| M4 — Decoder and validation | Temporal tracking, ambiguity/rejection, labelled corpus, accuracy/latency reports | Publish benchmark results and failure modes against Section 9 gates |
| M5 — Gameplay adapter (conditional) | Existing event interface extension and strict position scoring adapter | Only enable verified-position scoring after validation; preserve Basic Pitch option |

Suggested order: build one vertical slice (calibrate a few test positions → solve → inspect heatmap) during M1/M2, but deliver full-board calibration before declaring the detector complete. Use feature flags for the experimental engine. Treat profiling and accuracy as first-class deliverables, not optional cleanup.

## 11. Known limitations and future work

- Mono input cannot always identify the originating string, particularly same-pitch unisons or nearly identical spectral templates. Report ambiguity rather than overclaiming; a hexaphonic pickup would be a separate hardware option, not a v1 requirement.
- Full calibration is time-consuming. Record actual completion time and retake rates; later benchmark sparse/progressive calibration against the full dictionary before reducing coverage.
- A profile is sensitive to pickup selection, tone, gain, strings, picking position, mic placement, and tuning. Refresh may identify a mismatch but cannot repair arbitrary timbral changes from open strings alone.
- Overlapping harmonic spectra and phase interference can defeat linear decomposition. Compare alternative window sizes, feature representations, weighting, dictionary variants and regularisation on held-out examples.
- Future techniques: continuous cents tracking independent of discrete fret labels, bend/vibrato-aware template families, slide and legato transition models, articulation/onset metadata and possible ML/NNLS fusion. Keep this separate from v1 correctness claims.
- WASM is a performance option, not an accuracy improvement. Measure actual browser costs including copies and initialisation; retain TS fallback and numerical reference.

## 12. References and design decisions

Existing project source: `Custom Guitar Learning App.txt` — Basic Pitch real-time detection spec. Inherit capture/worker separation, sample clock, event lifecycle and backpressure principles; NNLS uses independent feature windows, position-level tracking and profiles. The current repository and target hardware have not been inspected or benchmarked as part of this plan.

External implementation references:

- [MDN: AudioWorklet](https://developer.mozilla.org/en-US/docs/Web/API/AudioWorklet) — audio-thread isolation and messaging.
- [MDN: MediaTrackConstraints](https://developer.mozilla.org/en-US/docs/Web/API/MediaTrackConstraints) — input processing and device constraints.
- [Constrained non-negative sparse coding using learnt instrument templates for realtime music transcription](https://www.sciencedirect.com/science/article/abs/pii/S0952197613000523) — background on fixed-template sparse transcription.

Decisions proposed rather than explicitly specified: Rust/wasm-bindgen for WASM, coordinate descent, linear-magnitude STFT, baseline rate/window/hop, two templates per position, refresh mismatch thresholds, heuristic confidence, development route and numerical/performance acceptance targets. All should be verified experimentally; adapt repository paths and implementation details without changing confirmed product requirements.
