# Phase 0 — Android Note-Selection "Starting…" Hang

Status: Not started
Last updated: 2026-12-13
Links: [README](README.md) · [Requirements draft](requirements_draft.md) · Next: [M0](m0_implementation_plan.md) (independent). M1A reuses this phase's `open-audio-input.ts`.

## 1. Goal and outcome

On Android (Chrome and the installed home-screen PWA, with an iRig USB interface), the **Note Selection exercise** (`/exercises/note-selection`) gets stuck on **"Starting…"** after the user taps *Start session*. The Tuner, string calibration and practice pages work. When this phase is done:

- The note game always leaves the "Starting…" state within a bounded time: either it is playing, or it shows a specific, actionable error.
- Mic/AudioContext start-up goes through one shared, hardened helper, `src/lib/audio/open-audio-input.ts` (later phases reuse it).
- Basic Pitch worker initialisation never hangs silently. It reports stages, times out, and can be retried with a fresh worker.
- While Basic Pitch is loading or has failed, the note game still works through a lightweight **YIN fallback** (the exercise is monophonic).
- An **Audio diagnostics** panel shows exactly which stage failed on a device.

## 2. Prerequisites

- None. This phase is independent of M0–M4 and should ship first.
- Tools: Node 24 / npm. An Android phone with Chrome, an iRig (USB) and Chrome remote debugging (`chrome://inspect` on desktop).
- Test over **HTTPS**: the production Cloudflare URL or a trusted tunnel. `http://<LAN-IP>:3000` is not a secure context, so `navigator.mediaDevices` is undefined there.

## 3. Context: current code

### 3.1 The note game start-up path

The start chain is `NoteGameSetup` button → `NoteGameShell.handleStart` → `useNoteGame.startSession` → `initDetector`.

- [src/components/exercises/note-selection/NoteGameSetup.tsx](../../src/components/exercises/note-selection/NoteGameSetup.tsx) lines 192–199: the *Start session* button shows `"Starting…"` while `isStarting` is true.
- [src/components/exercises/note-selection/NoteGameShell.tsx](../../src/components/exercises/note-selection/NoteGameShell.tsx) lines 57–66:

```ts
const handleStart = async (config: NoteGameSessionConfig) => {
  setIsStarting(true);
  ...
  try {
    const engine = await startSession(config);   // never resolves => stuck forever
    if (engine) setScreen("play");
  } finally {
    setIsStarting(false);
  }
};
```

- [src/lib/exercises/note-selection/use-note-game.ts](../../src/lib/exercises/note-selection/use-note-game.ts) lines 119–151, `initDetector`:

```ts
const stream = await navigator.mediaDevices.getUserMedia(MIC_CONSTRAINTS); // no OverconstrainedError fallback
const ctx = new AudioContext();            // created AFTER an await (outside the user gesture)
await ctx.resume().catch(() => {});        // can stay pending
const capture = new AudioCaptureWorklet(ctx);
await capture.connect(stream, { gain: DEFAULT_PREAMP_GAIN });
const detector = new BasicPitchDetector(ctx);
detector.attachCapture(capture);
await detector.init();                     // <-- blocks on Basic Pitch worker "ready", no timeout
detector.start();
```

- `MIC_CONSTRAINTS` (lines 13–20) uses `channelCount: 1` and disables echoCancellation/noiseSuppression/autoGainControl.
- Polling (lines 102–117): every 50 ms, `detector.snapshotActiveNotes()` → `NoteOnTracker.poll()` → `engine.handleDetectedNote(ev)`. Events have type `NoteOnEvent = { pitchMidi; timeMs; velocity }` ([types.ts](../../src/lib/exercises/note-selection/types.ts) line 102). Detection in this game depends **entirely** on Basic Pitch.

### 3.2 Basic Pitch worker and client

- [src/lib/detection/basic-pitch-detector.ts](../../src/lib/detection/basic-pitch-detector.ts) lines 52–62, `init()`: builds a `BasicPitchWorkerClient` with `modelUrl=/basic-pitch-model/model.json`, `wasmBaseUrl=/tfjs-wasm` and `preferBackend` from config (default `"wasm"`), then `await w.ensureWorker()`.
- [src/lib/detection/basic-pitch-worker-client.ts](../../src/lib/detection/basic-pitch-worker-client.ts) lines 19–54, `ensureWorker()`:
  - `this.worker = w` is assigned **before** `ready` arrives (line 22), so a later retry returns the half-initialised worker without waiting.
  - It waits on a promise that resolves only on `{type:'ready'}` and rejects only on `{type:'error'}` or a worker `error` event. **There is no timeout.**
- [src/lib/detection/basic-pitch.worker.ts](../../src/lib/detection/basic-pitch.worker.ts) lines 82–102, `ensureModel()`:

```ts
setWasmPaths(base);
await tf.ready();                                   // initialises the highest-priority backend first (WebGL via OffscreenCanvas in a worker)
if (preferBackend === "wasm") {
  await tf.setBackend("wasm").catch(async () => { await tf.setBackend("cpu"); });  // setBackend returns false on failure; it rarely throws
}
basicPitchReady = new BasicPitch(message.modelUrl);
await basicPitchReady.model;                        // model fetch (~900 KB)
```

### 3.3 Root cause (high confidence)

- The note game is the **only** screen that blocks its UI on `BasicPitchDetector.init()`.
- If any worker init stage stalls on Android (`tf.ready()` WebGL initialisation inside a worker, a backend switch that silently returns `false`, or the model fetch), `ensureWorker()` never settles and `isStarting` stays `true` forever. Errors that surface as unhandled promise rejections inside the worker don't fire the worker `error` event either.
- The other pages *look* fine because they don't block on Basic Pitch:
  - [StringCalibrationFlow.tsx](../../src/components/practice/StringCalibrationFlow.tsx) line 425: `void det.init().catch(() => {})` (fire and forget; verification falls back to YIN/spectrum).
  - [PracticeClient.tsx](../../src/components/practice/PracticeClient.tsx) lines 1191 and 1229: awaited inside an effect, not the UI path, and scoring falls back to the harmonic verifier (`fallbackHarmonicVerifier: true`).
  - [TunerClient.tsx](../../src/components/tuner/TunerClient.tsx) doesn't use Basic Pitch at all (YIN only).
- So Basic Pitch may also be silently broken on Android in calibration and practice. This phase adds the visibility to confirm it.
- Contributing issues:
  - The `AudioContext` is created after `await getUserMedia`, outside the click's transient activation.
  - There is no `OverconstrainedError` fallback (the other pages have one).
  - No stage of start-up has a timeout or diagnostic.

### 3.4 Reusable code

- YIN: [src/lib/tuner/continuous-pitch.ts](../../src/lib/tuner/continuous-pitch.ts). `yinPitch(buf, sampleRate)` is private and returns `{hz, confidence}`. `detectPitchFromPcm(pcm, sr, targetMidi)` needs a target. `MIN_RMS = 0.01`, `YIN_THRESHOLD = 0.15`.
- `hzToMidi` in [src/lib/scoring/pitch.ts](../../src/lib/scoring/pitch.ts).
- `AudioCaptureWorklet.requestPcmTail(samples, timeoutMs)` in [src/lib/audio/audio-capture-worklet.ts](../../src/lib/audio/audio-capture-worklet.ts) returns `{pcm, writeTotal, audioCtxTime, sampleRate}`. The tuner already polls it every 50 ms with 2048 samples.
- Mic error mapping is duplicated as `describeMicError` in `use-note-game.ts`, `TunerClient.tsx`, `StringCalibrationFlow.tsx` and `PracticeClient.tsx`.

## 4. Scope and non-goals

In scope:
- the Basic Pitch worker and client init robustness
- the new `open-audio-input.ts` helper
- the `useNoteGame` refactor
- the YIN fallback
- the diagnostics panel
- the status badge

Non-goals:
- Do **not** change `public/worklets/audio-capture-processor.js`, the scoring logic, or the practice/calibration/tuner flows. Their only change is that they benefit from the hardened worker client, which must stay API-compatible.
- Migrating the other pages to `openAudioInput` is optional follow-up. Note it in the doc but don't do it here.
- No NNLS work.

## 5. Design

### 5.1 Worker progress protocol (additive)

Extend `BpWorkerOutbound` in [src/lib/detection/types.ts](../../src/lib/detection/types.ts):

```ts
export type BpInitStage = "set-wasm-paths" | "backend" | "model-fetch" | "model-ready";
export type BpWorkerOutbound =
  | { type: "progress"; stage: BpInitStage; detail?: string }
  | { type: "ready"; backend: string }
  | { type: "error"; message: string; stage?: BpInitStage }
  | BpInferResponse;
```

New worker `ensureModel` sequence:

```ts
post({type:"progress", stage:"set-wasm-paths"}); setWasmPaths(base);
post({type:"progress", stage:"backend"});
let ok = false;
if (preferBackend === "wasm") ok = await tf.setBackend("wasm").catch(() => false);
else ok = await tf.setBackend("webgl").catch(() => false) || await tf.setBackend("wasm").catch(() => false);
if (!ok) ok = await tf.setBackend("cpu").catch(() => false);
if (!ok) throw new Error("no tfjs backend available");
await tf.ready();                       // now initialises only the chosen backend
post({type:"progress", stage:"model-fetch", detail: tf.getBackend()});
basicPitchReady = new BasicPitch(modelUrl); await basicPitchReady.model;
post({type:"progress", stage:"model-ready"});
post({type:"ready", backend: tf.getBackend()});
```

Also add `self.addEventListener("unhandledrejection", e => post({type:"error", message: String(e.reason)}))` so async failures surface.

### 5.2 Worker client

```ts
export type BpClientStatus = "idle" | "initializing" | "ready" | "failed";
class BasicPitchWorkerClient {
  status: BpClientStatus; lastStage: BpInitStage | null; backend: string | null; lastError: string | null;
  onProgress?: (stage: BpInitStage) => void;
  ensureWorker(timeoutMs = 20_000): Promise<Worker>;  // de-duplicated via private initPromise
  dispose(): void;
}
```

- `initPromise` is created once. Concurrent callers share it.
- `this.worker` is assigned to the public field **only after** `ready`. Keep the pending worker in a local variable.
- On timeout: reject with `new Error(\`Basic Pitch init timed out at stage "${lastStage ?? "start"}"\`)`. On timeout or error: `terminate()` the pending worker, set `initPromise = null` and `status = "failed"`, so the next call starts fresh.
- `BasicPitchDetector.init()` keeps its signature. Add getters `initStatus`, `initStage` and `backend` that forward from the client. Add an optional `onInitProgress` callback.

### 5.3 `src/lib/audio/open-audio-input.ts`

```ts
export type AudioInputStage = "secure-context" | "create-context" | "get-user-media" | "resume";
export class AudioInputError extends Error {
  constructor(public stage: AudioInputStage, public code: "insecure" | "unsupported" | "permission" | "not-found" | "overconstrained" | "timeout" | "unknown", message: string, public cause?: unknown) { super(message); }
}
export function withTimeout<T>(p: Promise<T>, ms: number, stage: AudioInputStage): Promise<T>;
export type OpenAudioInputOptions = {
  deviceId?: string;          // used from M1A
  channelCount?: number;      // used from M1A; default 1
  latencyHint?: AudioContextLatencyCategory; // default "interactive"
  getUserMediaTimeoutMs?: number;            // default 30_000 (permission prompt can take a while)
  resumeTimeoutMs?: number;                  // default 3_000
  keepAlive?: boolean;        // default true: connect a zero-gain node to destination
};
export type OpenedAudioInput = {
  ctx: AudioContext;
  stream: MediaStream;
  track: MediaStreamTrack;
  settings: MediaTrackSettings;
  warnings: string[];         // e.g. "autoGainControl still enabled", "context still suspended"
  close(): Promise<void>;     // stops tracks, disconnects keep-alive, closes ctx
};
/** MUST be called synchronously from a user-gesture handler (first statement, before any await). */
export function openAudioInput(opts?: OpenAudioInputOptions): Promise<OpenedAudioInput>;
export function describeAudioInputError(err: unknown): string;
```

Algorithm (order matters):
1. If `!window.isSecureContext`, throw `AudioInputError("secure-context","insecure", "Mic blocked: open this page over HTTPS.")`.
2. **Synchronously** run `new (window.AudioContext || window.webkitAudioContext)({ latencyHint })`. Call `void ctx.resume()` immediately, while the gesture is still active.
3. If `navigator.mediaDevices?.getUserMedia` is missing, throw `unsupported`.
4. Call `getUserMedia({audio: {deviceId: deviceId ? {exact: deviceId} : undefined, echoCancellation:false, noiseSuppression:false, autoGainControl:false, channelCount: channelCount ?? 1}})` inside `withTimeout`. On `OverconstrainedError`, retry with `{audio: deviceId ? {deviceId:{exact:deviceId}} : true}` and add a warning. Map `NotAllowedError`/`SecurityError` to `permission` and `NotFoundError` to `not-found`.
5. If `ctx.state !== "running"`, run `await withTimeout(ctx.resume(), resumeTimeoutMs, "resume")`. On timeout, don't throw; add the warning `"AudioContext did not start (state=…)"`. The caller decides.
6. Read the track settings. Warn on any of echoCancellation/noiseSuppression/autoGainControl being `true`, and on `channelCount < requested`.
7. If `keepAlive`, run `const g = ctx.createGain(); g.gain.value = 0; g.connect(ctx.destination)`. Expose it so callers can route a silent tap into it if needed.
8. On any thrown error after step 2, close the ctx and stop the tracks before rethrowing.

`describeAudioInputError` produces user text per stage and code. For example, timeout at `get-user-media` gives "Microphone permission prompt timed out — tap Retry and allow the mic."

### 5.4 Non-blocking `useNoteGame`

New state:

```ts
export type NoteDetectorStatus = "idle" | "loading" | "basic-pitch" | "yin-fallback" | "error";
// returned from useNoteGame alongside existing fields:
detectorStatus: NoteDetectorStatus;
diagnostics: AudioDiagnosticsSnapshot; // see 5.6
```

New flow:
1. **Prewarm** (on mount of the setup screen, before any mic): create one `BasicPitchWorkerClient` through a module-level singleton (`getSharedBasicPitchClient()` in `basic-pitch-detector.ts`, or a small new helper next to it) and call `ensureWorker()` in the background. Errors are recorded, not thrown. `BasicPitchDetector` gets an optional constructor arg or setter to reuse an existing client.
2. In `initDetector` (called from the click chain, with **no await before `openAudioInput`**):
   - `const input = await openAudioInput()`, then `capture.connect(input.stream, {gain: DEFAULT_PREAMP_GAIN})`.
   - Create the `BasicPitchDetector(ctx)` and `attachCapture`.
   - Return `true` **now**; the session can start.
   - In the background: `detector.init()` with the 20 s timeout. On success, `detector.start()` and status `"basic-pitch"`, then stop the fallback. On failure, status `"yin-fallback"` and keep the fallback running.
   - Until Basic Pitch is ready, run `MonoPitchFallbackDetector` (status `"yin-fallback"` while `loading` is shown in diagnostics).
3. The polling loop takes notes from whichever source is active. **Never feed both at once**: once Basic Pitch is running, stop the fallback.
4. `cleanupAudio` disposes the fallback, stops the detector and calls `input.close()`.
5. Replace the local `describeMicError` with `describeAudioInputError`.

### 5.5 `MonoPitchFallbackDetector` (`src/lib/exercises/note-selection/mono-pitch-fallback.ts`)

```ts
export class MonoPitchFallbackDetector {
  constructor(capture: AudioCaptureWorklet, onNote: (ev: NoteOnEvent) => void, opts?: {
    pollMs?: number;         // 50
    windowSamples?: number;  // 2048
    rmsGate?: number;        // 0.01
    minConfidence?: number;  // 0.8 (1 - cmndf)
    stablePolls?: number;    // 2
    rearmDropRatio?: number; // 0.5: RMS must fall below 50% of the note's peak, or the pitch must change, to retrigger
  });
  start(): void; stop(): void; readonly running: boolean;
}
```

- Export `detectPitchHz(pcm, sampleRate): {hz, confidence} | null` from `continuous-pitch.ts`. It wraps the private `yinPitch` with an RMS gate. Keep `detectPitchFromPcm` behaviour unchanged.
- Each poll: `requestPcmTail(windowSamples, 400)` → `detectPitchHz` → `midi = Math.round(hzToMidi(hz))`.
- Track the candidate MIDI. When it is the same for `stablePolls` consecutive polls and the detector is armed, emit `{pitchMidi: midi, timeMs: Date.now(), velocity: 100}` and disarm. `Date.now()` matches the existing NoteOnTracker usage in this game.
- Re-arm when the pitch changes, or when RMS drops below `rearmDropRatio ×` the note's peak RMS.
- Skip overlapping polls: if the previous request is still in flight, return.

### 5.6 `AudioDiagnostics` (`src/components/audio/AudioDiagnostics.tsx`)

```ts
export type AudioDiagnosticsSnapshot = {
  secureContext: boolean;
  ctxState?: AudioContextState; ctxSampleRate?: number; baseLatency?: number;
  trackLabel?: string; trackSettings?: MediaTrackSettings; inputWarnings: string[];
  workletMessages?: number; lastRms?: number;
  bpStatus?: string; bpStage?: string | null; bpBackend?: string | null;
  detectorStatus?: string; lastError?: string | null; userAgent: string;
};
export function AudioDiagnostics(props: { snapshot: AudioDiagnosticsSnapshot; onCopy?: () => void }): JSX.Element;
```

- Render a compact monospace `<dl>` plus a **Copy** button that copies the JSON to the clipboard (for pasting into bug reports).
- `useNoteGame` updates the snapshot at most every 500 ms (from an interval). Never update it at the audio rate.
- RMS and message count come from the fallback poll and the `pcmTail` replies. No worklet changes.
- Visibility: shown when the URL contains `?audioDebug=1`, or after the user taps a small "Audio diagnostics" link under the setup buttons. Always shown automatically when `micError` is set.

### 5.7 Status badge

In [NoteGamePlay.tsx](../../src/components/exercises/note-selection/NoteGamePlay.tsx), show a small pill next to the footer text:
- `loading`: "Loading pitch model…", using YIN meanwhile
- `basic-pitch`: "Detector: Basic Pitch"
- `yin-fallback`: "Detector: basic (YIN)"
- `error`: red, with a Retry button that calls `initDetector`

Pass `detectorStatus` through `NoteGameShell`.

## 6. Step-by-step todos

- [ ] **P0-01 Worker progress messages**
  - Files: `src/lib/detection/types.ts`, `src/lib/detection/basic-pitch.worker.ts`
  - Steps: add the `BpInitStage` type and the `progress` variant, and the `stage` and `backend` fields (5.1). Post a progress message at each stage. Add the `unhandledrejection` handler.
  - Done when: the worker posts `progress` messages in order followed by `ready{backend}` on desktop Chrome (verify in DevTools, Sources → worker console).
  - Tests: manual on desktop. `npx tsc --noEmit` passes.
- [ ] **P0-02 Backend selection fix**
  - Files: `basic-pitch.worker.ts`
  - Steps: remove the leading `tf.ready()`, check `setBackend` booleans with a cpu fallback, call `tf.ready()` after selection, throw if no backend.
  - Done when: desktop reports `backend:"wasm"`. Forcing a failure (temporarily setting a bad `wasmBaseUrl`) yields `cpu` or a clean `error`, never a hang.
  - Tests: manual. Revert the forced failure.
- [ ] **P0-03 Worker client hardening**
  - Files: `src/lib/detection/basic-pitch-worker-client.ts`, `src/lib/detection/basic-pitch-detector.ts`
  - Steps: implement 5.2 (`initPromise`, timeout, `lastStage`, terminate and reset, status fields). Forward the getters from `BasicPitchDetector`. Allow reusing a shared client (`getSharedBasicPitchClient()`).
  - Done when: with an artificially stalled worker (temporarily `await new Promise(() => {})` before ready), `init()` rejects after the timeout with the stage in the message, and a second `init()` creates a new worker.
  - Tests: manual. Practice and calibration still call `init()` unchanged (P0-09).
- [ ] **P0-04 `open-audio-input.ts` helper**
  - Files: new `src/lib/audio/open-audio-input.ts`
  - Steps: implement 5.3 exactly, including `withTimeout`, `AudioInputError`, `describeAudioInputError`, keep-alive and `close()`.
  - Done when: the module type-checks. The JSDoc states the "call synchronously from gesture" rule.
  - Tests: if M0's Vitest exists, add `open-audio-input.test.ts` for `withTimeout` (resolves, rejects, times out with the right stage) and `describeAudioInputError` mappings. Otherwise note this as a follow-up in M0.
- [ ] **P0-05 Non-blocking `useNoteGame`**
  - Files: `src/lib/exercises/note-selection/use-note-game.ts`, `src/components/exercises/note-selection/NoteGameShell.tsx`
  - Steps: implement 5.4. Prewarm on mount (a `useEffect` in `useNoteGame`, guarded to run once). Make sure `openAudioInput()` is the **first awaited call** in the click chain: check that `NoteGameShell.handleStart` → `startSession` → `initDetector` has no `await` before it. Expose `detectorStatus` and `diagnostics`.
  - Done when: on desktop, *Start session* reaches the play screen within ~1 s even with the worker artificially stalled, and notes are detected through the fallback.
  - Tests: manual (desktop with a guitar or a test tone). Lint and tsc.
- [ ] **P0-06 YIN fallback**
  - Files: `src/lib/tuner/continuous-pitch.ts` (export `detectPitchHz`), new `src/lib/exercises/note-selection/mono-pitch-fallback.ts`
  - Steps: implement 5.5 and wire it in from P0-05.
  - Done when: playing a sustained note emits exactly one `NoteOnEvent`. Re-picking the same note after it decays emits another. A different note emits immediately.
  - Tests: Vitest if available. Feed synthetic sine PCM through a fake capture (`requestPcmTail` stub) and assert the emitted MIDI and the single emission per sustained note. Otherwise manual.
- [ ] **P0-07 Status badge**
  - Files: `NoteGamePlay.tsx`, `NoteGameShell.tsx`
  - Steps: implement 5.7.
  - Done when: the badge changes from loading to Basic Pitch on desktop; with the stalled worker it shows YIN.
  - Tests: manual.
- [ ] **P0-08 Diagnostics panel**
  - Files: new `src/components/audio/AudioDiagnostics.tsx`, `NoteGameSetup.tsx`, `NoteGamePlay.tsx`, `use-note-game.ts`
  - Steps: implement 5.6. Add the toggle link and the `?audioDebug=1` support (read with `useSearchParams` or `window.location.search` inside the client component).
  - Done when: the panel shows ctx state, sample rate, track label/settings, Basic Pitch stage and backend, and the Copy button produces JSON.
  - Tests: manual.
- [ ] **P0-09 Regression check: other Basic Pitch consumers**
  - Files: none expected (fix anything found)
  - Steps: on desktop, run (a) string calibration from a practice page, (b) practice play-along with the mic, (c) the tuner. Confirm Basic Pitch still initialises (debug panels / pitch telemetry show inference) and nothing waits forever.
  - Done when: all three behave as before.
  - Tests: manual checklist recorded in §9 below.
- [ ] **P0-10 Verify and Android run**
  - Files: none (verification only); update §9 Findings log of this doc
  - Steps: `npm run lint`, `npx tsc --noEmit`, `npm run build`. Deploy (or run behind a trusted HTTPS tunnel) and run the Android checklist (§8). Record the observed `bpStage`/`backend` from the diagnostics on the phone in §9.
  - Done when: the checklist passes, and the findings section records what actually stalled (for example, "backend stage hung → cpu fallback now used").
  - Tests: Android Chrome + installed PWA with iRig, per §8.

## 7. Verification

- `npm run lint`, `npx tsc --noEmit`, `npm run build` (and `npm run test` if M0 has landed).
- Desktop: worker stall simulation (P0-03) and the bad wasm path (P0-02). Revert both before committing.

## 8. Android manual checklist (Chrome and installed PWA, with iRig)

1. Open `/exercises/note-selection?audioDebug=1` over HTTPS. Note the Basic Pitch prewarm stage before tapping Start.
2. Tap *Start session*. The play screen appears within 3 s (first run may show the permission prompt; allow it).
3. The badge shows "Loading pitch model…", then "Basic Pitch", **or** "basic (YIN)" if the model fails.
4. Play the requested notes. Correct/incorrect feedback registers.
5. Diagnostics: `ctxState=running`, the track label mentions the USB/iRig device, sample rate is plausible (44100/48000), the processing flags are false (or listed in warnings), and the bp stage/backend is shown.
6. Repeat after toggling airplane mode (the model is cached by HTTP cache). The YIN fallback must still let the game run.
7. Repeat in the installed PWA.
8. Deny mic permission once. A clear error with *Retry mic* appears and the button is not stuck.

## 9. Findings log (fill in during P0-09 / P0-10)

- Desktop regression results:
- Android Chrome — observed bp stage/backend before fix:
- Android Chrome — after fix:
- Android PWA — after fix:

## 10. Exit criteria

- The note game never stays on "Starting…" longer than the getUserMedia timeout (30 s) plus 1 s; normally under 3 s.
- The Android checklist passes in Chrome and the PWA.
- No regressions in calibration, practice or tuner.
- lint, tsc and build are green.

## 11. Risks and gotchas

- **Anything awaited before `openAudioInput()` breaks the gesture rule.** That includes `await fetch` and `await import`. Keep prewarm independent of the click.
- **`tf.setBackend` returns a boolean.** Always check it.
- **Two detection sources at once double-count notes.** Stop the fallback when Basic Pitch starts.
- **`AudioContext.resume()` can stay pending without throwing.** Always time-box it.
- **Don't close the shared prewarmed worker on session stop.** Reuse it for the next session; dispose only on page unmount.
- **iRig USB on Android may report `channelCount: 2`, or ignore `channelCount: 1`.** The existing capture node uses `channelCount: 1` with the default `"max"` mode, so Web Audio down-mixes. That's acceptable here.

## 12. Handoff

- `src/lib/audio/open-audio-input.ts`: `openAudioInput`, `OpenAudioInputOptions` (including the reserved `deviceId` and `channelCount`), `OpenedAudioInput`, `AudioInputError`, `withTimeout`, `describeAudioInputError`. M1A extends it for device and channel selection.
- `src/components/audio/AudioDiagnostics.tsx` and `AudioDiagnosticsSnapshot`: M1A, M2B and M3B reuse them (extended with NNLS worker fields).
- `BasicPitchWorkerClient` status API (`status`, `lastStage`, `backend`) and `getSharedBasicPitchClient()`: M3A's `BasicPitchAdapter` uses them.
