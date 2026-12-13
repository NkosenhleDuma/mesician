# NNLS Guitar Detector — Implementation Docs

This folder holds the step-by-step implementation plans for Mesician's **calibrated polyphonic guitar detector**. It's a browser-only engine that estimates which **string/fret positions** are sounding by solving a sparse non-negative least squares (NNLS) problem against a user-calibrated spectral dictionary. It also contains a standalone fix for an Android audio start-up bug (Phase 0).

- Product requirements and target accuracy gates: [requirements_draft.md](requirements_draft.md). These phase docs override the draft wherever they conflict.
- Scope: Phase 0 + milestones M0–M4. **No gameplay integration**: the existing practice and exercise scoring keeps using Basic Pitch. The draft's M5 (gameplay adapter) is out of scope.

## How to use these docs

1. Work **one phase doc at a time**, following the dependency graph below. Each doc stands on its own. You should not need chat history or other plans.
2. Inside a doc, do the todos **in order**. Each todo has a stable ID (for example `M1A-05`), the files to touch, steps, a **Done when** check and the tests to add.
3. Tick the checkbox (`- [x]`) when a todo meets its Done-when check. Update the doc's `Status:` line (`Not started` → `In progress` → `Done`) and the status board below.
4. If implementation forces a design change, **edit the doc** (and any later docs that depend on the changed API) in the same commit. The **Handoff** section of each doc is the contract later phases rely on.
5. Run the verification commands at the end of every todo that touches code.

### Todo ID conventions

| Prefix | Doc |
| --- | --- |
| `P0-xx` | [phase0_implementation_plan.md](phase0_implementation_plan.md) |
| `M0-xx` | [m0_implementation_plan.md](m0_implementation_plan.md) |
| `M1A-xx` | [m1a_implementation_plan.md](m1a_implementation_plan.md) |
| `M1B-xx` | [m1b_implementation_plan.md](m1b_implementation_plan.md) |
| `M2A-xx` | [m2a_implementation_plan.md](m2a_implementation_plan.md) |
| `M2B-xx` | [m2b_implementation_plan.md](m2b_implementation_plan.md) |
| `M3A-xx` | [m3a_implementation_plan.md](m3a_implementation_plan.md) |
| `M3B-xx` | [m3b_implementation_plan.md](m3b_implementation_plan.md) |
| `M4-xx` | [m4_implementation_plan.md](m4_implementation_plan.md) |

## Status board

| Phase | Doc | Status |
| --- | --- | --- |
| Phase 0 — Android note-game hang | [phase0](phase0_implementation_plan.md) | Not started |
| M0 — Foundation | [m0](m0_implementation_plan.md) | Not started |
| M1A — Capture, DSP, worker | [m1a](m1a_implementation_plan.md) | Not started |
| M1B — Solvers (TS + WASM) | [m1b](m1b_implementation_plan.md) | Not started |
| M2A — Profiles + calibration back end | [m2a](m2a_implementation_plan.md) | Not started |
| M2B — Calibration wizard UI + refresh | [m2b](m2b_implementation_plan.md) | Not started |
| M3A — Engine, decoder, tracker, detector API | [m3a](m3a_implementation_plan.md) | Not started |
| M3B — Playground UI + export | [m3b](m3b_implementation_plan.md) | Not started |
| M4 — Validation + benchmarks | [m4](m4_implementation_plan.md) | Not started |

## Phase dependency graph

```mermaid
flowchart LR
    P0[phase0 Android fix] --> M1A
    M0[m0 foundation] --> M1A[m1a capture + DSP + worker]
    M1A --> M1B[m1b solvers TS + WASM]
    M1B --> M2A[m2a profiles + calibration backend]
    M2A --> M2B[m2b wizard UI + refresh]
    M1B --> M3A[m3a engine + decoder + tracker]
    M2A --> M3A
    M3A --> M3B[m3b playground + export]
    M2B --> M4[m4 validation + benchmarks]
    M3B --> M4
```

- Phase 0 has no dependencies and can ship immediately. M1A reuses the `src/lib/audio/open-audio-input.ts` helper created in Phase 0. If Phase 0 hasn't been done, M1A creates the helper itself, following the spec in the Phase 0 doc.
- M2B and M3A can proceed in parallel once M2A is done.

## Audit findings and decisions (apply to every phase)

The requirements draft was written without looking at the repository. An audit (December 2026) found the following. These decisions are binding:

1. **Paths.** The repo uses `src/lib/*` (logic) and `src/components/*` (UI), not `src/features/*`. New detector logic goes in `src/lib/audio-detection/`, new UI in `src/components/nnls-playground/`, and new routes under `src/app/dev/detector/nnls/`.
2. **No detector event bus exists.** `BasicPitchDetector` ([src/lib/detection/basic-pitch-detector.ts](../../src/lib/detection/basic-pitch-detector.ts)) is a polled object (`snapshotActiveNotes()`, `midisEvidenceAt()`), driven by a `setInterval`. The `init/start/stop/setConfig/on` detector interface is **created new** in M3A. It isn't "retained".
3. **Existing capture is not suitable for NNLS.** [public/worklets/audio-capture-processor.js](../../public/worklets/audio-capture-processor.js) runs a 2048-point onset FFT inside the audio thread and applies a ~75 Hz one-pole high-pass, which attenuates low E2 (82.4 Hz). [src/lib/audio/audio-capture-worklet.ts](../../src/lib/audio/audio-capture-worklet.ts) puts a 3× pre-amp (`DEFAULT_PREAMP_GAIN`) in front of it, and consumers pull audio via `requestPcmTail()` polling. NNLS gets a **separate** worklet (`public/worklets/pcm-stream-processor.js`), so Basic Pitch flows don't regress. **Do not modify `audio-capture-processor.js`.**
4. **No SharedArrayBuffer.** The app sends no COOP/COEP headers, and adding them would break the remote soundfonts loaded by `smplr`. Audio goes **worklet → worker over a transferred `MessagePort`**, with transferred (pooled) chunk buffers.
5. **No worker-side resampler.** [src/lib/detection/pitch-resample.ts](../../src/lib/detection/pitch-resample.ts) uses `OfflineAudioContext`, which only exists on the main thread. A streaming polyphase resampler is written in M1A.
6. **No IndexedDB, device or channel selection.** Calibration data lives in `localStorage` ([src/lib/calibration/storage.ts](../../src/lib/calibration/storage.ts)). Nothing calls `enumerateDevices` or uses `deviceId`. M1A adds device and channel selection. M2A adds IndexedDB through the `idb` package.
7. **Existing open-string calibration is coupled to charts.** [src/components/practice/StringCalibrationFlow.tsx](../../src/components/practice/StringCalibrationFlow.tsx) is built on the chart highway. NNLS reuses only the YIN pitch code ([src/lib/tuner/continuous-pitch.ts](../../src/lib/tuner/continuous-pitch.ts)) and the tuning presets ([src/lib/tuner/tuning-presets.ts](../../src/lib/tuner/tuning-presets.ts)).
8. **No test framework.** M0 adds Vitest.
9. **WASM toolchain.** Rust 1.87 is installed on the dev machine, but neither the `wasm32-unknown-unknown` target nor `wasm-pack` is, and the [Dockerfile](../../Dockerfile) has no Rust stage. Decisions: a raw `extern "C"` ABI (no wasm-bindgen), a pinned toolchain, and the built `.wasm` files **committed** under `public/wasm/`, with a hash check script. WASM ships **from the first release**, because the primary target is mobile.
10. **Missing spec.** The draft references a "Custom Guitar Learning App.txt" Basic Pitch spec that isn't in the repo. Use [BASIC_PITCH_IMPLEMENTATION.md](../../BASIC_PITCH_IMPLEMENTATION.md) and the code instead.
11. **Mobile-first.** The primary device is an **Android phone (Chrome, or installed as a PWA) with an iRig USB interface**. The calibration wizard and live view must work in landscape with the player's hands busy (captures auto-advance). Deep debug views are responsive but best on desktop. Profile export/import lets you inspect a phone calibration on desktop.
12. **Deployment.** Production is served over HTTPS through a Cloudflare tunnel ([k8s/mesician/values.yaml](../../k8s/mesician/values.yaml)), so secure-context APIs (getUserMedia, AudioWorklet) are available. Local LAN testing over plain `http://<ip>` is **not** a secure context.
13. **Validation round moves to M4.** It needs the decoder and tracker from M3A.

## Target architecture

```mermaid
flowchart TD
    MicIrig[Mic or iRig] --> OpenInput[openAudioInput helper]
    WavFile[Imported WAV] --> WavDecode[WAV decoder]
    OpenInput --> StreamWorklet[pcm-stream-processor worklet]
    StreamWorklet -->|"MessagePort, transferred chunks"| DetWorker[nnls.worker]
    WavDecode -->|"same pcm messages"| DetWorker
    DetWorker --> Resampler[Polyphase resampler to 22050]
    Resampler --> Stft[STFT 4096 / hop 512 + onset flux]
    Stft --> Solver["NNLS solver (WASM SIMD, WASM scalar, TS)"]
    IdbProfiles[(IndexedDB profiles + dictionaries)] --> Solver
    Solver --> Decoder[Position decoder]
    Decoder --> Tracker[Tracker + events]
    Tracker --> DetectorApi[PitchDetectorEngine events]
    Tracker --> TraceRing[Frame trace ring]
    TraceRing --> Playground[Playground UI at 12 Hz]
    Stft --> CalibMode[Calibration segmenter + template builder]
    CalibMode --> IdbProfiles
```

### Module map (canonical file names; every doc uses these)

| Path | Contents | Phase |
| --- | --- | --- |
| `src/lib/audio/open-audio-input.ts` | `openAudioInput()`, `withTimeout()`, `AudioInputError` | P0 (extended M1A) |
| `src/lib/exercises/note-selection/mono-pitch-fallback.ts` | `MonoPitchFallbackDetector` | P0 |
| `src/components/audio/AudioDiagnostics.tsx` | Diagnostics panel | P0 |
| `src/lib/audio-detection/shared/types.ts` | `Position`, `PositionEvidence`, `DetectorNote`, `AnalysisFrame`, `GuitarProfile`, … | M0 |
| `src/lib/audio-detection/shared/config.ts` | `FeatureConfig`, `SolverConfig`, `DecoderConfig`, `TrackerConfig`, `CalibrationConfig` (zod) + `DEFAULT_*` | M0 |
| `src/lib/audio-detection/shared/tuning.ts` | `positionsForProfile`, `midiAt`, `noteName`, `presetToOpenMidi`, `positionKey` | M0 |
| `src/lib/audio-detection/shared/fingerprint.ts` | `featureFingerprint`, `canonicalFeatureJson`, `featureBinRange`, `fnv1a32` | M0 |
| `src/lib/audio-detection/shared/flags.ts` | `isNnlsPlaygroundEnabled` | M0 |
| `src/lib/audio-detection/capture/pcm-stream-capture.ts` | `PcmStreamCapture`, `ChannelSelect`, `MeterReading` | M1A |
| `src/lib/audio-detection/capture/input-devices.ts` | `listAudioInputs`, `subscribeDeviceChanges`, `rememberInput`, `getRememberedInput`, `resolveRememberedInput` | M1A |
| `src/lib/audio-detection/dsp/{wav,resampler,highpass,fft,stft,features,onset}.ts` | DSP primitives | M1A |
| `src/lib/audio-detection/dsp/frontend.ts` | `FeatureFrontend` (resample → highpass → STFT/onset → features; one code path) | M1A (sample tap added M2A) |
| `src/lib/audio-detection/dsp/__test-utils__/synth.ts` | `synthPluck` test helper | M1A |
| `src/lib/audio-detection/worker/{protocol,nnls.worker,nnls-worker-client}.ts` | Detection worker | M1A (extended M1B–M3B) |
| `src/lib/audio-detection/nnls/{solver-types,solver-ts,solver-wasm,solver-reference-lh}.ts` | Solvers | M1B |
| `src/lib/audio-detection/nnls/__fixtures__/` | SciPy-generated solver fixtures (committed) + `load.ts` | M1B |
| `src/lib/audio-detection/nnls/{engine,decoder,tracker}.ts` | Pipeline | M3A |
| `src/lib/audio-detection/profiles/{db,repository,schema,export,import}.ts` | Persistence | M2A |
| `src/lib/audio-detection/profiles/{status,persistence,rebuild}.ts` | Coverage/status, storage persistence + quota, rebuild from audio | M2A |
| `src/lib/audio-detection/calibration/{segmenter,quality,frames,template-builder,duplicate-pitches,noise}.ts` | Calibration back end | M2A |
| `src/lib/audio-detection/calibration/wizard-state.ts` | Wizard state machine | M2B (validation step M4) |
| `src/lib/audio-detection/calibration/validation-prompts.ts` | Validation-round prompt generator | M4 |
| `src/lib/audio-detection/detector/{detector,emitter,nnls-detector,basic-pitch-adapter}.ts` | Detector API | M3A |
| `src/lib/audio-detection/debug/{trace-store,export-json,export-csv}.ts` | Traces + export | M3B |
| `src/lib/audio-detection/debug/{annotations,auto-labels,metrics}.ts` | Ground truth + metrics | M4 |
| `public/worklets/pcm-stream-processor.js` | Streaming capture worklet | M1A |
| `wasm/nnls/` | Rust crate | M1B |
| `public/wasm/{nnls-simd.wasm,nnls-scalar.wasm,nnls-manifest.json}` | Committed WASM artifacts | M1B |
| `scripts/build-nnls-wasm.sh` | WASM build + `--check` | M1B |
| `scripts/nnls/gen_fixtures.py` | SciPy reference fixtures | M1B |
| `scripts/nnls/benchmark-solver.ts` | Solver perf benchmark | M1B |
| `scripts/nnls/synth-guitar.ts` | Seeded synthetic guitar generator | M3A |
| `scripts/nnls/benchmark.ts` | Corpus accuracy benchmark CLI | M4 |
| `src/app/dev/detector/nnls/page.tsx` (+ `calibrate/`, `refresh/`) | Feature-flagged routes | M0 (filled M2B/M3B) |
| `src/components/nnls-playground/*` | Playground + wizard UI | M1A smoke, M2B, M3B, M4 |

## Shared conventions

- **Feature flag.** `NEXT_PUBLIC_ENABLE_NNLS_PLAYGROUND=1` gates the `/dev/detector/nnls` routes (see M0). Keep it out of `Nav.tsx` until deliberately productised. Documented in `.env.example`.
- **String numbering.** String 1 is the highest-pitched string (high E in standard tuning). String 6 is the lowest. Arrays indexed "by string" use `index = 6 - string` when ordered low→high, or `index = string - 1` when ordered high→low. **Always use the helpers in `shared/tuning.ts`** rather than re-deriving this.
- **Standard tuning** as open MIDI, ordered string 6 → string 1: `[40, 45, 50, 55, 59, 64]` (E2 A2 D3 G3 B3 E4). Nominal pitch of a position is `openMidi(string) + fret`. Positions run from fret 0 (open) to that string's `maxFret`, **never above**. The default is 21 frets (the initial Strat profile), so there are 6 × 22 = 132 positions.
- **Position key**: the string `"<string>:<fret>"`, for example `"6:3"`.
- **Timebase.** All event and frame times derive from **sample indices**, expressed as AudioContext time in milliseconds (`ctxTimeMs`). Never use `Date.now()` or worker receipt time for onsets. `emittedAtMs` (`performance.now()`) is recorded separately for latency measurement.
- **Analysis rate** is fixed at 22 050 Hz. Calibration, live and offline audio all go through the **same** resample → highpass → STFT → feature code path inside the worker.
- **Scores are heuristic.** `matchScore` uses `scoreKind: 'heuristic'` until it is calibrated on labelled data. Never call it a probability.
- **Tunable numbers** in these docs are *initial values, to be tuned in M4*. None of them are validated.

### Default configuration (canonical; defined in M0 `shared/config.ts`)

```ts
DEFAULT_FEATURE_CONFIG = {
  analysisRate: 22050, fftSize: 4096, hop: 512, window: "hann-periodic",
  fMinHz: 40, fMaxHz: 8000, representation: "magnitude", highpassHz: 30,
  noiseSubtract: false, noiseSubtractFactor: 1.0, weighting: "identity", preprocVersion: 1,
};  // => binLo = 8, binHi = 1486, F = 1479
DEFAULT_SOLVER_CONFIG = {
  backend: "auto", lambdaMode: "relative", alpha: 0.02, lambdaAbs: 0,
  maxSweeps: 30, tol: 1e-3, timeBudgetMs: 8, silenceGateFactor: 3,
};
DEFAULT_DECODER_CONFIG = {
  relMin: 0.05, absMinFactor: 2, stringMargin: 0.15, residualMax: 0.6,
  ambiguityDelta: 0.02, maxPositions: 6, relRef: 0.3, marginRef: 0.5, inspectionRel: 0.02,
};
DEFAULT_TRACKER_CONFIG = {
  onFrames: 2, offFrames: 3, enterScore: 0.5, exitScore: 0.3,
  strumWindowMs: 120, reattackRatio: 1.5, onsetBackdateMs: 120, gapGraceFrames: 2,
};
DEFAULT_CALIBRATION_CONFIG = {
  pluckPreMs: 50, pluckPostMs: 1200, maxPeak: 0.98, minSnrDb: 20, minSustainMs: 300,
  secondOnsetWindowMs: 600, secondOnsetFluxRatio: 0.5, centsTolerance: 35, minYinConfidence: 0.8,
  minHarmonicPurity: 0.5, attackFrames: 4, sustainStartMs: 250, sustainEndMs: 900,
  maxSustainFrames: 24, aggregate: "median", storeAudio: true,
};
```

Only `FeatureConfig` changes invalidate compiled dictionaries, and `hop` is excluded from the fingerprint because it doesn't change per-frame features. The other configs are runtime parameters.

## Verification commands

Run these after every todo that changes code (M0 adds `npm run test`):

```bash
npm run lint
npx tsc --noEmit
npm run test
npm run build
```

When the Rust crate changes (from M1B on):

```bash
cargo test --manifest-path wasm/nnls/Cargo.toml
npm run wasm:build
npm run wasm:check
```

Android checks: use the production HTTPS URL, or a trusted HTTPS tunnel to the dev server (plain LAN `http://` is not a secure context). Use Chrome remote debugging (`chrome://inspect`) to read the console.

## Glossary

- **NNLS**: non-negative least squares. Here, the L1-regularised variant `min_h≥0 ½‖b − Ah‖² + λ‖h‖₁`.
- **Dictionary (A / W)**: an F×K matrix whose columns are normalised spectral templates. Each column maps to a (string, fret, variant).
- **Template variant**: `attack` (the first frames after the onset) or `sustain` (later frames). Two variants per position gives K = 2 × positions (264 for a 21-fret guitar).
- **Activation (h)**: the non-negative coefficient for each column. A *position activation* is the sum over that position's variants. Activations are strength estimates, not probabilities.
- **Gram matrix (G)**: `AᵀA`, precomputed once per dictionary. The solver works with `G` and `q = Aᵀb`.
- **KKT residual**: optimality violation used as the convergence test.
- **Feature fingerprint**: a hash of everything that affects the feature transform. Dictionaries are only valid for the fingerprint they were built with.
- **Leakage threshold**: the per-position activation level reached on silence/noise frames. A position must exceed it to count as a candidate.
- **Swap refit**: re-solving on a small subset of columns with one candidate swapped for its competitor, to test whether the data really prefers one position.
- **Unverified / ambiguous**: the pitch is supported, but the string/fret can't be decided confidently. Downstream consumers must treat it as "retry", not as correct or incorrect.
- **Refresh**: a quick per-session check (silence plus 6 open strings) that measures noise, gain and tuning drift against the profile. It can be skipped, with a visible flag.
- **iRig**: IK Multimedia guitar audio interface. On Android it appears as a USB audio input device.
