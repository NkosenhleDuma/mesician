# M3A — Detection Engine, Position Decoder, Note Tracker and Detector API

Status: Implemented
Last updated: 2026-12-13
Links: [README](README.md) · [Requirements draft](requirements_draft.md) §6–§8 · Previous: [M2A](m2a_implementation_plan.md) (M2B is not required) · Next: [M3B](m3b_implementation_plan.md), [M4](m4_implementation_plan.md)

## 1. Goal and outcome

Turn per-frame NNLS activations into **musical events**:

```
FeatureFrontend → solver → decoder → tracker → note_on / note_update / note_off / chord
  (M1A)           (M1B)    (here)    (here)
```

- **`DetectionEngine`** is a pure class with one code path for live input in the worker, offline WAV analysis and the Node benchmark CLI (M4).
- **`decoder`** turns activations into position evidence:
  - aggregation per position
  - leakage and relative gates
  - one position per string, with swap-refit tests
  - same-pitch and unison handling
  - global gates
  - a heuristic match score
- **`tracker`** applies hysteresis and onset backdating, plus re-attack, gaps, pitch-only notes with `note_update`, and chord grouping.
- **Detector API:** `PitchDetectorEngine`, a typed emitter, `NnlsDetector` (main thread) and `BasicPitchAdapter` (pitch-only comparison).
- **`synth-guitar.ts`:** a seeded synthetic guitar for end-to-end tests that run in CI.

**There is no gameplay integration.** Only the playground (M3B) and the benchmark (M4) use this.

## 2. Prerequisites

- M1A (`FeatureFrontend`, worker and protocol, `synthPluck`).
- M1B (`NnlsSolver.solve`/`solveSubset`, `createBestSolver`).
- M2A:
  - `CompiledDictionary` with `positionKeys`, `positionColumns`, `leakageThresholds`, `noiseNorm`, `weights`, `noiseFloor`
  - `alternativesFor` and `duplicatePitchGroups`
  - `extractPluckFrames` and `buildDictionary`
  - the `loadDictionary` worker message
- M0 types (`DetectorNote`, `ChordEvent`, `PositionEvidence`, `PositionState`, `AnalysisFrame`, `FrameTimings`) and configs (`DecoderConfig`, `TrackerConfig`).

## 3. Context: current code

- The canonical defaults from the README are initial values, all tuned in M4:
  - `DEFAULT_DECODER_CONFIG`: `relMin 0.05, absMinFactor 2, stringMargin 0.15, residualMax 0.6, ambiguityDelta 0.02, maxPositions 6, relRef 0.3, marginRef 0.5, inspectionRel 0.02`
  - `DEFAULT_TRACKER_CONFIG`: `onFrames 2, offFrames 3, enterScore 0.5, exitScore 0.3, strumWindowMs 120, reattackRatio 1.5, onsetBackdateMs 120, gapGraceFrames 2`
- **Conventions:**
  - String 1 is the high E. Position keys are `"s:f"`.
  - Times are ctx-time ms derived from samples. `emittedAtMs = performance.now()` is separate.
  - Scores are `scoreKind: "heuristic"` and are **not probabilities**.
- The existing [src/lib/detection/basic-pitch-detector.ts](../../src/lib/detection/basic-pitch-detector.ts) `BasicPitchDetector(audioCtx)` exposes:
  - `attachCapture(AudioCaptureWorklet)`, `init()`, `start()`, `stop()`, `dispose()`
  - `snapshotActiveNotes(): StableActivePitch[]`, where `StableActivePitch = {pitchMidi, mergedStartMs, mergedEndMs, maxAmplitude, confidenceEma, lastWindowId}` from [polyphonic-stabilizer.ts](../../src/lib/detection/polyphonic-stabilizer.ts); times are ctx-ms
  - The capture comes from [src/lib/audio/audio-capture-worklet.ts](../../src/lib/audio/audio-capture-worklet.ts).
- Bin spacing is 5.38 Hz, and low E (82.4 Hz) vs F (87.3 Hz) is only 4.9 Hz apart. Harmonics carry the discrimination; the decoder must not rely on the fundamental bin alone (it doesn't: whole-template NNLS).

## 4. Scope and non-goals

- In scope:
  - `nnls/engine.ts`, `nnls/decoder.ts`, `nnls/tracker.ts`
  - `detector/{detector,emitter,nnls-detector,basic-pitch-adapter}.ts`
  - `scripts/nnls/synth-guitar.ts`
  - worker integration
  - end-to-end tests
- Non-goals:
  - UI (M3B)
  - trace persistence and export (M3B)
  - metrics and threshold tuning (M4)
  - replacing Basic Pitch anywhere in gameplay
  - cents deviation estimation (left as `undefined`)

## 5. Design

### 5.1 Shared event types (`src/lib/audio-detection/detector/detector.ts`)

```ts
export type DetectorEvent =
  | { type: "note_on"; note: DetectorNote }
  | { type: "note_update"; note: DetectorNote }     // same id as an earlier note_on; e.g. position resolved
  | { type: "note_off"; note: DetectorNote }        // endMs + endReason set
  | { type: "chord"; chord: ChordEvent };
export type PitchHypothesis = { midi: number; pitchScore: number; positions: CellKey[]; resolved: CellKey | null };
export type CompactPosition = { key: CellKey; activation: number; rel: number; score: number; margin: number;
                                state: PositionState; reason?: string };
export interface FrameSummary {
  frameIndex: number; timeMs: number; gapBefore: boolean; rms: number;
  solverStatus: SolverStatus; iterations: number; converged: boolean; kkt: number; objective: number; relativeResidual: number;
  gated: boolean; gateReason?: "residual" | "solver" | "session";
  positions: CompactPosition[];          // rel >= decoder.inspectionRel, sorted by activation desc (all states)
  pitches: PitchHypothesis[];
  timings: FrameTimings;                 // featureMs, solverMs, decodeMs (tracker time counted in decodeMs)
}
export type DetectorStatusInfo = { state: "idle" | "loading" | "ready" | "running" | "error";
  profileId?: string; profileStatus?: ProfileStatus; strict: boolean; strictBlockers: string[];
  backend?: SolverBackendName; unrefreshed?: boolean };
export type DetectorEventMap = {
  note_on: DetectorNote; note_update: DetectorNote; note_off: DetectorNote; chord: ChordEvent;
  frame: FrameSummary; status: DetectorStatusInfo; error: { stage: string; message: string };
};
export type DetectorEventName = keyof DetectorEventMap;
export interface PitchDetectorEngine {
  readonly kind: "basicpitch" | "nnls";
  init(): Promise<void>; start(): void; stop(): void; dispose(): void;
  setConfig(partial: Record<string, unknown>): void;
  on<E extends DetectorEventName>(e: E, cb: (p: DetectorEventMap[E]) => void): () => void;
}
```

`FrameSummary` is the compact, frequent form. M0's `AnalysisFrame` is the detailed per-frame record, used by M3B frame detail and M4 export, and it is a superset. Map the `FrameSummary` fields onto `AnalysisFrame` when building detail.

### 5.2 Engine `src/lib/audio-detection/nnls/engine.ts`

```ts
export interface EngineOptions {
  dictionary: CompiledDictionary;
  profile: Pick<GuitarProfile, "id" | "strings" | "referenceA4Hz">;
  config: DetectorConfig;                // feature part must match dictionary.featureFingerprint (else throw EngineConfigError)
  solver: NnlsSolver;                    // already created with (F, dictionary.K); engine loads columns
  sourceRate: number;
  mode: "live" | "offline";
  session?: { noiseFloor: Float32Array | null; noiseRms: number | null; severeWarnings: boolean };
  now?: () => number;                    // emittedAtMs source; offline/tests: deterministic (e.g. () => 0)
}
export interface EngineSinks {
  onSummary?(s: FrameSummary): void;
  onEvent?(e: DetectorEvent): void;
  onFrameData?(frameIndex: number, h: Float64Array /*K view*/, b: Float32Array /*F view*/, positionActivations: Float32Array /*P view*/): void; // views valid only during callback
}
export class DetectionEngine {
  constructor(opts: EngineOptions);
  pushChunk(chunk: { data: Float32Array; startSample: number; ctxFrameAtStart: number; gap: boolean }, sinks: EngineSinks): void;
  setRuntimeConfig(partial: DeepPartial<Pick<DetectorConfig, "solver" | "decoder" | "tracker">>): void;
  finish(sinks: EngineSinks): void;      // emits note_off(endReason "stop") for open notes + pending chord
  reset(): void;                         // clears tracker, warm start, frontend state
  readonly P: number; readonly K: number;
}
```

**Per frame**, called from `FeatureFrontend`'s `onFrame`:
1. Features are written straight into `solver.observation()`. Construct the frontend with that buffer, and call `setFeatureOutput` again if the solver views change.
2. `r = solver.solve(params, warm = !frame.gapBefore)`.
3. `d = decode(...)`; the decoder may call `solver.solveSubset`.
4. `tracker.step(frameInput, emit)`.
5. Then `onSummary` and `onFrameData`.

**Other behaviour:**
- **Onsets** from the frontend go into `tracker.addOnset(timeMs, flux)`.
- **Noise:**
  - Extractor noise floor: the session `noiseFloor`, falling back to `dictionary.noiseFloor`.
  - Weights: `dictionary.weights`.
  - Solver noise norm: `dictionary.noiseNorm`, scaled by `session.noiseRms / dictionary.noiseRms` when both exist.
- **Gaps:** when `frame.gapBefore` is set, the tracker freezes its counters (5.4).
- **Timings:** use `performance.now()` around feature extraction, solving and decode+track.
- **Allocation:** nothing per frame beyond small result objects. Reuse the arrays in the decoder.

### 5.3 Decoder `src/lib/audio-detection/nnls/decoder.ts`

```ts
export interface DecoderContext {
  dictionary: CompiledDictionary; profile: Pick<GuitarProfile, "strings">; cfg: DecoderConfig;
  alternatives: CellKey[][];             // per position index p: same-pitch alternative position indices (precomputed via alternativesFor)
}
export interface DecodeInput { h: Float64Array; solve: SolveResult; solver: NnlsSolver; sessionSevere: boolean }
export interface SelectedPosition { p: number; key: CellKey; string: StringNumber; fret: number; midi: number;
  activation: number; rel: number; margin: number; refitDelta: number | null; score: number;
  state: "candidate" | "ambiguous"; alternatives: number[]; reason?: string }
export interface DecodeResult {
  positionActivations: Float32Array;     // P (reused)
  selected: SelectedPosition[];          // <= maxPositions
  inspection: CompactPosition[];         // rel >= inspectionRel, all states
  pitches: PitchHypothesis[];
  relativeResidual: number; gated: boolean; gateReason?: "residual" | "solver" | "session";
}
export function createDecoder(ctx: DecoderContext): { decode(input: DecodeInput): DecodeResult; setConfig(cfg: DecoderConfig): void };
```

**Algorithm.** Notation: `normB = sqrt(solve.normB2)`, and `res(S)` is `solveSubset(columnsOf(S), solve.lambda).residual2 / normB2`.

1. **Silent or invalid:** if `solve.status` is `silent` or `invalid`, return no selections, `relativeResidual = solve.status === "silent" ? 0 : 1`, and `gated = solve.status === "invalid"`.
2. **Aggregation:** `a_p = h[attackCol] + h[sustainCol]`, skipping columns that are −1. `rel_p = a_p / normB`. `relativeResidual = sqrt(solve.residual2) / normB`.
3. **Candidates:** `a_p ≥ leakageThresholds[p] × absMinFactor` **and** `rel_p ≥ relMin`. Otherwise the position is `rejected` with reason `"below-leakage"` or `"below-rel"` (in `inspection` only).
4. **One per string:** group the candidates by string and sort by `a_p` descending.
   - `best` is the first; `margin = second ? (a_best − a_second)/a_best : 1`.
   - `S` holds the best candidate of every string.
   - Then, in string order 6→1: if `margin < stringMargin` and `second` exists:
     - `S' = S` with best replaced by second
     - `Δ = res(S') − res(S)`
     - if `|Δ| < ambiguityDelta`, the best becomes `ambiguous` with `alternatives = [second]` and reason `"string-ambiguous"`
     - else if `Δ < 0`, swap: second becomes the selection, `S = S'`, reason `"swapped-by-refit"`
     - record `refitDelta = Δ`
5. **Same pitch across strings:** for each selected `p` and each alternative `q ∈ alternatives[p]` with `a_q ≥ leakageThresholds[q]` (factor not applied here):
   - **`q` not selected:**
     - if `q`'s string already has a different selection, skip
     - otherwise `Δ = res(S with p→q) − res(S)`
     - if `|Δ| < ambiguityDelta`, mark `p` `ambiguous`, add `q` to `alternatives`, reason `"same-pitch-ambiguous"`
     - else if `Δ < 0`, swap to `q`
   - **`q` also selected** (a unison candidate):
     - compute `rBoth = res(S)`, `rP = res(S∖q)` and `rQ = res(S∖p)`
     - keep both when `min(rP, rQ) − rBoth > ambiguityDelta` (a legitimate unison)
     - otherwise drop the worse single one (reason `"unison-rejected"`), and if `|rP − rQ| < ambiguityDelta` mark the kept one `ambiguous` with the other as an alternative
   - Limit refits to 12 per frame. If the limit is hit, mark the remaining same-pitch selections `ambiguous` with reason `"refit-limit"`.
6. **Score** (`marginRef`, `relRef` from config): `score = clamp01(rel/relRef) × clamp01(margin/marginRef) × (1 − min(1, relativeResidual))`. For swapped or refit-tested positions, use `margin = max(margin, min(1, |refitDelta| / ambiguityDelta × stringMargin))`, so a decisive refit counts as confidence.
7. **Global gates:** set `gated = true` when `relativeResidual > residualMax` (`"residual"`), when `solve.status` is `budget` or `maxIter` (`"solver"`), or when `sessionSevere` (`"session"`). The selections are kept but the tracker treats them as pitch-only (unverified).
8. **Cap:** keep the top `maxPositions` by score. The rest become `rejected` with reason `"cap"`. **Never force a position**: zero selections is valid.
9. **Pitch hypotheses:** group the selected positions plus their alternatives by MIDI. `pitchScore = clamp01(Σ_{p in group} rel_p / relRef) × (1 − min(1, relativeResidual))`. `resolved` is the single non-ambiguous selected key, or `null`.

### 5.4 Tracker `src/lib/audio-detection/nnls/tracker.ts`

```ts
export interface TrackerFrameInput { frameIndex: number; timeMs: number; gapBefore: boolean; decode: DecodeResult }
export class NoteTracker {
  constructor(cfg: TrackerConfig, opts: { now: () => number; idPrefix?: string /* "n" */ });
  addOnset(timeMs: number, flux: number): void;          // keeps last 2 s
  step(f: TrackerFrameInput, emit: (e: DetectorEvent) => void): void;
  finish(lastTimeMs: number, emit: (e: DetectorEvent) => void): void;   // endReason "stop"
  setConfig(cfg: TrackerConfig): void; reset(): void;
}
```

**Entities.** Each entity is keyed by a **position key** `"s:f"` (verified tracking) or a **pitch key** `"m:<midi>"` (pitch-only tracking):

| Situation in a frame | Entity it feeds | Score used |
| --- | --- | --- |
| Selected, `candidate` state, not gated | `"s:f"` | `score` |
| `ambiguous`, or `gated` | `"m:<midi>"` | `pitchScore` |

- If a `"s:f"` entity is already confirmed for that key, ambiguous evidence for the same key **keeps feeding it**. A note never downgrades from verified to unverified mid-note.
- **Resolution:** if a confirmed `"m:<midi>"` entity later gets a non-gated, non-ambiguous selection with the same MIDI for `onFrames` frames, **re-key** it to `"s:f"` and emit `note_update` with the **same `id`**, `positionStatus:"verified"` and `position` set.

**State machine per entity:** `idle → candidate → confirmed → releasing → idle`.
- **candidate:** created when the entity score is ≥ `enterScore`. It records `firstCandidateMs = timeMs`. Each consecutive frame ≥ `enterScore` increments the count; a frame below it returns to idle with no event.
- **Confirmed** after `onFrames` consecutive frames, which emits `note_on`:
  - `id = idPrefix + counter` (deterministic)
  - `startMs` is the **latest onset** in `[firstCandidateMs − onsetBackdateMs, firstCandidateMs]`, or `firstCandidateMs` if there's none
  - `pitchMidi`
  - `positionStatus` is `"verified"` for position entities and `"unverified"` for pitch entities (with `alternatives`)
  - `amplitude = activation`, `matchScore`, `scoreKind:"heuristic"`, `source:"nnls"`, `emittedAtMs = now()`
- **releasing:** while confirmed, a score below `exitScore` starts `releasing` and records `firstBelowMs`. Recovering to ≥ `exitScore` returns to confirmed. After `offFrames` frames below, emit `note_off` with `endMs = firstBelowMs` and `endReason:"release"`.
- **Re-attack:** a confirmed entity tracks `localMin`, its minimum activation since its last (re)attack. If an onset falls in `(prevFrameMs, timeMs]` and `activation ≥ reattackRatio × localMin`, emit `note_off` (`endReason:"reattack"`, `endMs = onsetMs`). Then immediately emit a new `note_on` (new id, `startMs = onsetMs`) and reset `localMin`.
- **Gap:** when `gapBefore` is set, every entity freezes its counters and records `lastObservedMs` (the previous frame time).
  - Within the next `gapGraceFrames` frames, an entity seen at ≥ `exitScore` continues as if there was no gap.
  - Otherwise emit `note_off` with `endMs = lastObservedMs` and `endReason:"gap"`.
  - Candidates are discarded. Never invent timing.
- **Chords:** keep the open group `{firstStartMs, noteIds}`. A `note_on` with `startMs − firstStartMs ≤ strumWindowMs` joins it; otherwise it starts a new group. When `timeMs > firstStartMs + strumWindowMs` and the group has ≥ 2 notes, emit `chord {id: "c"+counter, noteIds, startMs: firstStartMs, spreadMs: lastStart − firstStart, emittedAtMs}`.
- **`finish`:** emit `note_off` with `endReason:"stop"` for every confirmed entity (`endMs = lastTimeMs`), then flush the pending chord group.

### 5.5 Emitter `src/lib/audio-detection/detector/emitter.ts`

```ts
export class TypedEmitter<M extends Record<string, unknown>> {
  on<E extends keyof M>(e: E, cb: (p: M[E]) => void): () => void;
  emit<E extends keyof M>(e: E, p: M[E]): void;    // try/catch each listener; console.error; never throws
  clear(): void;
}
```

### 5.6 Worker integration (protocol additions)

```ts
// inbound
| { type: "loadProfileSession"; requestId: number; profile: Pick<GuitarProfile, "id" | "strings" | "referenceA4Hz">;
    session: { noiseFloor: Float32Array | null; noiseRms: number | null; severeWarnings: boolean } | null }
| { type: "resetTracker" }
| { type: "subscribeFrames"; summaries: boolean; positionActivations: boolean }   // playground opts in
// outbound
| { type: "frameSummary"; summary: FrameSummary; positionActivations?: Float32Array /* P, transferred copy */ }
| { type: "event"; event: DetectorEvent }
| { type: "offlineBatch"; requestId: number; summaries: FrameSummary[]; events: DetectorEvent[] } // every 256 frames
| { type: "engineReady"; requestId: number; P: number; K: number; positionKeys: CellKey[] }
```

- After `loadDictionary` (M2A) plus `loadProfileSession`, the worker builds a `DetectionEngine` with `mode:"live"` and replaces the M1A `frameTick`. Remove `frameTick`; its information is in `frameSummary`.
- `event` messages are **always** sent. `frameSummary` is sent only when subscribed; it's about 43 messages a second, and the main thread must store them in refs, not React state.
- `analyzeOffline` now builds a **separate** engine (`mode:"offline"`, a fresh solver of the same backend, `now: () => 0`). It streams `offlineBatch` and ends with `offlineDone`.
- `setConfig` with feature changes while a dictionary is loaded produces `error{stage:"config", message:"feature change requires rebuild"}`. Runtime parts go to `engine.setRuntimeConfig`.

### 5.7 `NnlsDetector` `src/lib/audio-detection/detector/nnls-detector.ts` (main thread)

```ts
export class NnlsDetector implements PitchDetectorEngine {
  readonly kind = "nnls";
  constructor(opts: { ctx: AudioContext; stream: MediaStream; channel: ChannelSelect; repo: ProfileRepository;
                      client?: NnlsWorkerClient; config?: DeepPartial<DetectorConfig>; wasmBaseUrl?: string });
  init(): Promise<void>;                               // worker init (solver modules), capture module
  loadProfile(profileId: string, opts?: { sessionId?: string }): Promise<DetectorStatusInfo>;
  start(): void; stop(): void; dispose(): void;        // start: connect capture + startLive; stop: stopLive + finish -> note_off "stop"
  setConfig(partial: Record<string, unknown>): void;   // validated via mergeDetectorConfig
  setChannel(ch: ChannelSelect): void;
  subscribeFrames(opts: { summaries: boolean; positionActivations: boolean }): void;
  analyzeBuffer(pcm: Float32Array, sampleRate: number, opts?: { onProgress?: (d: number, t: number) => void }):
    Promise<{ frames: number; events: DetectorEvent[]; summaries: FrameSummary[] }>;   // M3B adds traceId
  on<E extends DetectorEventName>(e: E, cb: (p: DetectorEventMap[E]) => void): () => void;
}
```

**`loadProfile`:**
1. `repo.getProfile`, then `repo.getDictionary(id, featureFingerprint(config.feature))`. If there's no dictionary, throw `DetectorError("no-dictionary")`.
2. Pick the session: the given `sessionId`, or the one in localStorage `mesician_nnls_session_v1` when it matches this profile, else none.
3. Send `loadDictionary` (transfer **copies** of the arrays, keeping the IDB record intact), then `loadProfileSession`.
4. **Strict status:** `strict = profile.status === "ready" && (session exists)`. A skipped session counts, with `unrefreshed: true`.
   - `strictBlockers` lists the reasons, such as `"profile-draft"`, `"incompatible-fingerprint"` or `"no-session"`.
5. Emit `status`.

### 5.8 `BasicPitchAdapter` `src/lib/audio-detection/detector/basic-pitch-adapter.ts`

```ts
export class BasicPitchAdapter implements PitchDetectorEngine {
  readonly kind = "basicpitch";
  constructor(opts: { ctx: AudioContext; stream: MediaStream; pollMs?: number /*50*/ });
  // init: ensureAudioCaptureWorklet(ctx); capture = connect(stream); detector = new BasicPitchDetector(ctx); attachCapture; await detector.init()
  // start: detector.start(); setInterval(poll, pollMs)
  // poll: snapshot = detector.snapshotActiveNotes(); diff by pitchMidi against the active map:
  //   new  -> note_on  { id: "bp"+counter, pitchMidi, startMs: mergedStartMs, source: "basicpitch", positionStatus: "unsupported",
  //                      amplitude: maxAmplitude, matchScore: confidenceEma, scoreKind: "heuristic", emittedAtMs }
  //   gone -> note_off { ...same id, endMs: last seen mergedEndMs, endReason: "release" }
  // stop/dispose: clear the interval, emit note_off "stop" for active notes, detector.stop()/dispose(), disconnect the capture
}
```

It's used **only** in the playground's comparison toggle. It doesn't modify any Basic Pitch code. It relies on Phase 0's init robustness (timeout) for its `init` failure path.

### 5.9 Synthetic guitar `scripts/nnls/synth-guitar.ts`

Pure TS, seeded with mulberry32. No DOM. Importable from tests and from the M4 CLI.

```ts
export type SynthNoteSpec = { string: StringNumber; fret: number; startSec: number; durSec: number; velocity: number /*0..1*/ };
export type SynthRecording = { pcm: Float32Array; sampleRate: number; truth: Array<SynthNoteSpec & { midi: number; onsetSample: number }> };
export function synthNote(spec: SynthNoteSpec, profile: Pick<GuitarProfile, "strings" | "referenceA4Hz">, sr: number, rng: () => number): Float32Array;
export function synthRecording(notes: SynthNoteSpec[], totalSec: number, profile, sr: number, seed: number, opts?: { noiseDbfs?: number /*-60*/ }): SynthRecording;
export function synthCalibrationPlucks(profile, sr: number, seed: number): Array<{ string; fret; intensity: Intensity; pcm: Float32Array; onsetIndex: number }>;
export async function synthDictionary(profile, feature: FeatureConfig, cal: CalibrationConfig, seed: number): Promise<CompiledDictionary>; // via extractPluckFrames + buildDictionary (+ synthetic noise frames)
export const SCENARIOS: Record<"singles" | "duplicatePitch" | "unison" | "chords" | "silence" | "reattack", SynthNoteSpec[]>;
```

**Physics-lite model**, so that the same pitch on different strings sounds different:
- **Partials:** `f_k = k·f0·sqrt(1 + B·k²)`, for `k` up to 8 kHz.
  - Inharmonicity `B = B_s × 2^(2·fret/12)`, with `B_s` from string 6 to 1 = `[1.6e-4, 1.2e-4, 0.9e-4, 0.7e-4, 0.5e-4, 0.4e-4]` (initial).
- **Pluck-position comb:** `amp_k ∝ |sin(π·k·β)| / k^γ_s`, with `β = 0.13 × 2^(fret/12)` capped at 0.5.
  - Spectral slope `γ_s` from string 6 to 1 = `[0.9, 1.0, 1.1, 1.2, 1.35, 1.5]`.
- **Decay:** `τ_k = τ_s / (1 + 0.12k)`, with `τ_s` from 6 to 1 = `[2.5, 2.2, 1.9, 1.6, 1.4, 1.2] s`. Add a 3 ms noise-burst attack.
- **Velocity:** scales the amplitude (soft 0.15, normal 0.35, hard 0.7) and adds brightness `γ_s − 0.2·velocity`.
- **Jitter per pluck:** β ±5 %, B ±3 %, amplitude ±10 %. Background noise at −60 dBFS.

**Scenarios:**
- `singles`: 30 random positions, one at a time
- `duplicatePitch`: E4 on 1:0, 2:5, 3:9; B3 on 2:0, 3:4, 4:9
- `unison`: 1:0 + 2:5 together
- `chords`: open C, G, D, Em and A5 voicings, strummed 20 ms apart
- `silence`: 10 s of noise
- `reattack`: the same note re-plucked at 400 ms intervals

### 5.10 End-to-end tests (`src/lib/audio-detection/nnls/engine.e2e.test.ts`)

Build `synthDictionary` with the standard profile (12 frets to keep it fast, K = 2·78 = 156). Run the scenarios through `DetectionEngine` (`mode:"offline"`) with the `ts` solver, and with `wasm-simd` in a second describe block. The assertions are **synthetic sanity bounds, not the M4 gates**:

| Scenario | Assertion |
| --- | --- |
| singles | ≥ 90 % of notes give a `note_on` with the correct MIDI within ±30 ms; ≥ 80 % `verified` with the correct position; no extra `note_on` per note |
| duplicatePitch | **never confidently wrong**: positions that are wrong *and* `verified` ≤ 10 %; the rest are correct or `unverified` with the truth in `alternatives` |
| unison | 2 notes, or 1 note `unverified` with an alternative (record which in §9) |
| chords | one `chord` event per strum with `noteIds.length` within ±1 of the voicing size; pitch recall ≥ 80 % |
| silence | 0 `note_on` |
| reattack | one `note_off(reattack)` + `note_on` per re-pluck (≥ 80 %) |
| gap | inject a chunk with `gap:true` in the middle of a sustained note with a 1 s hole: `note_off(endReason:"gap")` with `endMs` ≤ the hole start |

Also add determinism tests: running the same input twice gives identical events (deep-equal, excluding `emittedAtMs`), and the `ts` and `wasm-simd` backends give the same event list for `singles` (≥ 95 % identical events; record the differences).

## 6. Step-by-step todos

- [ ] **M3A-01 Engine**
  - Files: `nnls/engine.ts`, `detector/detector.ts` (types), `engine.test.ts`
  - Steps: implement 5.1 types and 5.2, with a pass-through decoder/tracker stub first.
  - Done when: the engine processes a synthetic signal through solve with correct frame counts and timings. A feature-config mismatch throws `EngineConfigError`. `finish` emits nothing when no notes are open.
  - Tests: as listed.
- [ ] **M3A-02 Decoder aggregation and candidates**
  - Files: `nnls/decoder.ts`, `decoder.test.ts`
  - Steps: implement 5.3 steps 1–3 and 9.
  - Done when: hand-made `h` vectors on a toy dictionary give the expected aggregation, gates, rejected reasons and inspection list.
  - Tests: as listed.
- [ ] **M3A-03 One-per-string and swap refit**
  - Files: `decoder.ts`, tests
  - Steps: implement 5.3 step 4.
  - Done when: a toy dictionary with two near-identical columns on one string yields `ambiguous`. With an observation built from column B, a refit swap selects B even when A has the higher raw activation (constructed case).
  - Tests: as listed.
- [ ] **M3A-04 Same-pitch, unison, global gates and score**
  - Files: `decoder.ts`, tests
  - Steps: implement 5.3 steps 5–8.
  - Done when: the tests cover a same-pitch ambiguous case, a decisive same-pitch swap, a legitimate unison kept, a fake unison dropped, the refit limit, the residual/solver/session gates, the score formula against hand-computed values, and the cap.
  - Tests: as listed.
- [ ] **M3A-05 Tracker state machine**
  - Files: `nnls/tracker.ts`, `tracker.test.ts`
  - Steps: implement 5.4 (entities, hysteresis, backdating, release, re-attack, gaps).
  - Done when: table-driven synthetic `DecodeResult` sequences assert exact events and times for confirmation after `onFrames`, a blip that's ignored, backdating to an onset, release `endMs = firstBelowMs`, a recovery during releasing, re-attack, gap continue vs gap end, and `finish`.
  - Tests: as listed.
- [ ] **M3A-06 Pitch-only notes, `note_update` and chords**
  - Files: `tracker.ts`, tests
  - Steps: implement 5.4 (pitch entities, resolution re-key, chord grouping).
  - Done when: an ambiguous E4 produces `note_on(unverified, alternatives)`, and later resolution produces `note_update` with the same id and `verified`. A verified note is never downgraded. Three note_ons within 120 ms produce one chord; notes 200 ms apart produce no chord.
  - Tests: as listed.
- [ ] **M3A-07 Detector interface and emitter**
  - Files: `detector/detector.ts`, `detector/emitter.ts`, `emitter.test.ts`
  - Steps: implement 5.1 and 5.5.
  - Done when: unsubscribing works, and a throwing listener doesn't block the others.
  - Tests: as listed.
- [ ] **M3A-08 `NnlsDetector` and `BasicPitchAdapter`**
  - Files: `detector/nnls-detector.ts`, `detector/basic-pitch-adapter.ts`
  - Steps: implement 5.7 and 5.8.
  - Done when: in the smoke panel (temporary buttons), loading a real calibrated profile and playing produces logged note events. The Basic Pitch adapter logs pitch-only events alongside. The strict blockers are correct for draft and ready profiles.
  - Tests: manual. A unit test for the BasicPitchAdapter diff logic (extract it as a pure `diffSnapshots(prev, next)`).
- [ ] **M3A-09 Synthetic guitar and end-to-end tests**
  - Files: `scripts/nnls/synth-guitar.ts`, `scripts/nnls/synth-guitar.test.ts`, `nnls/engine.e2e.test.ts`
  - Steps: implement 5.9 and 5.10.
  - Done when: the synth is deterministic for a given seed and the scenario assertions pass. Record the per-scenario numbers in §9. If an assertion fails, fix the algorithm rather than loosening it (anything loosened must be noted in §9 and revisited in M4).
  - Tests: as listed. Keep the total e2e runtime under 60 s (use 12 frets and short scenarios).
- [ ] **M3A-10 Worker emits events and frame summaries**
  - Files: `worker/nnls.worker.ts`, `worker/protocol.ts`, `worker/nnls-worker-client.ts`
  - Steps: implement 5.6.
  - Done when: live events arrive on the main thread with a latency (`emittedAtMs − startMs` mapped to performance time) that's recorded in §9. Offline analysis returns the same events as running the engine in Node on the same WAV (compare with a test WAV through `decodeWav`).
  - Tests: manual, plus an offline-equality check in the playground console.

## 7. Verification

`npm run lint`, `npx tsc --noEmit`, `npm run test` (including the e2e tests), `npm run build`. Manual: the smoke panel with a real profile on desktop and on Android with iRig.

## 8. Exit criteria

- The decoder, tracker, emitter and e2e tests pass for `ts` and `wasm-simd`.
- The worker emits live events on Android with a real profile. Offline and live use the same engine code path.
- `NnlsDetector` and `BasicPitchAdapter` are usable from the playground (M3B).

## 9. Findings log (fill in)

| Scenario | Pitch recall | Position verified-correct | Wrong-and-verified | Notes |
| --- | --- | --- | --- | --- |
| singles | 100% | 100% | 0% | 30 notes, 0 extra `note_on`. `ts` and `wasm-simd` event lists matched 100%. |
| duplicatePitch | — | 100% correct or unverified with the truth in `alternatives` | 0% | Six same-pitch notes, one at a time. |
| unison | — | one unverified note, truth kept as an alternative | 0% | Not two separate notes. |
| chords | 95.8% | — | — | 5 chord events, each `noteIds.length` within ±1 of the voicing. |

Silence produced 0 `note_on`. Reattack produced a `note_off(reattack)` plus a new `note_on` for every repluck (100%). A one-second gap ended the sustained note with `endReason: "gap"` and `endMs` at or before the hole. Two offline runs matched exactly apart from `emittedAtMs`. A WAV round-trip (`encodeWavInt16` then `decodeWav`) matched the direct engine events exactly. The e2e file runs in about 5 seconds.

- Live latency (desktop / Android): not measured in Node. Desktop is checked on `/dev/detector/nnls`. Android with iRig is still a manual check.
- Any loosened assertion (with reason): none of the §5.10 bounds were lowered. The synthetic run does change three configs, because the defaults do not converge on this dictionary:
  - `timeBudgetMs` 100 and `maxSweeps` 120 (defaults 8 and 30). At 30 sweeps, frames stop on `maxIter` and the tracker treats them as pitch-only.
  - `onsetBackdateMs` 280 in the e2e only (default stays 120). Upper voices in a chord become candidates about 200 ms after the bass onset, once the 186 ms analysis window is full of sustain. A 120 ms backdate leaves `startMs` outside the strum window, so those notes open a second chord.
- Implementation notes that are not threshold changes:
  - A chord stays open until `timeMs` passes `firstStartMs + strumWindowMs + onsetBackdateMs`, so a note can still join after its `startMs` is backdated.
  - Reattack arms on the onset and then waits up to `onsetBackdateMs` for the activation to reach `reattackRatio` times the pre-onset level. The onset detector leads the STFT, so the jump is often one or two hops late. Comparing with the pre-onset level keeps a strum onset from retriggering a note that is already loud.
  - A confirmed position keeps its feed on a gated frame, so one solver-gated hop does not release it.
  - The synthetic guitar uses a 120 ms raised-cosine fade, so the end of a note is not a second onset. Chord voices use velocity `0.22 + 0.1 * (6 - string)` so the treble strings are not buried in the bass energy. Reattack plucks lock partial phase to absolute time, so the overlap stays a scaled copy of one template instead of a random cancellation.

## 10. Risks and gotchas

- **Same-pitch string identification may be inherently weak** with some guitars and pickups. Report `ambiguous`/`unverified` honestly; don't tune toward false confidence.
- **Refits are cheap but not free.** The 12-refit cap per frame keeps decode under about 1 ms. Measure `decodeMs`.
- **Frame time is the window end.** With a 186 ms window, raw confirmation latency is about 2 hops plus part of the window. Onset backdating fixes `startMs`, but not the emission latency; that's expected and reported in M4.
- **Determinism needs counter-based ids** and an injected `now`. Never use `Math.random`/`Date.now` in the engine, decoder or tracker.
- **Basic Pitch comparison runs a second capture graph** (the old worklet). On low-end phones that may reduce performance. It's only enabled through the toggle.

## 11. Handoff

- **Engine:** `DetectionEngine`, `EngineOptions`, `EngineSinks`, `EngineConfigError`.
- **Decoder:** `createDecoder`, `DecodeResult`, `SelectedPosition`.
- **Tracker:** `NoteTracker`.
- **Types:** `DetectorEvent`, `DetectorEventMap`, `DetectorEventName`, `PitchDetectorEngine`, `FrameSummary`, `CompactPosition`, `PitchHypothesis`, `DetectorStatusInfo`.
- **Detectors and helpers:** `TypedEmitter`, `NnlsDetector`, `BasicPitchAdapter`, `diffSnapshots`.
- **Synth:** `synthNote`, `synthRecording`, `synthCalibrationPlucks`, `synthDictionary`, `SCENARIOS`.
- **Worker messages:** `loadProfileSession`, `resetTracker`, `subscribeFrames`, `frameSummary`, `event`, `offlineBatch`, `engineReady`. `frameTick` is removed.
