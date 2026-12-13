# M2A — Profiles, Storage and the Calibration/Template Back-end

Status: Not started
Last updated: 2026-12-13
Links: [README](README.md) · [Requirements draft](requirements_draft.md) §2, §5 · Previous: [M1B](m1b_implementation_plan.md) · Next: [M2B](m2b_implementation_plan.md) (wizard UI), [M3A](m3a_implementation_plan.md)

## 1. Goal and outcome

Build everything that calibration needs **except the UI**:

1. **IndexedDB storage** (`mesician-detector`) for profiles, plucks, raw pluck audio, compiled dictionaries, session refreshes and traces. This covers CRUD, duplicate, cascade delete, status derivation, persistence and quota handling.
2. **Import/export** of a profile as one `.mesician-profile.json` file, with strict validation and import-as-copy.
3. **Worker-side calibration:**
   - noise measurement and a live pitch probe
   - pluck segmentation from the onset stream
   - quality rules
   - attack and sustain feature-frame extraction
4. **A deterministic template builder**: per-position attack and sustain columns, correlated pairs and leakage thresholds, producing a `CompiledDictionary` that the M1B solver loads.
5. **Rebuild from stored audio** when `FeatureConfig` changes.

Everything here is testable in Node: `fake-indexeddb`, plus synthetic plucks from the M1A test util. M2B builds the hands-free wizard on top of it.

## 2. Prerequisites

- M0 (`shared/types.ts`: `GuitarProfile`, `ProfileStatus`, `ColumnInfo`, `Intensity`, `Position`; `shared/config.ts`: `CalibrationConfig`, `DEFAULT_CALIBRATION_CONFIG`; `shared/tuning.ts`; `shared/fingerprint.ts`; `idb` and `fake-indexeddb` installed).
- M1A (`FeatureFrontend`, `StftFramer`, `FeatureExtractor`, `OnsetDetector`, worker and protocol, `synthPluck`).
- M1B (`NnlsSolver`, `createTsSolver`, `createBestSolver`, plus the worker's solver lifecycle).
- Phase 0: `detectPitchHz(pcm, sampleRate)` exported from [src/lib/tuner/continuous-pitch.ts](../../src/lib/tuner/continuous-pitch.ts). If Phase 0 isn't done, do just that export first (see [phase0 P0-06](phase0_implementation_plan.md)).

## 3. Context: current code

- **No IndexedDB anywhere** in the repo today. Existing calibration (`StringCalibrationFlow`, [src/lib/calibration/](../../src/lib/calibration/)) stores small JSON via server actions and localStorage, and is unrelated. **Don't modify it.**
- **YIN:** `continuous-pitch.ts` has a private `yinPitch(buf, sr) → {hz, confidence}`, `MIN_RMS = 0.01` and `YIN_THRESHOLD = 0.15`. Its imports (`midiToFreq`, `hzToMidi`) are DOM-free, so it's safe to import in the worker. iRig input levels can be low; if the 0.01 RMS gate rejects real plucks, add an optional `minRms` parameter to `detectPitchHz` (default unchanged).
- [src/lib/scoring/pitch.ts](../../src/lib/scoring/pitch.ts): `hzToMidi`, `openStringMidi`. `uuid@13` is installed: use `import { v4 as uuidv4 } from "uuid"` (or `crypto.randomUUID()`, which works in secure contexts and workers).
- Canonical `DEFAULT_CALIBRATION_CONFIG` (README; all values initial, tuned in M4):
  - pluck window: `pluckPreMs 50`, `pluckPostMs 1200`
  - quality gates: `maxPeak 0.98`, `minSnrDb 20`, `minSustainMs 300`, `secondOnsetWindowMs 600`, `secondOnsetFluxRatio 0.5`, `centsTolerance 35`, `minYinConfidence 0.8`, `minHarmonicPurity 0.5`
  - frame selection: `attackFrames 4`, `sustainStartMs 250`, `sustainEndMs 900`, `maxSustainFrames 24`
  - `aggregate "median"`, `storeAudio true`
- Feature space: F = 1479 bins (8..1486) at 22 050 Hz, FFT 4096, hop 512. A dictionary is only valid for the `featureFingerprint` it was built with.

## 4. Scope and non-goals

- In scope:
  - `profiles/{db,repository,schema,export,import}.ts`
  - `calibration/{segmenter,quality,frames,template-builder,duplicate-pitches,noise}.ts`
  - worker messages for noise, the pitch probe, calibration capture, extraction, the build and dictionary loading
  - unit tests
- Non-goals:
  - the wizard UI and refresh UI (M2B)
  - the validation round (M4)
  - decoder use of the thresholds (M3A)
  - server or cloud sync (profiles are local only)

## 5. Design

### 5.1 Records and the dictionary type (`src/lib/audio-detection/profiles/schema.ts`)

TS types plus zod schemas (used for import and for defensive reads). Typed arrays are stored **directly** in IndexedDB (structured clone supports them).

```ts
export type CellKey = string;                     // positionKey(string, fret) -> "s:f"
export interface ProfileRecord extends GuitarProfile {
  noiseFloor?: Float32Array;                      // F, raw (unweighted) feature units, median of silence frames
  noiseRms?: number;                              // analysis-rate RMS of the silence capture
  noiseFeatureFingerprint?: string;               // fingerprint the noiseFloor was measured with
  skippedCells: CellKey[];
  storeAudio: boolean;                            // default DEFAULT_CALIBRATION_CONFIG.storeAudio
}
export interface PluckQuality {
  peak: number; clippedSource: boolean; sustainRms: number; snrDb: number; sustainMs: number;
  yinHz: number | null; centsErr: number | null; yinConf: number;
  harmonicPurity: number; secondOnset: boolean;
}
export type PluckVerdict = "accept" | "flag" | "reject";
export interface PluckRecord {
  id: string; profileId: string; string: StringNumber; fret: number; intensity: Intensity;
  accepted: boolean;                              // true for auto-accepted and user-accepted flagged plucks
  flagged: boolean; flagReasons: string[];
  quality: PluckQuality;
  F: number; featureFingerprint: string;
  attackFrames: Float32Array; attackCount: number;    // attackCount*F, RAW features (no noise subtraction, no weighting)
  sustainFrames: Float32Array; sustainCount: number;
  audioId?: string; needsRecapture?: boolean;
  createdAt: string;
}
export interface AudioRecord {
  id: string; profileId: string; pluckId: string;
  sampleRate: 22050;                              // post-resample, post-highpass analysis signal
  pcm: Int16Array;                                // includes pre-roll (see 5.6)
  onsetIndex: number;                             // index of the onset within pcm
  sustainEndIndex: number;                        // end of usable sustain within pcm
}
export interface CompiledDictionary {
  id: string; profileId: string; featureFingerprint: string; builderVersion: 1; createdAt: string;
  F: number; K: number; binLo: number; binHi: number;
  columns: Float32Array;                          // F*K column-major, each column unit L2 norm (in weighted space)
  columnNorms: Float32Array;                      // K, norm before final normalisation
  columnMap: ColumnInfo[];                        // K entries; column index -> {string, fret, variant}
  positionKeys: CellKey[];                        // P positions present, ordered string 6->1, fret ascending
  positionColumns: Int32Array;                    // 2P: [attackCol, sustainCol] per position (-1 if that variant missing)
  weights: Float32Array | null;                   // F (null = identity)
  noiseFloor: Float32Array | null;                // F, raw units (copied from profile at build time)
  noiseRms: number;
  noiseNorm: number;                              // L2 norm of the weighted noise feature vector (solver silence gate)
  leakageThresholds: Float32Array;                // P; 99th percentile of position activation on noise frames.
                                                  // The decoder multiplies by decoder.absMinFactor at runtime (tunable without rebuild).
  correlatedPairs: Array<[number, number, number]>; // [colA, colB, cosine] for cosine > 0.98, different positions
  missingPositions: CellKey[]; flaggedPositions: CellKey[];
  sourcePluckIds: string[];
}
export interface SessionRecord {
  id: string; profileId: string; createdAt: string; skipped: boolean; persisted: boolean;
  noiseFloor?: Float32Array; noiseRms?: number; gainRatio?: number;
  openStringCents?: number[]; similarity?: number[];   // string 6 -> 1
  warnings: string[];
}
export interface TraceRecord {                     // written by M3B / M4; defined now so the DB schema is stable
  id: string; name: string; createdAt: string; source: "live" | "offline" | "validation";
  profileId?: string; dictionaryId?: string;
  sourceSampleRate: number; pcm?: Int16Array;      // mono at source rate (optional; bounded 5 min)
  durationMs: number; config: DetectorConfig; backend: SolverBackendName;
  frames: number; K: number;
  activations?: Float32Array;                      // frames*K
  // The next three are typed `unknown[]` in M2A (the types don't exist yet). M3B narrows them to
  // FrameSummary[] / DetectorEvent[] from detector/detector.ts (M3A).
  summaries?: unknown[];
  events: unknown[];
  liveEvents?: unknown[];                          // events as emitted live, kept for comparison with the offline re-analysis
  annotations?: unknown;                           // M4 Annotation (debug/annotations.ts)
  labelsSource?: "manual" | "auto-validation";
}
```

### 5.2 Database `src/lib/audio-detection/profiles/db.ts`

```ts
export const DB_NAME = "mesician-detector";
export const DB_VERSION = 1;
export interface DetectorDB extends DBSchema {
  profiles: { key: string; value: ProfileRecord; indexes: { byUpdated: string } };
  plucks: { key: string; value: PluckRecord; indexes: { byProfile: string; byPosition: [string, number, number] } }; // [profileId,string,fret]
  audio: { key: string; value: AudioRecord; indexes: { byProfile: string; byPluck: string } };
  dictionaries: { key: string; value: CompiledDictionary; indexes: { byProfile: string; byProfileFingerprint: [string, string] } };
  sessions: { key: string; value: SessionRecord; indexes: { byProfile: string } };
  traces: { key: string; value: TraceRecord; indexes: { byProfile: string; byCreated: string } };
}
export function openDetectorDb(factory?: IDBFactory): Promise<IDBPDatabase<DetectorDB>>; // memoised per factory
export class StorageError extends Error { code: "quota" | "unavailable" | "blocked" | "version" | "not-found" | "unknown" }
export function toStorageError(e: unknown): StorageError;   // maps QuotaExceededError, InvalidStateError, etc.
```

- Use `openDB` from `idb`, with an `upgrade(db, oldVersion)` switch so future versions append migrations.
- Handle `blocked` and `blocking`: close the connection on `versionchange`.
- **Repository code runs on the main thread only.** The worker never touches IndexedDB; data is passed by message, with transfers. That avoids cross-context transaction surprises.

### 5.3 Repository `src/lib/audio-detection/profiles/repository.ts`

```ts
export interface ProfileRepository {
  listProfiles(): Promise<ProfileRecord[]>;                       // sorted by updatedAt desc
  getProfile(id: string): Promise<ProfileRecord | undefined>;
  createProfile(input: Omit<ProfileRecord, "id" | "createdAt" | "updatedAt" | "status" | "featureFingerprint" | "skippedCells" | "dictionaryId">
                 & Partial<Pick<ProfileRecord, "skippedCells">>): Promise<ProfileRecord>;  // status "draft", fingerprint = current
  updateProfile(id: string, patch: Partial<ProfileRecord>): Promise<ProfileRecord>;          // bumps updatedAt
  renameProfile(id: string, name: string): Promise<void>;
  duplicateProfile(id: string, newName?: string): Promise<ProfileRecord>;  // deep copy: plucks, audio, dictionaries (new UUIDs, remapped refs), sessions NOT copied
  deleteProfile(id: string): Promise<void>;                                // cascades plucks, audio, dictionaries, sessions; traces keep but profileId cleared
  savePluck(p: PluckRecord, audio?: AudioRecord): Promise<void>;           // ONE transaction over [plucks, audio, profiles(updatedAt)]
  setPluckAccepted(id: string, accepted: boolean): Promise<void>;
  deletePluck(id: string): Promise<void>;                                  // also deletes its audio
  listPlucks(profileId: string): Promise<PluckRecord[]>;
  listPlucksAt(profileId: string, s: StringNumber, fret: number): Promise<PluckRecord[]>;
  getAudio(id: string): Promise<AudioRecord | undefined>;
  deleteStoredAudio(profileId: string): Promise<number>;                   // returns bytes freed; clears pluck.audioId
  saveDictionary(d: CompiledDictionary): Promise<void>;                    // sets profile.dictionaryId; deletes older dicts of same profile+fingerprint
  getDictionary(profileId: string, fingerprint: string): Promise<CompiledDictionary | undefined>;
  setSkippedCell(profileId: string, key: CellKey, skipped: boolean): Promise<void>;
  saveSession(s: SessionRecord): Promise<void>;
  latestSession(profileId: string): Promise<SessionRecord | undefined>;
  saveTrace(t: TraceRecord): Promise<void>; listTraces(profileId?: string): Promise<TraceRecord[]>; getTrace(id: string): Promise<TraceRecord | undefined>; deleteTrace(id: string): Promise<void>;
}
export function createProfileRepository(db?: Promise<IDBPDatabase<DetectorDB>>): ProfileRepository;
```

Every write method converts errors with `toStorageError`. **A pluck is checkpointed in its own transaction the moment it is accepted**, so a crash or tab kill loses at most the pluck in flight.

### 5.4 Status and coverage `src/lib/audio-detection/profiles/status.ts`

This file is new and not in the README module map; add it there during the consistency review.

```ts
export type SlotState = "none" | "accepted" | "flagged-pending";     // per (cell, intensity)
export type CellState = "empty" | "partial" | "complete" | "flagged" | "skipped";
export type CellCoverage = { key: CellKey; string: StringNumber; fret: number; slots: Record<Intensity, SlotState>; state: CellState };
export function computeCoverage(profile: ProfileRecord, plucks: PluckRecord[]): Map<CellKey, CellCoverage>;
export function deriveProfileStatus(profile: ProfileRecord, coverage: Map<CellKey, CellCoverage>,
                                    dict: CompiledDictionary | undefined, currentFingerprint: string): ProfileStatus;
```

**Slot state:**
- `accepted` if there is any pluck with `accepted === true`.
- `flagged-pending` if the only plucks are flagged and not yet accepted.
- `none` otherwise.

**Cell state:**
- `skipped` if listed in `skippedCells`.
- `complete` if all three slots are `accepted`.
- `flagged` if any slot is `flagged-pending`.
- `partial` if at least one slot is `accepted`.
- `empty` otherwise.

**Profile status:**
- `incompatible` if `profile.featureFingerprint !== current`, or if a dictionary exists and `dict.featureFingerprint !== current`.
- `ready` if every cell is `complete` **and** a dictionary with the current fingerprint exists.
- Otherwise `draft`.

Recompute and persist `profile.status` after every pluck save, dictionary save and fingerprint change.

### 5.5 Persistence and quota `src/lib/audio-detection/profiles/persistence.ts`

This file is new; add it to the module map during the consistency review.

```ts
export async function requestPersistentStorage(): Promise<"granted" | "denied" | "unsupported">; // navigator.storage.persist(), once per session (sessionStorage flag)
export async function getStorageEstimate(): Promise<{ usage: number; quota: number } | null>;
export function estimateProfileBytes(cells: number, intensities = 3, storeAudio = true): number;  // for UI warnings (~65 KB audio + ~(4+24)*F*4 B frames per pluck)
```

**UI contract (M2B):**
- Show usage and quota.
- On `StorageError("quota")`, show "Storage full — delete stored audio or old traces", with buttons that call `deleteStoredAudio` / `deleteTrace`.
- On `unavailable` (private mode), block calibration with an explanation.

### 5.6 Calibration in the worker

**New `FeatureFrontend` hook (extend M1A):** `setSampleTap(cb: ((samples: Float32Array, count: number, firstAnalysisSample: number) => void) | null)`. It's called after resampling and high-pass, before framing. The calibration code receives exactly the runtime signal.

**`calibration/noise.ts`:**

```ts
export class NoiseMeasurer {
  constructor(F: number, durationMs: number, hop: number, sr: number);
  pushFrame(features: Float32Array, rms: number): boolean;     // returns true when done
  result(): { spectrum: Float32Array /*F per-bin median, raw*/; rms: number /*median frame rms*/; frames: Float32Array /*n*F raw*/; n: number };
}
```

The worker feeds it from `onFrame` (raw features: the extractor must run with noise subtraction **off** and weights **null** while measuring).

**Pitch probe:** the worker keeps the last 4096 tapped samples. When `pitchProbe` is enabled, every 100 ms it runs `detectPitchHz(last 2048, 22050)` and posts `pitch{hz, confidence, rms, timeMs}`.

**`calibration/segmenter.ts`:**

```ts
export type CapturedPluck = {
  pcm: Float32Array;            // analysis rate, from onset - preRoll to end
  onsetIndex: number;           // = preRoll
  endReason: "post-window" | "next-onset";
  firstFlux: number; secondOnset: boolean; clippedSource: boolean;
};
export class PluckSegmenter {
  constructor(cfg: CalibrationConfig, feature: FeatureConfig);   // preRoll = fftSize + round(pluckPreMs*sr/1000)
  pushSamples(samples: Float32Array, count: number, firstAnalysisSample: number): void;  // keeps a 3 s ring
  pushOnset(o: { sample: number; flux: number }): void;
  noteSourceClipped(analysisSample: number): void;
  arm(nowAnalysisSample: number, armDelayMs: number): void;      // ignore onsets before now + armDelay (chime, button tap)
  disarm(): void;
  poll(): CapturedPluck | null;                                  // returns once the capture window is complete
}
```

- **Pre-roll:** `fftSize + pluckPreMs` worth of samples (4096 + 1103). Attack frames need a full 4096-sample window ending shortly after the onset.
- The capture ends at `onset + pluckPostMs`, or earlier at the first onset with `flux ≥ secondOnsetFluxRatio × firstFlux` that comes **after** `secondOnsetWindowMs` (cut 20 ms before it).
- A strong onset **within** `secondOnsetWindowMs` sets `secondOnset = true`, which makes the quality check reject it.

**`calibration/quality.ts`:**

```ts
export function assessPluck(c: CapturedPluck, ctx: {
  expectedHz: number; noiseRms: number; noiseFloor: Float32Array | null;
  cfg: CalibrationConfig; feature: FeatureConfig; sustainSpectrum: Float32Array /*mean raw sustain frame, F*/;
}): { quality: PluckQuality; verdict: PluckVerdict; reasons: string[]; sustainEndIndex: number };
```

**Rules (all thresholds from `CalibrationConfig`; reason codes in quotes):**
- Reject `"clipped"`: `peak ≥ maxPeak` or `clippedSource`.
- Reject `"double-pluck"`: `secondOnset`.
- **Sustain RMS:** computed over `[onset + sustainStartMs, min(onset + sustainEndMs, end))`. `snrDb = 20·log10(sustainRms / max(noiseRms, 1e-6))`. Reject `"low-snr"` if `snrDb < minSnrDb`.
- **`sustainMs`:** the time from the onset until the 512-sample block RMS first falls below `noiseRms × 10^(10/20)` (noise + 10 dB). Reject `"short-sustain"` if it's below `minSustainMs`. `sustainEndIndex` is where that happens (or the end of the capture).
- **YIN:** run `detectPitchHz` on 2048-sample windows (hop 1024) across the sustain range. `yinHz` is the median of valid estimates; `yinConf` is the median confidence; `centsErr = 1200·log2(yinHz/expectedHz)`.
  - Within `±centsTolerance`: ok.
  - Within `±centsTolerance` of ±1200 cents: flag `"octave-error"`.
  - Otherwise reject `"wrong-pitch"`.
  - No valid estimate, or `yinConf < minYinConfidence`: flag `"low-pitch-confidence"`.
- **Harmonic purity:** in `sustainSpectrum`, sum the energy (value²) within ±2 bins of `k·yinHz` (or `expectedHz` if YIN failed), for `k = 1..floor(fMaxHz / f0)`, and divide by the total energy. Flag `"impure"` if it's below `minHarmonicPurity` (for example, other strings ringing).
- **Verdict:** any reject means `reject`; otherwise any flag means `flag`; otherwise `accept`.
- **`expectedHz`:** `midiToHz(openMidi(s) + fret, referenceA4Hz) × 2^(openStringCents[s]/1200)`. Use 0 cents if it wasn't measured.

**`calibration/frames.ts`:**

```ts
export function extractPluckFrames(pcm: Float32Array, onsetIndex: number, sustainEndIndex: number,
  feature: FeatureConfig, cfg: CalibrationConfig, extractor: FeatureExtractor /* raw: no noise, no weights */):
  { attack: Float32Array; attackCount: number; sustain: Float32Array; sustainCount: number; sustainMean: Float32Array };
```

- **Attack frames:** window ends `e_k = onsetIndex + hop·k` for `k = 1..attackFrames`. Each window is `[e_k − fftSize, e_k)`, which needs the pre-roll.
- **Sustain frames:** window ends from `onsetIndex + sustainStartMs` stepping by `hop` while `e ≤ min(onsetIndex + sustainEndMs, sustainEndIndex)`, at most `maxSustainFrames`.
- Use a standalone `Fft` + Hann + `FeatureExtractor` on each window (no streaming state). The result is deterministic.
- Frames are **raw** (no noise subtraction, no weighting). The builder applies both. Noise subtraction and weighting are still part of the fingerprint, so changing them marks plucks stale. Re-extraction from audio is the only rebuild path implemented (5.10); raw frames keep the builder simple.

**`calibration/duplicate-pitches.ts`:**

```ts
export function duplicatePitchGroups(profile: Pick<GuitarProfile, "strings">): Array<{ midi: number; positions: Position[] }>; // groups with >= 2 positions
export function duplicatePitchPairs(profile: Pick<GuitarProfile, "strings">): Array<[Position, Position]>;                 // all pairs open[s1]+f1 === open[s2]+f2, s1 != s2
export function alternativesFor(profile: Pick<GuitarProfile, "strings">, pos: Position): Position[];
```

### 5.7 Template builder `src/lib/audio-detection/calibration/template-builder.ts`

```ts
export type TemplateBuildInput = {
  profile: Pick<ProfileRecord, "id" | "strings" | "skippedCells">;
  plucks: Array<Pick<PluckRecord, "id" | "string" | "fret" | "accepted" | "flagged" | "attackFrames" | "attackCount" | "sustainFrames" | "sustainCount" | "featureFingerprint">>;
  feature: FeatureConfig; calibration: CalibrationConfig;
  noise: { floor: Float32Array | null; rms: number; frames: Float32Array | null; n: number };
};
export type BuildReport = { K: number; P: number; missing: CellKey[]; flagged: CellKey[]; rejectedColumns: CellKey[];
  correlatedPairs: number; leakageSource: "noise-frames" | "none"; durationMs: number; warnings: string[] };
export function buildDictionary(input: TemplateBuildInput, solverFactory: (F: number, K: number) => NnlsSolver,
  onProgress?: (done: number, total: number) => void): { dictionary: CompiledDictionary; report: BuildReport };
export const BUILDER_VERSION = 1;
```

**Algorithm (deterministic: same input gives a bitwise-identical output):**
1. Use only plucks with `accepted && featureFingerprint === featureFingerprint(feature)`. Sort them by `id` for determinism.
2. **Weights `D`:**
   - `identity` → `null`.
   - `inverse-noise` → `w_k = 1/sqrt(floor_k + ε)` with `ε = 1e-3 × median(floor)`, scaled so that `median(w) = 1`. It requires a noise floor; if there's none, fall back to identity and add a warning.
3. For each position (string 6→1, fret 0→max, skipping `skippedCells`) and each variant:
   - collect its frames
   - if `feature.noiseSubtract`, apply `max(0, v − factor·floor_k)`
   - L2-normalise each frame, dropping frames with norm < 1e-9
   - aggregate per bin: `median`, or `trimmed-mean` (20 % trimmed)
   - multiply by `D`
   - record the norm, then L2-normalise
   - if the norm is < 1e-6, reject the column (`rejectedColumns`)

   A position with no columns goes in `missingPositions`. A position with any flagged-accepted pluck goes in `flaggedPositions`.
4. **Column order:** for each present position, the attack column then the sustain column (skipping a missing variant). Fill `columnMap`, `positionKeys` and `positionColumns`.
5. **Correlated pairs:** compute the cosines between columns of different positions (`AᵀA` off-diagonals). Record those above 0.98.
6. **Leakage thresholds:**
   - Create a solver `(F, K)`, load the columns, and set `silenceGateFactor: 0`; other params come from `DEFAULT_SOLVER_CONFIG`.
   - For each noise frame (raw, then noise-subtracted if enabled, then weighted): solve it and take the per-position activation `a_p = Σ variant coefficients`.
   - `leakageThresholds[p] = percentile99(a_p)`, floored at 1e-9. With no noise frames, use 0 and add the warning `"no-noise-frames"`.
7. `noiseNorm` is the L2 norm of the weighted (noise-subtracted if enabled) median noise vector.
8. Fill the remaining `CompiledDictionary` fields. `id = uuid`. `createdAt` is supplied by the caller in tests to keep them deterministic.

### 5.8 Worker protocol additions (append to `worker/protocol.ts`)

```ts
// inbound
| { type: "measureNoise"; requestId: number; durationMs: number }               // default 2000
| { type: "pitchProbe"; enabled: boolean }
| { type: "calibration.begin"; requestId: number; position: Position; intensity: Intensity; expectedHz: number;
    armDelayMs: number; noiseRms: number; noiseFloor: Float32Array | null; cfg: CalibrationConfig }
| { type: "calibration.cancel" }
| { type: "extractFromAudio"; requestId: number; feature: FeatureConfig; cfg: CalibrationConfig;
    items: Array<{ pluckId: string; pcm: Int16Array; onsetIndex: number; sustainEndIndex: number }> }
| { type: "buildDictionary"; requestId: number; input: TemplateBuildInput }
| { type: "loadDictionary"; requestId: number; dictionary: CompiledDictionary }   // replaces M1B loadSyntheticDictionary
// outbound
| { type: "noise"; requestId: number; spectrum: Float32Array; rms: number; frames: Float32Array; n: number }
| { type: "pitch"; hz: number | null; confidence: number; rms: number; timeMs: number }
| { type: "calibration.armed"; requestId: number }
| { type: "calibration.pluck"; requestId: number; position: Position; intensity: Intensity;
    verdict: PluckVerdict; reasons: string[]; quality: PluckQuality;
    pcm: Int16Array; onsetIndex: number; sustainEndIndex: number;
    attack: Float32Array; attackCount: number; sustain: Float32Array; sustainCount: number; featureFingerprint: string }
| { type: "extracted"; requestId: number; items: Array<{ pluckId: string; attack: Float32Array; attackCount: number; sustain: Float32Array; sustainCount: number; featureFingerprint: string }> }
| { type: "buildProgress"; requestId: number; done: number; total: number }
| { type: "dictionaryBuilt"; requestId: number; dictionary: CompiledDictionary; report: BuildReport }
| { type: "dictionaryLoaded"; requestId: number; K: number; backend: SolverBackendName }
```

- Transfer all large typed arrays.
- After `calibration.pluck`, the worker **disarms**. The wizard calls `calibration.begin` again for the next prompt.
- `loadDictionary` calls `setWeights(dictionary.weights)` and `setNoiseFloor(session floor or dictionary.noiseFloor)` on the extractor, then `solver.setNoiseNorm(dictionary.noiseNorm)`.
- Add matching typed methods to `NnlsWorkerClient`:
  - `measureNoise`, `setPitchProbe`, `beginCalibration` (returns a promise of the pluck result, cancellable)
  - `extractFromAudio`, `buildDictionary`, `loadDictionary`

### 5.9 Import/export `profiles/export.ts`, `profiles/import.ts`

**Export file format** (`<name>.mesician-profile.json`):
```json
{
  "format": "mesician-profile", "schemaVersion": 1, "appVersion": "<package.json version>", "exportedAt": "ISO",
  "featureFingerprint": "f1-…", "featureConfig": { … },
  "profile": { …ProfileRecord without typed arrays… , "noiseFloor_b64": "…" },
  "dictionary": { …CompiledDictionary metadata…, "columns_b64": "…", "columnNorms_b64": "…", "positionColumns_b64": "…",
                  "weights_b64": null, "noiseFloor_b64": "…", "leakageThresholds_b64": "…" },
  "plucks": [ { …PluckRecord metadata…, "attackFrames_b64": "…", "sustainFrames_b64": "…" } ],   // optional (checkbox)
  "audio":  [ { …AudioRecord metadata…, "pcm_b64": "…" } ]                                         // optional (checkbox)
}
```

```ts
export async function exportProfile(repo: ProfileRepository, id: string, opts: { includePlucks: boolean; includeAudio: boolean }): Promise<Blob>;
export function typedToB64(a: Float32Array | Int16Array | Int32Array): string;   // little-endian, chunked (32 KB) btoa
export function b64ToFloat32(s: string): Float32Array; /* + b64ToInt16, b64ToInt32 */
export type ImportPreview = { file: ParsedProfileFile; idConflict: boolean; compatible: boolean; counts: { plucks: number; audio: number; K: number }; sizeBytes: number };
export async function previewImport(file: File, repo: ProfileRepository, currentFingerprint: string): Promise<ImportPreview>;
export async function commitImport(preview: ImportPreview, repo: ProfileRepository, opts: { asCopy: boolean }): Promise<ProfileRecord>;
```

- Assert the platform is little-endian at module load and throw if it isn't.
- **`appVersion`:** `import pkg from "../../../../package.json"` (resolveJsonModule), reading `pkg.version`.

**Validation in `previewImport`** (reject with a specific message on failure):
- the file is ≤ 150 MB (check `file.size` **before** reading)
- the JSON parses
- `format` and `schemaVersion === 1`
- zod schema
- `columns.length === F·K`, `columnMap.length === K` and `positionColumns.length === 2·positionKeys.length`
- every float is finite; `columns` and `leakageThresholds` are ≥ 0
- every `openMidi` is in 20..90, `maxFret` is in 0..30, and string numbers are 1..6 with no duplicates
- the pluck frame lengths equal `count × F`
- `compatible = featureFingerprint === current`. Incompatible profiles still import, but get status `incompatible`; they can be rebuilt from audio if it was included.

**`commitImport`:**
- If `idConflict && !asCopy`, throw. The UI must offer "Import as copy"; never overwrite silently.
- `asCopy` creates new UUIDs for the profile, plucks, audio and dictionary, remaps all references, and appends " (imported)" to the name.

### 5.10 Rebuild from stored audio

`profiles/rebuild.ts` is new; add it to the module map. It runs on the main thread and orchestrates the repository and the worker:

```ts
export async function rebuildProfile(repo: ProfileRepository, client: NnlsWorkerClient, profileId: string,
  feature: FeatureConfig, cfg: CalibrationConfig, onProgress?: (stage: "extract" | "build", done: number, total: number) => void):
  Promise<{ dictionary: CompiledDictionary; report: BuildReport; needsRecapture: CellKey[] }>;
```

1. Load the plucks with a stale `featureFingerprint`.
2. For plucks with audio, send `extractFromAudio` in batches of 32 and save the updated frames and fingerprint.
3. Plucks without audio get `needsRecapture = true` (their cells show as needing recapture).
4. Recompute the noise floor: if the profile has no floor for the new fingerprint, ask the user for a 2 s silence capture (M2B UI). Raw noise frames can't be re-derived without stored noise audio, so **also store the 2 s noise capture as an `AudioRecord`** (with `pluckId: "noise"`) when `storeAudio` is on.
5. Then `buildDictionary`, `saveDictionary`, update `profile.featureFingerprint` and recompute the status.

## 6. Step-by-step todos

- [ ] **M2A-01 DB schema**
  - Files: `profiles/schema.ts` (types only in this step), `profiles/db.ts`, `profiles/db.test.ts`
  - Steps: implement 5.1 types and 5.2.
  - Done when: with `fake-indexeddb/auto`, the DB opens with the 6 stores and their indexes. Reopening is memoised. `toStorageError` maps `QuotaExceededError` to `quota`.
  - Tests: as listed.
- [ ] **M2A-02 Repository CRUD, duplicate and cascade**
  - Files: `profiles/repository.ts`, `repository.test.ts`
  - Steps: implement 5.3.
  - Done when the tests cover:
    - create, get, list (order)
    - `savePluck` with audio is atomic: simulate a failure by making the audio put throw, and check no pluck is written
    - duplicate deep-copies with new ids and remapped `audioId`/`dictionaryId`
    - delete cascades
    - `deleteStoredAudio` clears the references
  - Tests: as listed.
- [ ] **M2A-03 Status derivation and coverage**
  - Files: `profiles/status.ts`, `status.test.ts`
  - Steps: implement 5.4.
  - Done when: a table-driven test covers every cell state and every profile status, including `incompatible` from both causes.
  - Tests: as listed.
- [ ] **M2A-04 Persistence and quota helpers**
  - Files: `profiles/persistence.ts`
  - Steps: implement 5.5.
  - Done when: it works in Chrome (manual check: `persist()` result shown in a console log in the dev route). The estimate function is unit-tested.
  - Tests: `persistence.test.ts` for `estimateProfileBytes`.
- [ ] **M2A-05 Zod schema and export**
  - Files: `profiles/schema.ts` (zod part), `profiles/export.ts`, `export.test.ts`
  - Steps: implement 5.9 export and the base64 helpers.
  - Done when: a base64 round-trip is bit-exact for Float32/Int16/Int32 (including NaN payloads, which are allowed in the round-trip test only). Exporting a fixture profile produces JSON that validates against the zod schema.
  - Tests: as listed.
- [ ] **M2A-06 Import validation and import-as-copy**
  - Files: `profiles/import.ts`, `import.test.ts`
  - Steps: implement 5.9 import.
  - Done when:
    - export → import into an empty DB → export again is semantically identical (ignoring `exportedAt`)
    - each validation failure has its own test and message
    - an id conflict throws without `asCopy`
    - `asCopy` remaps every id
    - an oversize file is rejected before reading
  - Tests: as listed.
- [ ] **M2A-07 Noise measurement and pitch probe**
  - Files: `calibration/noise.ts`, `noise.test.ts`, `worker/nnls.worker.ts`, `protocol.ts`, `nnls-worker-client.ts`
  - Steps: implement `NoiseMeasurer`, the `measureNoise`/`noise` messages, the `pitchProbe`/`pitch` messages, and `FeatureFrontend.setSampleTap`.
  - Done when: on synthetic white noise the per-bin median is within 10 % of the analytic expectation and the RMS is within 2 %. In the smoke panel, the probe reads 110 Hz ±5 cents for a synthetic A2 (offline) and is close to the true pitch for a real A string (manual).
  - Tests: `noise.test.ts`. Manual check of the probe.
- [ ] **M2A-08 Segmenter**
  - Files: `calibration/segmenter.ts`, `segmenter.test.ts`
  - Steps: implement 5.6 (segmenter).
  - Done when:
    - one synthetic pluck yields one capture with `onsetIndex === preRoll` (±1 hop) and length `preRoll + 1200 ms`
    - onsets before `arm + armDelayMs` are ignored
    - a second strong pluck at +300 ms sets `secondOnset`
    - a second pluck at +800 ms truncates the capture at about 780 ms
    - a weak second onset (flux ratio 0.3) is ignored
  - Tests: as listed (use `synthPluck` and drive the segmenter through a `FeatureFrontend` to get real onsets).
- [ ] **M2A-09 Quality rules**
  - Files: `calibration/quality.ts`, `quality.test.ts`
  - Steps: implement 5.6 (quality).
  - Done when there's a test per reason code: clipped, double-pluck, low-snr, short-sustain, wrong-pitch, octave-error, low-pitch-confidence, impure, plus a clean accept. `expectedHz` respects `referenceA4Hz` and `openStringCents`.
  - Tests: as listed (synthetic signals).
- [ ] **M2A-10 Attack/sustain frame extraction**
  - Files: `calibration/frames.ts`, `frames.test.ts`
  - Steps: implement 5.6 (frames).
  - Done when:
    - a capture with full pre-roll yields exactly `attackFrames` attack frames and `min(maxSustainFrames, available)` sustain frames
    - frames equal the `FeatureFrontend` output for the same window ends on the same signal (within 1e-6 relative; the high-pass state differs at the start, so compare on a signal that starts with ≥ 1 s of silence)
    - the output is deterministic
  - Tests: as listed.
- [ ] **M2A-11 Duplicate pitches**
  - Files: `calibration/duplicate-pitches.ts`, `duplicate-pitches.test.ts`
  - Steps: implement 5.6 (duplicates).
  - Done when: standard tuning with 21 frets gives E4 (MIDI 64) = {1:0, 2:5, 3:9, 4:14, 5:19}; 6:24 is excluded because it's beyond fret 21. E2 (MIDI 40) has a single position, so there is no group. Drop D changes the groups that involve string 6.
  - Tests: as listed.
- [ ] **M2A-12 Template builder**
  - Files: `calibration/template-builder.ts`, `template-builder.test.ts`, the worker `buildDictionary` handler
  - Steps: implement 5.7 steps 1–5 and 7–8.
  - Done when: on synthetic plucks for a 3-fret toy profile (18 cells, 3 intensities), K equals 2 × the cells present. Columns have unit norm. A skipped cell is absent. A cell with only rejected plucks goes in `missingPositions`. Duplicate-pitch positions get `correlatedPairs` entries when their synthetic spectra are near-identical. Two runs are bitwise identical. Median and trimmed mean both work.
  - Tests: as listed.
- [ ] **M2A-13 Leakage thresholds**
  - Files: `template-builder.ts` (step 6), tests
  - Steps: implement 5.7 step 6.
  - Done when: thresholds are positive and finite for noise frames. With no noise frames, the thresholds are 0 and a warning is set. Solving fresh noise frames through the built dictionary gives activations above `threshold × 2` in fewer than 1 % of position-frames (synthetic check).
  - Tests: as listed.
- [ ] **M2A-14 Rebuild from stored audio**
  - Files: `profiles/rebuild.ts`, `rebuild.test.ts` (with a fake worker client that calls the pure functions directly), the worker `extractFromAudio` handler
  - Steps: implement 5.10.
  - Done when: changing `fftSize` 4096→8192 in a test re-extracts every pluck with audio, flags plucks without audio as `needsRecapture`, builds a dictionary with the new fingerprint and sets status `draft` (or `ready` if complete).
  - Tests: as listed.

## 7. Verification

`npm run lint`, `npx tsc --noEmit`, `npm run test`, `npm run build`. Manual: the noise measurement and pitch probe through the smoke panel on desktop and on Android with iRig.

## 8. Exit criteria

- All profile, import/export, calibration and builder tests pass under `fake-indexeddb`, with synthetic audio.
- The worker can capture, assess and extract a real pluck, driven from a temporary button in the smoke panel ("Capture one pluck at 5:0 normal"). It shows the verdict, reasons and quality numbers on desktop and on Android.
- A dictionary built from synthetic plucks loads into the worker solver (`dictionaryLoaded`).

## 9. Findings log (fill in)

- iRig input RMS for a normal pluck (sustain) / noise RMS / SNR dB: not measured in this session. The smoke panel can capture one pluck at 5:0, but no iRig was attached.
- YIN gate issues (MIN_RMS) observed? Change made? No. `MIN_RMS` stays `0.01`. A synthetic A2 (`synthPluck` MIDI 45) reads about 110.49 Hz, roughly 8 cents sharp, from the shared YIN parabolic step. That is inside a semitone and was left unchanged.
- Storage estimate after one full profile with audio: `estimateProfileBytes(132)` is 91,954,368 bytes (6 strings, frets 0–21, 3 intensities, audio stored). The figure is the formula, not a measured IndexedDB usage.

## 10. Risks and gotchas

- **IndexedDB on Android can be evicted** under storage pressure unless `persist()` is granted. The installed PWA usually gets it granted. Show the state in the UI (M2B).
- **Typed arrays in IndexedDB are cloned on read.** Large profiles (about 400 plucks) take seconds to read. `listPlucks` should be used only where needed; coverage only needs metadata, so consider a projection later if it's slow, and document it.
- **The chime and button taps can trigger onsets with a mic input.** That's why `armDelayMs` exists (default in M2B: chime duration + 150 ms). With the iRig this is mostly a non-issue.
- **Main-thread-only DB access.** Don't call the repository from the worker.
- **Determinism** requires sorted inputs and no `Date.now()` inside the builder. The caller passes `createdAt`.
- **Thresholds are initial values** (tuned in M4). Never present the quality gates as validated accuracy.

## 11. Handoff

- **Storage:**
  - `openDetectorDb`, `StorageError`, `createProfileRepository` / `ProfileRepository`
  - `computeCoverage`, `deriveProfileStatus`, `CellState`, `SlotState`
  - `requestPersistentStorage`, `getStorageEstimate`, `estimateProfileBytes`
  - `exportProfile`, `previewImport`, `commitImport`, the base64 helpers, `rebuildProfile`
- **Types:** `ProfileRecord`, `PluckRecord`, `PluckQuality`, `PluckVerdict`, `AudioRecord`, `CompiledDictionary`, `SessionRecord`, `TraceRecord`, `CellKey`, `TemplateBuildInput`, `BuildReport`.
- **Calibration:** `NoiseMeasurer`, `PluckSegmenter`, `CapturedPluck`, `assessPluck`, `extractPluckFrames`, `duplicatePitchGroups`/`duplicatePitchPairs`/`alternativesFor`, `buildDictionary`, `BUILDER_VERSION`.
- **Worker messages and client methods:** noise, pitch probe, calibration, extract, build, `loadDictionary`. `FeatureFrontend.setSampleTap`.
- **For M3A:** `CompiledDictionary.positionColumns`, `positionKeys`, `leakageThresholds` (multiply by `absMinFactor`), `correlatedPairs`, and `alternativesFor` for same-pitch checks.
