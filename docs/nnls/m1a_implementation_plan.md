# M1A — Streaming Capture, DSP Front-end and Detection Worker

Status: Implemented — device checks not run
Last updated: 2026-12-13
Links: [README](README.md) · [Requirements draft](requirements_draft.md) §3 · Previous: [M0](m0_implementation_plan.md), [Phase 0](phase0_implementation_plan.md) · Next: [M1B](m1b_implementation_plan.md)

## 1. Goal and outcome

Build the audio path that every later NNLS feature uses:

> mic / iRig (selected device and channel) → **new streaming AudioWorklet** → transferred PCM chunks over a `MessagePort` → **detection Web Worker** → streaming **resampler to 22 050 Hz** → **30 Hz high-pass** → **STFT (4096 / hop 512)** + **onset detector (1024 / hop 256)** → **feature vectors (F = 1479 bins)** with sample-derived timestamps, gap markers and backpressure.

The same front-end processes imported WAV files (offline mode) with bit-identical results for the same input.

When this phase is done:
- A **smoke panel** on `/dev/detector/nnls` shows device and channel selection, a level meter, the frame rate, dropped frames and the strongest spectral peaks.
- It works on desktop Chrome and on the Android phone with iRig.
- There is no solver yet: M1B adds it into the worker built here.

## 2. Prerequisites

- **M0 done:** Vitest, `shared/config.ts` (`FeatureConfig`, `DEFAULT_FEATURE_CONFIG`), `shared/fingerprint.ts` (`featureBinRange`), `shared/types.ts`, and the gated route `/dev/detector/nnls`.
- **Phase 0's** `src/lib/audio/open-audio-input.ts`. If it doesn't exist, implement it first exactly as specified in [phase0 §5.3](phase0_implementation_plan.md).
- Tools: Node 24. A desktop Chrome. An Android phone with iRig over HTTPS (see the README's verification section).

## 3. Context: current code

- **Existing worklet (do not modify):** [public/worklets/audio-capture-processor.js](../../public/worklets/audio-capture-processor.js).
  - One-pole high-pass at ~75 Hz (attenuates E2, 82 Hz).
  - In-thread FFT 2048 / hop 512 used for onset messages.
  - A 131 072-sample ring that callers read through `getPcmTail` messages.
  - Allocates `new Float32Array` every hop, which causes GC pressure on low-end phones.
  - Useful patterns to copy: the `registerProcessor` structure and how it reads `globalThis.currentFrame` and `currentTime`.
- **Existing loader:** [src/lib/audio/audio-capture-worklet.ts](../../src/lib/audio/audio-capture-worklet.ts). `ensureAudioCaptureWorklet(ctx)` caches `addModule` per context in a `WeakMap`, which is the pattern to mirror. `connect(stream, {gain})` builds `MediaStreamSource → [Gain] → AudioWorkletNode(numberOfOutputs: 0)`.
- **Worker pattern** that works with Next 15 / Turbopack: [src/lib/detection/basic-pitch-worker-client.ts](../../src/lib/detection/basic-pitch-worker-client.ts):
  ```ts
  new Worker(new URL("./basic-pitch.worker.ts", import.meta.url), { type: "module" })
  ```
  The worker file starts with `/// <reference lib="webworker" />`.
- **Main-thread-only resampler:** [src/lib/detection/pitch-resample.ts](../../src/lib/detection/pitch-resample.ts) uses `OfflineAudioContext`, which isn't available in workers. Don't use it here.
- **No SharedArrayBuffer:** no COOP/COEP headers (adding them would break the remote `smplr` soundfonts). Use transferable buffers.
- **No device selection anywhere today.** Android Chrome exposes USB interfaces (iRig) through `enumerateDevices()`, and **labels are empty until mic permission is granted**.
- **Mic constraints used elsewhere:** `echoCancellation:false, noiseSuppression:false, autoGainControl:false` (see `use-note-game.ts`).

## 4. Scope and non-goals

- In scope:
  - the new worklet
  - the capture client
  - input devices
  - WAV IO
  - the resampler, high-pass, FFT, STFT, features and onset detection
  - the worker protocol, worker and client, including backpressure, gaps and offline mode
  - a temporary smoke panel
  - unit tests
- Non-goals:
  - NNLS solving (M1B)
  - calibration (M2A)
  - decoding and tracking (M3A)
  - the final playground UI (M3B)
  - any change to Basic Pitch flows

## 5. Design

### 5.1 Data flow and timebase

```mermaid
flowchart LR
    Track[MediaStreamTrack] --> Src[MediaStreamAudioSourceNode]
    Src --> Node["AudioWorkletNode pcm-stream-processor (channelCount 2, explicit)"]
    Node -->|"meter ~15 Hz (node.port)"| Main[Main thread]
    Node -->|"pcm chunks (transferred port)"| Worker[nnls.worker]
    Worker -->|"recycle buffers"| Node
    Worker -->|"frameSummary / telemetry / spectrumPeek"| Main
```

- **Source sample index** `s` is a cumulative count of samples delivered by the worklet since `connect` (source rate, for example 48 000).
- Every chunk carries `startSample` and `ctxFrameAtStart`, the AudioContext frame at which its first sample was rendered. The worker converts any source sample to context time with:
  `ctxTimeMs(s) = (ctxFrameAtStart_c + (s − startSample_c)) / sourceRate × 1000`
  where `c` is the chunk containing `s` (keep the mapping of the most recent chunk; after a gap, use the new chunk's mapping).
- **Analysis sample index** `n` is at 22 050 Hz. The resampler exposes `analysisToSourceSample(n)`. The frame `timeMs` is `ctxTimeMs(analysisToSourceSample(endSample))`.
- **Offline mode:** `ctxFrameAtStart = startSample`, so times are relative to the file start.

### 5.2 Worklet `public/worklets/pcm-stream-processor.js` (plain JS, no imports)

```js
// processor name: "pcm-stream-processor"
const CHUNK = 1024;            // source samples per chunk
const POOL_MAX = 32;
const METER_INTERVAL_SEC = 1 / 15;
class PcmStreamProcessor extends AudioWorkletProcessor {
  // state: channelIndex (0|1|"mix"), workerPort (MessagePort|null), pool (Float32Array[]),
  //        cur (Float32Array|null), curFill, seq, totalSamples, chunkCtxFrame,
  //        expectedFrame (number|null), pendingGap=true, meter accumulators (peak, sumSq, n, clipped)
  // node.port messages handled: {type:"config", channelIndex}, {type:"attachPort"} (ports[0]), {type:"detach"}
  // workerPort messages handled: {type:"recycle", buffer: ArrayBuffer} -> push new Float32Array(buffer) if pool.length < POOL_MAX
  process(inputs) {
    // frame = currentFrame (global). If expectedFrame !== null && frame !== expectedFrame -> pendingGap = true.
    // expectedFrame = frame + 128 (render quantum; use inputs[0][0].length if present)
    // pick samples: ch = inputs[0]; if !ch || ch.length === 0 -> treat as silence of quantum length (do NOT skip time)
    //   channelIndex 0/1: ch[idx] ?? ch[0]; "mix": average of available channels
    // copy into cur (take from pool or allocate if empty); on first sample of a chunk record chunkCtxFrame = frame + offset
    // when curFill === CHUNK: workerPort.postMessage({type:"pcm", seq, startSample, ctxFrameAtStart, sampleRate,
    //     peak, rms, clipped, gap: pendingGap, data: cur}, [cur.buffer]); pendingGap=false; seq++; startSample += CHUNK
    // meter: every METER_INTERVAL_SEC post {type:"meter", peak, rms, clipped, ctxFrame} on this.port, then reset
    // clipped = any |x| >= 0.999
    return true;
  }
}
registerProcessor("pcm-stream-processor", PcmStreamProcessor);
```

Rules:
- **No allocations in steady state.** Allocate only when the pool is empty (log a count in the meter message as `allocs`).
- No filtering and no gain. If no worker port is attached, drop the chunks but keep updating the meter.
- Node options: `numberOfInputs:1, numberOfOutputs:0, channelCount:2, channelCountMode:"explicit", channelInterpretation:"discrete"`. With `discrete`, a mono source gives channel 0 only; a stereo iRig gives channels 0 and 1.

### 5.3 Capture client `src/lib/audio-detection/capture/pcm-stream-capture.ts`

```ts
export type ChannelSelect = 0 | 1 | "mix";
export type MeterReading = { peak: number; rms: number; clipped: boolean; ctxFrame: number; allocs?: number };
export class PcmStreamCapture {
  constructor(ctx: AudioContext);
  static ensureModule(ctx: AudioContext): Promise<void>;           // WeakMap-cached addModule("/worklets/pcm-stream-processor.js")
  connect(stream: MediaStream, opts: { channel: ChannelSelect; workerPort: MessagePort }): Promise<void>;
  setChannel(channel: ChannelSelect): void;
  onMeter: ((m: MeterReading) => void) | null;
  onDeviceLost: (() => void) | null;                              // track "ended" or stream "inactive"
  readonly sourceSampleRate: number;                              // ctx.sampleRate
  disconnect(): void;                                             // posts {type:"detach"}, disconnects nodes, removes listeners
}
```

The caller creates `const ch = new MessageChannel()`, passes `ch.port1` to `connect` (forwarded to the worklet through `node.port.postMessage({type:"attachPort"}, [port])`), and `ch.port2` to the worker client's `attachCapture`. `PcmStreamCapture` doesn't own the worker.

### 5.4 Input devices `src/lib/audio-detection/capture/input-devices.ts`

```ts
export type AudioInputInfo = { deviceId: string; label: string; groupId: string };
export async function listAudioInputs(): Promise<AudioInputInfo[]>;            // enumerateDevices filtered to "audioinput"
export function subscribeDeviceChanges(cb: () => void): () => void;           // navigator.mediaDevices "devicechange"
export function rememberInput(info: { deviceId: string; label: string; channel: ChannelSelect }): void; // localStorage "mesician_nnls_input_v1"
export function getRememberedInput(): { deviceId: string; label: string; channel: ChannelSelect } | null;
export function resolveRememberedInput(list: AudioInputInfo[]): AudioInputInfo | null; // by deviceId, else by exact label, else null
```

Extend `openAudioInput` (Phase 0) so that `deviceId` uses `{exact}` and `channelCount` is passed as `{ideal: channelCount}`. Add warnings when `settings.channelCount < requested` and when any processing flag is `true`. If `exact` fails with `OverconstrainedError` or `NotFoundError`, throw `AudioInputError("get-user-media","not-found")` so the UI can ask the user to pick a device again. Never silently switch to another device.

### 5.5 WAV IO `src/lib/audio-detection/dsp/wav.ts`

```ts
export type DecodedWav = { sampleRate: number; channels: Float32Array[]; bitsPerSample: number; format: "pcm" | "float" };
export function decodeWav(buf: ArrayBuffer): DecodedWav;   // throws WavError with a clear message
export function encodeWavInt16(channels: Float32Array[], sampleRate: number): ArrayBuffer;
export function toMono(d: DecodedWav, channel: ChannelSelect): Float32Array;
```

- Parse RIFF/WAVE chunks in any order, skipping unknown chunks (`LIST`, `fact` and so on; pad odd sizes).
- Support format 1 (PCM: 8-bit unsigned, 16/24/32-bit signed), format 3 (IEEE float 32/64) and 0xFFFE (WAVE_FORMAT_EXTENSIBLE, taking the subformat GUID's first two bytes).
- Max 2 channels for the playground; more channels throws `WavError("unsupported channel count")`.
- Integer scaling: `x / 2^(bits-1)`.
- **Never use `decodeAudioData`**: it resamples to the context rate and makes analysis device-dependent.

### 5.6 Resampler `src/lib/audio-detection/dsp/resampler.ts`

```ts
export class StreamingResampler {
  constructor(inRate: number, outRate = 22050, opts?: { tapsPerPhase?: number /*64*/; kaiserBeta?: number /*8*/; cutoff?: number /*0.9*/ });
  readonly L: number; readonly M: number;                   // reduced ratio: 48000 -> L=147,M=320; 44100 -> L=1,M=2; 22050 -> passthrough
  readonly groupDelayInputSamples: number;                  // (tapsPerPhase*L - 1) / (2*L)
  /** Appends input; writes produced output samples into `out` starting at 0; returns count. `out` must have capacity >= maxOutputFor(input.length). */
  process(input: Float32Array, out: Float32Array): number;
  maxOutputFor(inputLength: number): number;                // ceil(inputLength*L/M) + 2
  analysisToSourceSample(n: number): number;                // n*M/L - groupDelayInputSamples (fractional OK). Output n is centred on that input time, so the delay is SUBTRACTED.
  reset(): void;                                            // clears history; output index restarts at 0
}
```

Design:
1. `g = gcd(inRate, outRate)`, `L = outRate/g`, `M = inRate/g`.
2. Prototype low-pass `h` of length `N = tapsPerPhase × L`, designed at rate `L × inRate`. Cutoff `fc = cutoff × min(inRate, outRate)/2`. Windowed sinc with a Kaiser window (β = 8). Scale by `L` so the DC gain is 1 after decimation.
3. Polyphase bank: `phase p` takes coefficients `h[p + k·L]` for `k = 0 … tapsPerPhase−1`. Precompute it as a `Float32Array[L][tapsPerPhase]`.
4. State: a history ring of the last `tapsPerPhase` input samples, the running output index `n`, and the input samples consumed so far.
5. For each output `n`: `t = n·M`, `i = floor(t / L)` (latest input index needed), `p = t mod L`, `y = Σ_k bank[p][k] · x[i − k]`. Produce outputs while `i` is less than the inputs received.
6. Doubles for index math (`n·M` stays below 2^53 for decades).
7. **Determinism:** the output must be identical regardless of how the input is chunked.

Passthrough when `inRate === outRate` (copy, and `groupDelayInputSamples = 0`).

### 5.7 High-pass `src/lib/audio-detection/dsp/highpass.ts`

A second-order Butterworth biquad (RBJ cookbook, Q = 1/√2) at `highpassHz` (default 30 Hz) and `fs = 22050`. Transposed Direct Form II with state kept across calls. `process(inOut: Float32Array, start, end)` works in place. `highpassHz = 0` disables it.

### 5.8 FFT `src/lib/audio-detection/dsp/fft.ts`

```ts
export class Fft {
  constructor(n: number);                                   // power of two; precomputes bit-reverse table + cos/sin tables
  readonly n: number;
  transform(re: Float32Array, im: Float32Array): void;      // in-place, forward, no allocation
}
export function hannPeriodic(n: number): Float32Array;      // w[i] = 0.5 - 0.5*cos(2*pi*i/n)
```

A Float64 twiddle table cast to Float32 is fine. An optional optimisation is a real-input FFT using N/2 complex packing. Implement it only if the profiling in M1A-14 shows the FFT is significant.

### 5.9 STFT framer `src/lib/audio-detection/dsp/stft.ts`

```ts
export type StftFrame = {
  frameIndex: number; startSample: number; endSample: number;   // analysis rate, [start, end)
  gapBefore: boolean;
  re: Float32Array; im: Float32Array;                           // REUSED buffers (length fftSize) - copy if retained
  rms: number; peak: number;                                    // of the raw (pre-window) frame samples
};
export class StftFramer {
  constructor(cfg: { fftSize: number; hop: number; ringSize?: number /*65536*/ });
  write(samples: Float32Array, count: number): void;            // appends analysis-rate samples
  markGap(): void;                                              // next frame requires fftSize fresh samples; sets gapBefore
  readonly newestSample: number;                                // total analysis samples written
  nextFrameEnd(): number;                                       // endSample of the next frame to compute
  skipTo(endSample: number): void;                              // backpressure: drop frames before endSample, mark gapBefore
  computeNext(): StftFrame | null;                              // null if not enough samples
}
```

- Frames end on multiples of `hop` relative to the stream start (or to the first sample after a gap).
- The first frame after the start or a gap requires `fftSize` contiguous samples.
- Window: Hann periodic.

### 5.10 Features `src/lib/audio-detection/dsp/features.ts`

```ts
export class FeatureExtractor {
  constructor(cfg: FeatureConfig);                 // uses featureBinRange(cfg)
  readonly F: number; readonly binLo: number; readonly binHi: number;
  setNoiseFloor(spectrum: Float32Array | null): void;   // length F, in the same units as the output
  setWeights(weights: Float32Array | null): void;       // length F; null = identity
  /** Writes F values into out[offset..offset+F). out may be a view into WASM memory. */
  extract(frame: StftFrame, out: Float32Array, offset?: number): void;
  magnitudeScale(): number;                             // 2 / sum(window)
}
```

- Magnitude for bin `k` is `sqrt(re² + im²) × (2 / Σw)`. Power is the magnitude squared.
- Apply `noiseSubtract` (`max(0, v − factor × noise[k])`) **before** weighting, then the weights.
- **No per-frame normalisation.**
- Don't allocate inside `extract`.

### 5.11 Onset detector `src/lib/audio-detection/dsp/onset.ts`

```ts
export type Onset = { sample: number; flux: number; threshold: number; rms: number };
export class OnsetDetector {
  constructor(opts?: { fftSize?: 1024; hop?: 256; medianLen?: 32; factor?: 2.0; delta?: 1e-4;
                       minIntervalMs?: 50; gamma?: 100; maxHz?: 5000; absRmsGate?: 0.003 });
  setNoiseRms(rms: number | null): void;          // gate = max(absRmsGate, noiseRms * 4) (≈ +12 dB)
  write(samples: Float32Array, count: number): Onset[];  // returns onsets detected in this call (usually 0 or 1)
  markGap(): void; reset(): void;
}
```

Algorithm, at 22 050 Hz with its own small ring (4096):
1. Every 256 samples, take a 1024-sample Hann frame, FFT it, and compute the log magnitude `L_k = ln(1 + γ·|X_k|)` for bins 1 up to `maxHz`.
2. Flux is `Σ max(0, L_k(t) − L_k(t−1))`.
3. Threshold is `median(last medianLen flux values) × factor + delta`.
4. Peak-pick with one frame of delay: `flux[t−1] > flux[t−2] && flux[t−1] >= flux[t] && flux[t−1] > threshold[t−1] && rms[t−1] >= gate`, and at least `minIntervalMs` since the last onset.
5. Onset `sample` is `frameEnd(t−1) − hop/2`.
6. After `markGap`, require `medianLen/4` frames before detecting again.

### 5.12 Front-end orchestrator `src/lib/audio-detection/dsp/frontend.ts`

This is the pure class used by the worker and by Node tests. M3A's `engine.ts` wraps it.

```ts
export type FeatureFrame = {
  frameIndex: number; startSample: number; endSample: number; sourceEndSample: number;
  timeMs: number; gapBefore: boolean; rms: number; peak: number;
  features: Float32Array;            // REUSED view, length F
};
export type FrontendOptions = { feature: FeatureConfig; sourceRate: number; maxLagHops?: number /*4; Infinity for offline*/; inputGain?: number /*1*/ };
export class FeatureFrontend {
  constructor(opts: FrontendOptions, featureOut?: Float32Array /* optional external buffer (WASM view) */);
  readonly F: number;
  /** Push one source chunk. Calls onFrame for each analysed frame and onOnset for each onset, synchronously. */
  pushChunk(chunk: { data: Float32Array; startSample: number; ctxFrameAtStart: number; gap: boolean },
            onFrame: (f: FeatureFrame) => void, onOnset?: (o: Onset & { timeMs: number }) => void): void;
  /** Live backpressure: drop frames older than maxLagHops behind newest; returns number dropped. */
  enforceLag(): number;
  setNoiseFloor(spectrum: Float32Array | null, rms: number | null): void;
  setFeatureOutput(buf: Float32Array): void;     // re-point output (after WASM view recreation)
  reset(): void;
  stats(): { framesOut: number; framesDropped: number; gaps: number };
}
```

Order per chunk:
1. Apply `inputGain`.
2. If `gap`, call `markGap` on the resampler history (call `reset()`, but keep the analysis sample counter continuous by recording the offset), the high-pass, the framer and the onset detector.
3. Resample, then high-pass in place, then `framer.write` and `onset.write`.
4. In offline mode, compute every available frame. In live mode, compute frames while `framer.nextFrameEnd() <= newestSample`. If `newestSample − nextFrameEnd > maxLagHops × hop`, first `skipTo(newestSample − (newestSample mod hop))`, which marks `gapBefore`.

### 5.13 Worker protocol `src/lib/audio-detection/worker/protocol.ts`

Discriminated unions. Later phases **add** variants (marked); never repurpose existing ones.

```ts
// main -> worker
export type WorkerInbound =
  | { type: "init"; requestId: number; wasmBaseUrl: string; config: DetectorConfig }
  | { type: "attachCapture"; port: MessagePort; sourceSampleRate: number; inputGain: number }   // port transferred
  | { type: "detachCapture" }
  | { type: "setConfig"; config: DeepPartial<DetectorConfig> }
  | { type: "startLive" } | { type: "stopLive" }
  | { type: "analyzeOffline"; requestId: number; pcm: Float32Array; sampleRate: number; captureSpectra: boolean } // pcm transferred
  | { type: "subscribeSpectrum"; enabled: boolean; maxHz?: number }    // smoke/debug peek, throttled
  | { type: "setNoiseProfile"; spectrum: Float32Array | null; rms: number | null };
  // M1B adds: "benchmark", solver backend selection via setConfig.solver.backend
  // M2A adds: "loadDictionary", "measureNoise", "calibration.begin", "calibration.cancel", "buildDictionary"
  // M3A adds: "loadProfileSession", "resetTracker"; M3B adds: "getFrame", "getTraceRange"

// worker -> main
export type WorkerOutbound =
  | { type: "ready"; requestId: number; backend: "none" | SolverBackendName; simd: boolean }
  | { type: "frameTick"; frameIndex: number; timeMs: number; rms: number; peak: number; gapBefore: boolean } // M1A only; replaced by frameSummary in M1B/M3A
  | { type: "onset"; sample: number; timeMs: number; flux: number }
  | { type: "spectrumPeek"; frameIndex: number; timeMs: number; binLo: number; binHz: number; bins: Float32Array } // ≤10 Hz
  | { type: "telemetry"; framesPerSec: number; framesDropped: number; gaps: number; queueDepth: number;
      featureMsP50: number; featureMsP95: number; lagMs: number; chunkAllocs: number }   // 1 Hz
  | { type: "offlineProgress"; requestId: number; done: number; total: number }
  | { type: "offlineDone"; requestId: number; frames: number; durationMs: number }
  | { type: "error"; stage: string; message: string; requestId?: number };
// capture port (worklet <-> worker)
export type PcmChunkMessage = { type: "pcm"; seq: number; startSample: number; ctxFrameAtStart: number; sampleRate: number;
  peak: number; rms: number; clipped: boolean; gap: boolean; data: Float32Array };
export type RecycleMessage = { type: "recycle"; buffer: ArrayBuffer };
// imported: SolverBackendName from shared/types.ts; DetectorConfig, DeepPartial from shared/config.ts (M0)
```

### 5.14 Worker `src/lib/audio-detection/worker/nnls.worker.ts`

- **Receiving chunks:**
  - On `attachCapture`, set `capturePort.onmessage = (ev) => { pending.push(ev.data); schedule(); }`.
  - `schedule()` runs `setTimeout(drain, 0)` if not already scheduled. This yields so queued port messages land in `pending` before the next drain.
- **`drain()`:**
  - Pop all pending chunks and call `frontend.pushChunk` for each. That always resamples, but defers frame computation: call `enforceLag()` before computing frames in live mode.
  - After using each chunk's `data.buffer`, post `{type:"recycle", buffer}` back on the capture port, transferring it.
  - Measure `featureMs` per frame.
  - Throttle `frameTick` to at most 15 Hz to the main thread (the main thread never receives every frame in M1A).
  - Send `spectrumPeek` (a copy of the features) at most 10 Hz when subscribed.
- **Telemetry, once a second:**
  - frames per second, dropped frames, gaps
  - `queueDepth`: the largest `pending.length` seen
  - feature ms p50/p95 from a 256-sample reservoir
  - `lagMs`: newest source sample time minus the last frame time
  - the `allocs` count from the chunks
- **`analyzeOffline`:** build a separate `FeatureFrontend` with `maxLagHops: Infinity` and `ctxFrameAtStart = startSample`. Feed it 1024-sample slices synchronously. Post `offlineProgress` every 5 %, then `offlineDone`. Do nothing else in M1A (the trace storage comes in M3B).
- **Errors:** wrap every handler and post `{type:"error", stage}`. Don't crash the worker.

### 5.15 Worker client `src/lib/audio-detection/worker/nnls-worker-client.ts`

```ts
export class NnlsWorkerClient {
  init(opts: { config: DetectorConfig; wasmBaseUrl?: string /* `${origin}/wasm` */; timeoutMs?: number /*15000*/ }): Promise<{ backend: string; simd: boolean }>;
  attachCapture(port: MessagePort, sourceSampleRate: number, inputGain?: number): void;
  detachCapture(): void;
  setConfig(partial: DeepPartial<DetectorConfig>): void;
  startLive(): void; stopLive(): void;
  analyzeOffline(pcm: Float32Array, sampleRate: number, opts?: { captureSpectra?: boolean; onProgress?: (d: number, t: number) => void }): Promise<{ frames: number; durationMs: number }>;
  subscribeSpectrum(enabled: boolean): void;
  on<T extends WorkerOutbound["type"]>(type: T, cb: (msg: Extract<WorkerOutbound, { type: T }>) => void): () => void;
  dispose(): void;   // terminate
}
```

Follow the Phase 0 init pattern: a single init promise, a timeout, and terminate-and-reset on failure.

### 5.16 Smoke panel (temporary) `src/components/nnls-playground/SmokePanel.tsx`

- A client component loaded from `/dev/detector/nnls/page.tsx` through a `"use client"` loader with `dynamic(..., {ssr:false})`.
- UI:
  - a device select (populated after permission, auto-refreshed on `devicechange`)
  - a channel select (0 / 1 / mix)
  - Start/Stop buttons
  - a level meter (peak and RMS in dBFS, a clip light)
  - frames/s, dropped, gaps, lag ms, feature p95
  - the top 5 spectral peaks in Hz with magnitudes, from `spectrumPeek`
  - an Import WAV button that runs `analyzeOffline` and shows the frame count and elapsed time
- Reuse `AudioDiagnostics` from Phase 0 if it exists.
- Start must call `openAudioInput({deviceId, channelCount: 2})` as the first awaited call in the click handler.

## 6. Step-by-step todos

- [ ] **M1A-01 Streaming worklet**
  - Files: `public/worklets/pcm-stream-processor.js`
  - Steps: implement 5.2.
  - Done when: in a scratch test page, chunks of 1024 arrive at the worker at about `sampleRate/1024` per second with contiguous `startSample`. The first chunk has `gap:true`. Suspending and resuming the context produces `gap:true`. The pool stops allocating after warm-up (`allocs` stays flat).
  - Tests: manual (AudioWorklet can't run in Vitest).
- [ ] **M1A-02 Capture client**
  - Files: `src/lib/audio-detection/capture/pcm-stream-capture.ts`
  - Steps: implement 5.3.
  - Done when: connect, disconnect, connect again works without leaking nodes. Unplugging the iRig fires `onDeviceLost`.
  - Tests: manual.
- [ ] **M1A-03 Input devices and helper extension**
  - Files: `src/lib/audio-detection/capture/input-devices.ts`, `src/lib/audio/open-audio-input.ts`
  - Steps: implement 5.4.
  - Done when: devices are listed with labels after permission. The remembered device is re-selected after reload. A missing device gives a `not-found` error, not a silent switch.
  - Tests: `input-devices.test.ts` for `resolveRememberedInput` (match by id, by label, none) using a localStorage stub.
- [ ] **M1A-04 WAV IO**
  - Files: `src/lib/audio-detection/dsp/wav.ts`, `wav.test.ts`
  - Steps: implement 5.5.
  - Done when: round-trip encode/decode Int16 has error ≤ 1/32768. 24-bit and float32 test buffers (constructed in the test) decode correctly. An extensible header decodes. A `LIST` chunk before `data` is skipped. Bad headers throw `WavError`.
  - Tests: as listed.
- [ ] **M1A-05 Streaming resampler**
  - Files: `src/lib/audio-detection/dsp/resampler.ts`, `resampler.test.ts`
  - Steps: implement 5.6.
  - Done when: for 48 k → 22.05 k and 44.1 k → 22.05 k:
    - sinusoids at 100 Hz, 1 kHz and 8 kHz keep amplitude within ±0.1 dB (measured after skipping 2× the group delay)
    - a 12 kHz input (above the output Nyquist) is attenuated by at least 60 dB
    - feeding the same 2 s signal in chunk sizes 128, 1000 and one-shot gives **bitwise-identical** output
    - `analysisToSourceSample` maps a click impulse in the input to within ±1 output sample of where it appears
  - Tests: as listed.
- [ ] **M1A-06 High-pass**
  - Files: `dsp/highpass.ts`, `highpass.test.ts`
  - Steps: implement 5.7.
  - Done when: attenuation is at least 20 dB at 5 Hz, about −3 dB at 30 Hz (±0.5 dB), and under 0.2 dB at 82 Hz. Chunked processing equals one-shot.
  - Tests: as listed.
- [ ] **M1A-07 FFT**
  - Files: `dsp/fft.ts`, `fft.test.ts`
  - Steps: implement 5.8.
  - Done when: it matches a naive DFT for random input (n = 64, 1024, 4096) within 1e-4 relative. A sine at a bin centre yields a peak at that bin. No allocations in `transform` (check by code review).
  - Tests: as listed.
- [ ] **M1A-08 STFT framer**
  - Files: `dsp/stft.ts`, `stft.test.ts`
  - Steps: implement 5.9.
  - Done when: frame ends land on hop multiples. The first frame needs 4096 samples. `markGap` delays the next frame by 4096 fresh samples and sets `gapBefore`. `skipTo` drops frames and sets `gapBefore`. The ring wrap-around is correct (write over 3 × ringSize samples).
  - Tests: as listed.
- [ ] **M1A-09 Feature extractor**
  - Files: `dsp/features.ts`, `features.test.ts`
  - Steps: implement 5.10.
  - Done when:
    - defaults give `F = 1479` and `binLo = 8`
    - a sine of amplitude A at 440 Hz peaks at bin `round(440·4096/22050) − binLo`, with magnitude ≈ A/2 (±3 %)
    - power equals the magnitude squared
    - noise subtraction clips at 0
    - writing into an offset view of a larger buffer works
  - Tests: as listed.
- [ ] **M1A-10 Onset detector**
  - Files: `dsp/onset.ts`, `onset.test.ts`
  - Steps: implement 5.11.
  - Done when: on synthetic plucks (a decaying harmonic tone with a 5 ms attack, starting at known samples, with background noise at −50 dBFS), every onset is detected within ±12 ms. There are no detections in 3 s of noise. Two plucks 40 ms apart give one detection (min interval).
  - Tests: as listed. Write a small `synthPluck(midi, startSample, durationSec, sr)` helper in a shared test util `src/lib/audio-detection/dsp/__test-utils__/synth.ts`. M3A extends it into `scripts/nnls/synth-guitar.ts`.
- [ ] **M1A-11 Protocol types**
  - Files: `src/lib/audio-detection/worker/protocol.ts`
  - Steps: implement 5.13.
  - Done when: tsc passes. Each variant has a JSDoc comment.
  - Tests: none.
- [ ] **M1A-12 Front-end and worker**
  - Files: `dsp/frontend.ts`, `worker/nnls.worker.ts`, `frontend.test.ts`
  - Steps: implement 5.12 and 5.14 (no solver; `ready.backend = "none"`).
  - Done when: in a frontend test, a 3 s synthetic signal at 48 k yields `floor((N22 − 4096)/512) + 1` frames with correct `timeMs` (±1 ms against the analytic value). A chunk with `gap:true` produces exactly one `gapBefore` frame. `enforceLag` with an artificial backlog drops frames and sets `gapBefore`.
  - Tests: `frontend.test.ts`.
- [ ] **M1A-13 Worker client**
  - Files: `worker/nnls-worker-client.ts`
  - Steps: implement 5.15.
  - Done when: the smoke panel can init, attach, start, stop and dispose it repeatedly without errors. An init timeout produces a clear error.
  - Tests: manual.
- [ ] **M1A-14 Smoke panel**
  - Files: `src/components/nnls-playground/SmokePanel.tsx`, `src/components/nnls-playground/PlaygroundLoader.tsx`, `src/app/dev/detector/nnls/page.tsx`
  - Steps: implement 5.16.
  - Done when:
    - desktop: playing an open A string shows a peak near 110 Hz (plus harmonics); about 43 frames/s; dropped = 0 at idle
    - Android with iRig: the device is listed, the meter moves, frames are about 43/s, `feature p95` is recorded in §9 below
    - importing a WAV processes faster than real time
  - Tests: manual. Record the results in §9.
- [ ] **M1A-15 Determinism test: live path vs offline path**
  - Files: `frontend.test.ts`
  - Steps: feed the same PCM through a frontend configured as "live" (`maxLagHops: Infinity` so nothing drops, 1024-sample chunks with `ctxFrameAtStart = startSample`) and through the offline slicing path (different chunk sizes).
  - Done when: the feature arrays are bitwise identical for every frame.
  - Tests: as described.

## 7. Verification

`npm run lint`, `npx tsc --noEmit`, `npm run test`, `npm run build`. Manual desktop and Android checks (M1A-01, M1A-02, M1A-13, M1A-14).

## 8. Exit criteria

- All DSP unit tests pass, including the chunking-determinism and live-vs-offline equality tests.
- The smoke panel runs on desktop and on Android with iRig: about 43 frames/s with no sustained drops at idle, and the device is selectable.
- No changes to `audio-capture-processor.js` or the Basic Pitch flows.

## 9. Findings log (fill in)

- Desktop browser / CPU / sample rate / feature p95:
- Android device / Chrome version / iRig model / sample rate / channelCount reported / feature p95:
- Notes: `npm run lint`, `npx tsc --noEmit`, `npm run test` (75 passed), and `npm run build` succeeded. A headless Chromium session on localhost imported a 1 s, 22 050 Hz WAV and the panel reported 36 frames in 24 ms. Desktop mic and Android iRig were not measured.

## 10. Risks and gotchas

- **Transferring a buffer detaches it in the sender.** The worklet must not touch `cur` after posting. The worker must recycle each buffer exactly once.
- **`currentFrame` jumps** after `ctx.suspend()`/`resume()`, a device change or a tab throttle. Treat any discontinuity as a gap and never invent samples. Missing input (an empty `inputs[0]`) is silence, not a gap; time still advances.
- **Android USB inputs may run at 44 100 or 48 000 Hz,** and occasionally at other rates. The resampler handles any integer rate. The AudioContext rate normally follows the output device; use `ctx.sampleRate` as the source rate.
- **Keep everything in `dsp/` free of DOM APIs** so Vitest (node) and the worker can import it.
- **Don't send per-frame messages to the main thread.** React must not re-render at the frame rate.
- **The 4096-sample causal window is 186 ms.** Onsets come from the separate 1024/256 detector, not from the STFT frames.

## 11. Handoff

- **Capture:** `PcmStreamCapture`, `ChannelSelect`, `MeterReading`; `listAudioInputs`, `subscribeDeviceChanges`, `rememberInput`, `getRememberedInput`, `resolveRememberedInput`. `openAudioInput` now supports `deviceId` and `channelCount`.
- **DSP:** `decodeWav`, `encodeWavInt16`, `toMono`, `StreamingResampler`, `Biquad` (highpass), `Fft`, `hannPeriodic`, `StftFramer`/`StftFrame`, `FeatureExtractor`, `OnsetDetector`/`Onset`, and `FeatureFrontend`/`FeatureFrame` (canonical front-end used by M2A calibration and the M3A engine).
- **Worker:** `protocol.ts` unions (`WorkerInbound`, `WorkerOutbound`, `PcmChunkMessage`, `RecycleMessage`), `nnls.worker.ts` (drain loop, backpressure, offline mode) and `NnlsWorkerClient`.
- **Test util:** `src/lib/audio-detection/dsp/__test-utils__/synth.ts` (`synthPluck`).
- **UI:** `PlaygroundLoader` and the temporary `SmokePanel` (replaced by M3B's `PlaygroundShell`).
