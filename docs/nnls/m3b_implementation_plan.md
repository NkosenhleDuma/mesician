# M3B — NNLS Playground: Live and Offline Inspection, Traces and Export

Status: Desktop path implemented. Android and iRig checks are still open.
Last updated: 2026-12-13
Links: [README](README.md) · [Requirements draft](requirements_draft.md) §7–§8 · Previous: [M3A](m3a_implementation_plan.md), [M2B](m2b_implementation_plan.md) · Next: [M4](m4_implementation_plan.md)

## 1. Goal and outcome

Replace the temporary smoke panel on `/dev/detector/nnls` with a full **developer playground** for the NNLS detector, usable on desktop and on an Android phone with iRig:
- **Live mode:** pick a profile, device and channel, then press Start. You see:
  - a fretboard heatmap of activations
  - the detections table and event log
  - the activation timeline and solver diagnostics
  - telemetry
  - an optional Basic Pitch comparison lane
- **Record, then replay:** record up to 5 minutes. The recording is re-analysed offline (deterministically) and saved as a trace in IndexedDB. You can scrub it frame by frame with the full spectrum detail.
- **Offline WAV:** import a WAV and analyse it without drops. Inspect any frame: observed vs reconstructed spectrum, residual, and per-template contributions.
- **Settings:** feature settings (which require a rebuild) vs runtime settings, plus named experiment configs.
- **Comparison:** the same recording through two configs or backends, with the differences.
- **Export:** JSON (manifest + activations + events + annotations), CSV (long form + per-frame) and WAV. Re-running gives an identical export, which is tested.

## 2. Prerequisites

- M3A (`DetectionEngine`, `NnlsDetector`, `BasicPitchAdapter`, `FrameSummary`, `DetectorEvent`, the worker `frameSummary`/`event`/`offlineBatch` messages).
- M2A/M2B (repository, `TraceRecord`, `ProfileManager`, `LevelMeter`, `useAudioSession` patterns, `rebuildProfile`).
- M1A (`decodeWav`, `encodeWavInt16`, `toMono`, the input devices).
- Phase 0's `AudioDiagnostics` component (if it's missing, show a simple settings dump instead and note it in §9).

## 3. Context: current code

- The route `/dev/detector/nnls` exists (gated by M0's flag and session check) and renders `PlaygroundLoader` → `PlaygroundShell`. `SmokePanel` has been removed.
- **Styling:** Tailwind 4, dark zinc and emerald (see the M2B components). Canvas drawing for anything updated at frame rate.
- **Rule:** never update React state at frame rate. Frame data goes into ref-held ring stores, and canvases redraw at about 12 fps.
- **Available data per live frame** (when subscribed): `FrameSummary` (with `positions`, `pitches`, `timings`, `kkt`, `gated`) plus `positionActivations` (P floats). Events arrive through the `event` messages.
- `TraceRecord` (M2A `profiles/schema.ts`) has `summaries`, `events` and `liveEvents` as `unknown[]` placeholders. **This phase narrows them** to `FrameSummary[]` and `DetectorEvent[]`.

## 4. Scope and non-goals

- In scope:
  - every component listed in 5.2
  - the trace store in the worker
  - frame detail
  - recording and replay
  - trace persistence
  - JSON/CSV/WAV export
  - a reproducibility test
- Non-goals:
  - ground-truth labelling and metrics (M4)
  - Basic Pitch offline analysis (Basic Pitch is live-only here)
  - gameplay integration

## 5. Design

### 5.1 State architecture

```ts
// src/components/nnls-playground/store.ts
export class FrameRing {                         // fixed capacity (600 live; offline uses TraceView instead)
  constructor(capacity: number, P: number);
  push(s: FrameSummary, positionActivations?: Float32Array): void;
  get(i: number): FrameSummary | undefined;      // i = absolute frameIndex if still in ring
  latest(): FrameSummary | undefined;
  activationsAt(i: number): Float32Array | undefined;  // view into internal (capacity*P) buffer
  range(): { first: number; last: number };
  version: number;                               // increments on push (used by draw loop)
}
export class EventLog { push(e: DetectorEvent): void; list(): readonly DetectorEvent[]; version: number; } // bounded 2000
export type RunState = "idle" | "starting" | "live" | "recording" | "analyzing" | "replay" | "offline" | "error";
export interface PlaygroundState {                // React state: discrete only
  profileId?: string; status?: DetectorStatusInfo; runState: RunState;
  mode: "live" | "trace";                        // trace = offline/replay
  traceId?: string; selectedFrame?: number; selectedCell?: CellKey;
  heatmap: { scale: "absolute" | "relative"; layer: "raw" | "filtered" };
  backend: SolverConfig["backend"]; compareBasicPitch: boolean; captureSpectra: boolean;
}
export function usePlaygroundStore(): {
  state: PlaygroundState; dispatch: (a: PlaygroundAction) => void;
  ring: FrameRing; events: EventLog; trace: TraceView | null;  // refs (stable identity)
  detector: NnlsDetector | null; basicPitch: BasicPitchAdapter | null;
};
// src/components/nnls-playground/useThrottledFrame.ts
export function useThrottledFrame(fps: number, draw: (nowMs: number) => void, deps: unknown[]): void; // rAF loop, calls draw at most fps; pauses when document.hidden
```

`TraceView` is the main-thread cache of an offline or replay trace: `summaries: FrameSummary[]`, `positionActivations: Float32Array` (frames × P), `events`, `pcm` (for the waveform and replay), `sourceSampleRate`, `frames`. Build it from the `offlineBatch` messages, or from a stored `TraceRecord`.

### 5.2 Components (`src/components/nnls-playground/`)

| Component | Data | Notes |
| --- | --- | --- |
| `PlaygroundShell.tsx` | store provider | responsive layout: desktop grid of 3 columns; phone landscape uses tabs (Heatmap · Detections · Spectrum · Timeline · Settings · Telemetry) |
| `ProfileBar.tsx` | repo, detector status | profile select; status badge (draft/ready/incompatible); strict indicator with blockers tooltip; links to Calibrate and Refresh; **Skip refresh** (saves a `SessionRecord{skipped:true}`, sets `mesician_nnls_session_v1`); "unrefreshed" badge; backend select (auto / WASM SIMD / WASM scalar / TS); Basic Pitch toggle; opens `ProfileManager` (M2B) in a drawer |
| `InputBar.tsx` | audio session | device and channel select; Start/Stop; **Record** (≤ 5 min, with a countdown); Import WAV; Replay; Export; `LevelMeter` (M2B); `AudioDiagnostics` (Phase 0) in a collapsible |
| `FretHeatmap.tsx` | ring / trace activations | canvas; see 5.3 |
| `CellInspector.tsx` | selected cell + frame detail | variant coefficients (attack/sustain), activation, rel, leakage threshold × `absMinFactor`, score, margin, refit delta, state and reason, alternatives (same-pitch), activation-history sparkline (last 600 frames) |
| `DetectionsPanel.tsx` | current/selected frame | table of `positions` with rel ≥ `inspectionRel`: note, string, fret, activation, score, margin, state, reason; a separate "pitch-only hypotheses" list (`pitches` with `resolved === null`); event log (last 200, newest first, with id, type, times and positionStatus) |
| `WaveformTimeline.tsx` | trace pcm or live rms | canvas; see 5.4 |
| `SpectrumView.tsx` | frame detail | canvas; see 5.5 |
| `ActivationTimeline.tsx` | ring / trace | canvas "piano roll": x = frames, y = positions grouped by string; intensity = activation; note bars from events (verified solid, unverified hatched); Basic Pitch lane (pitch-only) when enabled |
| `SolverDiagnostics.tsx` | ring / trace | small multiples: iterations, KKT, objective, relative residual, status strip (ok/silent/budget/maxIter/invalid colours), solver ms |
| `SettingsPanel.tsx` | config | see 5.6 |
| `TelemetryPanel.tsx` | worker telemetry + UI timing | feature/solver/decode ms p50/p95/p99, frames/s, dropped, gaps, queue depth, lag, backend, simd, profile id, fingerprint, user agent, `AudioContext.sampleRate`, track settings; **UI draw ms** measured separately (`performance.now()` around each canvas draw, EMA); "Solver benchmark" button (M1B) |
| `ComparisonView.tsx` | two traces | see 5.7 |

### 5.3 FretHeatmap

- **Layout:** rows are strings 1 (top) to 6 (bottom) from the profile. Columns are frets 0..maxFret. Cells missing from the dictionary (`missingPositions`, or beyond a per-string max) are hatched.
- **Value:**
  - `absolute`: `activation / scale`. For a trace, `scale` is the 99th percentile of all activations in the trace (fixed for that recording). For live, it's the 99th percentile over the ring, recomputed at most every 5 s. Show the scale value in a corner label.
  - `relative`: `rel`, clamped to 0..1 with `relRef` marked on the legend.
- **Layer:**
  - `raw`: all `positionActivations`.
  - `filtered`: only the decoder's selected positions (from `FrameSummary.positions` with state `candidate`/`ambiguous`) plus tracker-confirmed notes.
- **Overlays:**
  - confirmed: solid emerald outline + note label
  - ambiguous: dashed orange
  - rejected-but-inspectable: thin red
  - selected cell: white ring
- Tapping a cell sets `selectedCell` and opens `CellInspector`.
- Draw at 12 fps from `ring.latest()` (live) or `trace` at `selectedFrame` (trace mode).

### 5.4 WaveformTimeline and replay

- **Trace mode:**
  - Precompute a min/max envelope per pixel bucket from `pcm` (recomputed on zoom changes, in chunks with `requestIdleCallback` if the trace is long).
  - Overlay the analysis window `[frame.startSample, frame.endSample)`, mapped to source time.
  - Controls: play/pause, scrub (drag sets `selectedFrame` from the time), previous/next frame buttons and ←/→ keys, zoom (+/−, pinch on touch).
  - **Scrubbing only reads cached results.** It never touches the solver or warm start.
  - **Replay** plays `pcm` through an `AudioBufferSourceNode`. The cursor follows `ctx.currentTime − playStartCtx + offset`, and `selectedFrame` updates at 12 fps from the cursor (React state throttled to 12 Hz is acceptable).
- **Live mode:** a scrolling envelope from `FrameSummary.rms`, with markers for events and gaps. Tapping it pauses the visuals ("freeze") and selects a frame within the ring.

### 5.5 Frame detail and SpectrumView

**Worker trace store** `src/lib/audio-detection/debug/trace-store.ts`:

```ts
export class TraceStore {
  constructor(opts: { K: number; P: number; capacityFrames: number /* live 600; offline ceil(300 s / hop) */; fftSize: number; hop: number;
                      keepAnalysisSamples: true });
  append(summary: FrameSummary, h: Float64Array, positionActivations: Float32Array, analysisSamples: Float32Array, firstSample: number, count: number): void;
  has(frameIndex: number): boolean;
  frameDetail(frameIndex: number, extractor: FeatureExtractor, fft: Fft, window: Float32Array, columns: Float32Array /*F*K*/, F: number, topN: number):
    { observed: Float32Array; reconstructed: Float32Array; residual: Float32Array; h: Float32Array;
      contributions: Array<{ col: number; key: CellKey; variant: TemplateVariant; values: Float32Array }>; weightedObjective: number };
  range(from: number, to: number): { summaries: FrameSummary[]; activations: Float32Array /* (to-from)*K */; positionActivations: Float32Array };
}
```

- The store keeps the **analysis-rate, post-high-pass samples** covering its frames (live ring: 600 × hop + fftSize samples; offline: the whole signal, about 26 MB for 5 min). It recomputes the observed features **exactly** by re-windowing the stored samples with the same `Fft` and `FeatureExtractor`. This is deterministic and needs no re-run of the resampler.
- `reconstructed = A·h`, `residual = observed − reconstructed`. `contributions` are the top-N `h_j·A[:,j]` by `h_j`.
- **The engine feeds the store** through `EngineSinks.onFrameData` plus a new frontend sample tap (from M2A's `setSampleTap`).

**Protocol additions:**

```ts
// inbound
| { type: "getFrame"; requestId: number; source: "live" | { traceKey: string }; frameIndex: number; topN?: number /*6*/ }
| { type: "getTraceRange"; requestId: number; source: "live" | { traceKey: string }; from: number; to: number }
| { type: "startRecording"; maxSec: number /*300*/ } | { type: "stopRecording"; requestId: number }
// analyzeOffline gains: traceKey: string; configOverride?: DeepPartial<DetectorConfig>; backend?: SolverBackendName
// outbound
| { type: "frameDetail"; requestId: number; frameIndex: number; observed: Float32Array; reconstructed: Float32Array; residual: Float32Array;
    h: Float32Array; contributions: Array<{ col: number; key: CellKey; variant: TemplateVariant; values: Float32Array }>; weightedObjective: number;
    binLo: number; binHz: number }
| { type: "traceRange"; requestId: number; summaries: FrameSummary[]; activations: Float32Array; positionActivations: Float32Array }
| { type: "recording"; requestId: number; pcm: Int16Array; sampleRate: number; durationMs: number; liveEvents: DetectorEvent[] }
| { type: "recordingLimit" }   // auto-stop at maxSec
```

- The worker keeps the live store plus up to **2 offline stores**, keyed by `traceKey` with LRU eviction (two are needed for comparison).
- **Recording** accumulates the source-rate mono chunks as Int16 in the worker, which avoids main-thread memory spikes.

**SpectrumView:**
- x is frequency (log/linear toggle) over bins `binLo..binHi`, with `binHz = 22050/4096`.
- Series: observed (zinc), reconstructed (emerald), signed residual (red, a separate small panel below), and stacked contributions (top 6, distinct hues, with a legend of `s:f attack/sustain`).
- Harmonic markers: vertical ticks at `k·f0` (k ≤ 12) for each selected position.
- A linear/dB toggle that changes **presentation only**.
- Show `weightedObjective` and relative residual as numbers. Make clear that the solver operates in **weighted feature space**, so the plotted values are weighted features.

### 5.6 SettingsPanel

- **"Feature (requires rebuild)" group:** `fftSize`, `hop`, `fMinHz`/`fMaxHz`, `representation`, `highpassHz`, `noiseSubtract`/`noiseSubtractFactor`, `weighting`.
  - Changing them shows the new fingerprint, and whether the profile has a dictionary for it.
  - A "Rebuild profile from stored audio" button runs `rebuildProfile` with progress. `hop` alone doesn't change the fingerprint (see the README), so it's runtime-safe but still restarts the pipeline.
- **"Runtime" group:** every field of `SolverConfig` (except the backend, which is in the ProfileBar), `DecoderConfig` and `TrackerConfig`. Use number inputs with the zod ranges; validate through `mergeDetectorConfig` and show errors inline.
  - Live mode applies changes with `detector.setConfig` immediately.
  - Trace mode re-runs `analyzeOffline` on the current trace PCM from the start (debounced by 500 ms).
- **Reset to baseline:** `DEFAULT_DETECTOR_CONFIG`.
- **Named experiments:** save and load in localStorage `mesician_nnls_experiments_v1` as `Array<{name, config: DetectorConfig, savedAt}>`, with export and import as JSON.
- Mark every value as "initial — tune in M4" in a subtitle.

### 5.7 ComparisonView

- Pick the A and B configs (current, a named experiment, or backend overrides `ts`/`wasm-scalar`/`wasm-simd`). Run two `analyzeOffline` passes with `traceKey` `"cmpA"`/`"cmpB"` on the same PCM.
- **Activation difference:** for each frame, `maxAbs(hA − hB)` over K (from `getTraceRange`), plotted. Also show the overall max and the 99th percentile.
- **Event difference:** match the events in A and B by `pitchMidi`, by position (or both unverified) and by `|startMs Δ| ≤ 50 ms`. List the only-in-A and only-in-B events, and the timing deltas (p50/p95).
- **Timings:** the solver/feature/decode p50/p95 for each run.
- **Freeze frame:** selecting a frame shows the A and B `SpectrumView`s side by side.
- **Basic Pitch** is only shown in live mode, as a pitch-only lane in `ActivationTimeline`, and is excluded from offline comparison (documented in the UI).

### 5.8 Trace recording and persistence

1. **Record:** `startRecording`. At stop or the 5 min limit, `recording{pcm, liveEvents}` arrives.
2. Run `analyzeOffline(pcm, sampleRate, {traceKey: "rec-<uuid>"})` (deterministic) and collect its batches.
3. **Save** a `TraceRecord`:
   ```
   {source:"live", pcm, sourceSampleRate, durationMs, config, backend,
    profileId, dictionaryId, frames, K,
    activations (frames×K f32 from getTraceRange), summaries,
    events (offline), liveEvents}
   ```
4. **Import WAV:** `decodeWav` → `toMono(channel)` → `analyzeOffline`. Save as `source:"offline"` only if the user presses "Save trace". Imported files may be large, so cap at 5 min and refuse longer ones with a message.
5. **Trace list:** in a drawer, list the traces (name, date, duration, profile). Open (loads it into a `TraceView` and re-registers its PCM with the worker via `analyzeOffline` so frame detail works), rename and delete.
6. On quota errors, show the M2B quota banner.

### 5.9 Export (`src/lib/audio-detection/debug/export-json.ts`, `export-csv.ts`)

```ts
export type TraceExportManifest = {
  format: "mesician-nnls-trace"; version: 1; appVersion: string; exportedAt: string;
  profileId?: string; dictionaryId?: string; dictionarySha256?: string;   // sha256 of dictionary.columns bytes (crypto.subtle)
  featureFingerprint: string; config: DetectorConfig; backend: SolverBackendName;
  sourceSampleRate: number; analysisRate: 22050; fftSize: number; hop: number;
  frameRange: [number, number]; timeRangeMs: [number, number]; K: number; P: number;
  columnMap: ColumnInfo[]; positionKeys: CellKey[];
};
export function buildTraceExport(trace: TraceView | TraceRecord, dict: CompiledDictionary | null, range: { from: number; to: number },
  opts: { includeActivations: boolean; maxBytes?: number /* 50 MB */; exportedAt: string }): Promise<string>; // JSON string
// JSON body: { manifest, activations_b64?: string /* frames*K f32 LE */, summaries: FrameSummary[], events: DetectorEvent[], annotations?: unknown }
export function buildLongCsv(trace, dict, range, annotations?: unknown): string;   // header: frame,timeMs,string,fret,activation,score,state,expected
export function buildFramesCsv(trace, range): string; // frame,timeMs,rms,status,iterations,kkt,objective,relResidual,featureMs,solverMs,decodeMs,gapBefore
export function buildWav(trace, range): Blob;         // encodeWavInt16 of source pcm slice
```

- **Long CSV:** one row per (frame, position) with `activation ≥ inspectionRel × normB`, or that's selected. `expected` is `1`/`0` when annotations exist (M4), and empty otherwise.
- **Size cap:** if the estimated size is over `maxBytes`, refuse with "Select a shorter range". The UI offers a time-range selector, defaulting to the selection on the waveform.
- **Determinism:** exclude `emittedAtMs` from events in the export (strip the field). Sort the keys in the manifest with a stable `JSON.stringify` replacer. `exportedAt` is passed in, so tests can fix it.

## 6. Step-by-step todos

- [ ] **M3B-01 Shell, store and throttled loop**
  - Files: `PlaygroundShell.tsx`, `store.ts`, `useThrottledFrame.ts`, `PlaygroundLoader.tsx` (switch to the shell), `store.test.ts`
  - Steps: implement 5.1, with a responsive layout and tabs on phones.
  - Done when: `FrameRing` tests cover capacity, wrap and `activationsAt`. The shell renders with empty panels. The draw loop stops when the tab is hidden.
  - Tests: as listed.
- [ ] **M3B-02 ProfileBar**
  - Files: `ProfileBar.tsx`
  - Steps: implement the 5.2 row.
  - Done when: selecting a profile calls `detector.loadProfile` and shows the status and strict blockers. Skip refresh creates a skipped session and shows "unrefreshed". The backend select re-creates the solver (telemetry shows the new backend).
  - Tests: manual.
- [ ] **M3B-03 InputBar and diagnostics**
  - Files: `InputBar.tsx`
  - Steps: implement the 5.2 row (Start/Stop/devices/meter/diagnostics; Record, Import, Replay and Export are wired in later todos).
  - Done when: live start and stop work on desktop and Android. The device and channel persist. Diagnostics show the track settings.
  - Tests: manual.
- [ ] **M3B-04 FretHeatmap**
  - Files: `FretHeatmap.tsx`
  - Steps: implement 5.3.
  - Done when: playing a note lights the right cell live. The absolute/relative and raw/filtered toggles work. Missing cells are hatched. The draw time is under 4 ms on Android (from TelemetryPanel).
  - Tests: manual. A unit test for the scale computation helper (`heatmapScale`).
- [ ] **M3B-05 CellInspector**
  - Files: `CellInspector.tsx`
  - Steps: implement the 5.2 row (uses `getFrame` for the variant coefficients).
  - Done when: tapping a cell shows all the fields. The history sparkline updates live.
  - Tests: manual.
- [ ] **M3B-06 DetectionsPanel**
  - Files: `DetectionsPanel.tsx`
  - Steps: implement the 5.2 row.
  - Done when: the table matches the current frame, the pitch-only list appears for ambiguous notes, and the event log shows the note_update id continuity.
  - Tests: manual.
- [ ] **M3B-07 WaveformTimeline and replay**
  - Files: `WaveformTimeline.tsx`
  - Steps: implement 5.4.
  - Done when: scrubbing a 2-minute trace is smooth on Android. Prev/next frame steps exactly one hop. Replay audio and the cursor stay in sync within 50 ms (by ear and eye; note it in §9).
  - Tests: manual. A unit test for `envelope(pcm, buckets)`.
- [ ] **M3B-08 Offline WAV analysis and frame detail**
  - Files: `debug/trace-store.ts`, `trace-store.test.ts`, worker handlers (`getFrame`, `getTraceRange`, the `analyzeOffline` extensions), `InputBar.tsx` (Import)
  - Steps: implement 5.5 (store + protocol) and the Import flow.
  - Done when:
    - `frameDetail.observed` equals the features computed by the frontend during analysis, bitwise (test it by also capturing the features in the test through `onFrameData`)
    - `reconstructed = A·h` within 1e-6
    - the live ring evicts correctly
    - importing a 3-minute WAV analyses faster than real time on desktop; record the Android time in §9
  - Tests: as listed.
- [ ] **M3B-09 SpectrumView**
  - Files: `SpectrumView.tsx`
  - Steps: implement 5.5 (view).
  - Done when: for a single plucked note, the reconstruction overlays the observed peaks, the contributions show the selected position's columns, and the harmonic markers align.
  - Tests: manual.
- [ ] **M3B-10 ActivationTimeline and SolverDiagnostics**
  - Files: `ActivationTimeline.tsx`, `SolverDiagnostics.tsx`
  - Steps: implement the 5.2 rows.
  - Done when: note bars line up with the activation intensity, the status strip shows silent regions, and the Basic Pitch lane appears when the toggle is on (live).
  - Tests: manual.
- [ ] **M3B-11 SettingsPanel**
  - Files: `SettingsPanel.tsx`, `experiments.ts` (localStorage helpers) + `experiments.test.ts`
  - Steps: implement 5.6.
  - Done when: runtime changes apply live, invalid input shows an error, trace mode re-analyses, a feature change shows the fingerprint and rebuild path, and experiments save, load, export and import.
  - Tests: as listed (helpers).
- [ ] **M3B-12 TelemetryPanel and ComparisonView**
  - Files: `TelemetryPanel.tsx`, `ComparisonView.tsx`, `comparison.ts` (pure diff functions) + `comparison.test.ts`
  - Steps: implement the 5.2 row and 5.7.
  - Done when: telemetry shows every listed field. Comparing `ts` vs `wasm-simd` on a trace shows a max-abs activation diff in line with the M1B parity numbers and an event diff of about 0. Comparing two decoder configs shows the expected event differences.
  - Tests: `comparison.test.ts` (event matching and activation diff).
- [ ] **M3B-13 Trace recording to IndexedDB**
  - Files: worker recording handlers, `InputBar.tsx` (Record), `TraceList.tsx`, `profiles/schema.ts` (narrow the `TraceRecord` types)
  - Steps: implement 5.8.
  - Done when: a 1-minute recording saves, reopens after a reload, and scrubs with frame detail. The 5-minute limit auto-stops. `liveEvents` and the offline `events` are both stored.
  - Tests: manual. A repository test that saves and loads a `TraceRecord` with typed arrays.
- [ ] **M3B-14 Export and reproducibility test; remove SmokePanel**
  - Files: `debug/export-json.ts`, `debug/export-csv.ts`, `export.test.ts`, `reproducibility.test.ts`, delete `SmokePanel.tsx`
  - Steps: implement 5.9.
  - Done when:
    - JSON/CSV/WAV downloads work
    - the size cap triggers
    - **reproducibility test:** a synthetic recording from `synth-guitar.ts` → engine offline (ts solver) → `buildTraceExport` with a fixed `exportedAt`, done twice, gives byte-identical strings, and the same holds for the CSVs
    - `SmokePanel` is removed and nothing references it
  - Tests: as listed.

## 7. Verification

`npm run lint`, `npx tsc --noEmit`, `npm run test`, `npm run build`. Manual: a full playground session on desktop and on Android (Chrome and PWA) with the iRig: live, record, replay, import a WAV, export, compare.

## 8. Exit criteria

- Every panel works in live and trace mode on desktop and Android. There are no React updates at frame rate (check with the React DevTools profiler: at most about 12 renders per second at the panel level).
- Traces persist and reopen. Frame detail is exact. Exports are reproducible, as tested.
- `SmokePanel` has been removed.

## 9. Findings log (fill in)

Desktop checks on 2026-12-13: `npm run lint`, `npx tsc --noEmit`, `npm run test` (280 tests), and `npm run build` passed. The reproducibility test repeats a synthetic `ts` export byte for byte. The signed-in playground was not exercised: `/dev/detector/nnls` redirects to `/login`, and signup failed because local Postgres rejected the `mesician` user (`28P01`). Android, iRig, replay sync, and a 3-minute WAV timing were not run.

- Android: heatmap draw ms / total UI ms / dropped frames while the UI is active: not measured
- Offline analysis speed (desktop / Android) for a 3-minute WAV: not measured
- Replay sync observation: not measured
- `ts` vs `wasm-simd` comparison numbers: not measured in the playground. The M3A end-to-end check still reports matching singles on both solvers.

## 10. Risks and gotchas

- **Memory.** An offline 5-minute trace is about 26 MB of analysis samples + 13 k × K × 4 bytes of activations (about 14 MB at K = 264) + PCM. Keep at most 2 offline stores in the worker and release the `TraceView` on close.
- **Transfers** detach the arrays: copy them before transferring anything that's still needed in the worker.
- **Canvas on high-DPI phones.** Scale by `devicePixelRatio`, capped at 2, to keep draws cheap.
- **Re-analysis on settings changes** can be expensive for long traces. Debounce and show progress, and cancel the previous run (an `analyzeOffline` request id; the worker drops stale batches).
- **Determinism** depends on the ts solver in the test. WASM SIMD may differ slightly; the export test uses `ts`.

## 11. Handoff

- **Route:** `/dev/detector/nnls`, the full playground.
- **Components:** `PlaygroundShell` and all the panels.
- **State and pure helpers:**
  - `usePlaygroundStore`, `FrameRing`, `EventLog`, `TraceView`, `useThrottledFrame`
  - `heatmapScale`, `envelope`, the comparison diff functions
  - `experiments.ts`
- **Worker:** `TraceStore` and the messages `getFrame`, `getTraceRange`, `startRecording`, `stopRecording`, `frameDetail`, `traceRange`, `recording`, `recordingLimit`, plus the `analyzeOffline` extensions.
- **Export:** `buildTraceExport`, `buildLongCsv`, `buildFramesCsv`, `buildWav`, `TraceExportManifest`.
- **For M4:**
  - the `annotations` slot in `TraceRecord` and in the JSON export
  - the `expected` column in the long CSV
  - a `GroundTruthPanel` slot in the shell's tab list
