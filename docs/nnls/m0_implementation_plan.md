# M0 — Foundation (tests, flag, routes, shared types and config)

Status: Done
Last updated: 2026-12-13
Links: [README](README.md) · [Requirements draft](requirements_draft.md) · Previous: [Phase 0](phase0_implementation_plan.md) (independent) · Next: [M1A](m1a_implementation_plan.md)

## 1. Goal and outcome

Lay the groundwork every later phase depends on:
- a working **Vitest** setup
- the `idb` dependency
- a **feature flag** and auth-gated **dev routes** for the playground, calibration and refresh
- the canonical **shared types**, **zod config schemas with defaults**, **tuning helpers** and the **feature fingerprint**

There is no audio work in this phase.

## 2. Prerequisites

- None (Phase 0 is independent).
- Tools: Node 24 / npm.

## 3. Context: current code

- [package.json](../../package.json): Next 15.5 (`next dev --turbopack`), React 19, zod 4 (`zod@^4.3.6`), `uuid`, `tonal` (note names ↔ MIDI), `tsx` (dev). There is **no test runner** and no `test` script.
- [tsconfig.json](../../tsconfig.json): `strict`, `moduleResolution: bundler`, path alias `@/*` → `./src/*`, `target: ES2017`.
- [eslint.config.mjs](../../eslint.config.mjs): `next/core-web-vitals` + `next/typescript`.
- Auth: `getSession()` from [src/lib/auth/session.ts](../../src/lib/auth/session.ts). Pattern used by [src/app/exercises/note-selection/page.tsx](../../src/app/exercises/note-selection/page.tsx):

```tsx
export default async function NoteSelectionPage() {
  const session = await getSession();
  if (!session) redirect("/login");
  return (<div className="max-w-3xl mx-auto"><NoteGameShellLoader /></div>);
}
```

  Client-only components are loaded through a small `"use client"` loader using `next/dynamic` with `ssr:false` (see `NoteGameShellLoader.tsx`).
- Navigation: [src/components/Nav.tsx](../../src/components/Nav.tsx). **Do not** add the dev routes here.
- Env: `.env.example` lists public and server variables. `NEXT_PUBLIC_*` values are inlined at build time.
- Existing config pattern to mirror: [src/config/pitchDetection.config.ts](../../src/config/pitchDetection.config.ts) (zod schema + defaults + `parse`).
- Tuning presets: [src/lib/tuner/tuning-presets.ts](../../src/lib/tuner/tuning-presets.ts). `TUNING_PRESETS[i].strings` lists notes **low → high** (string 6 → 1), for example `["E2","A2","D3","G3","B3","E4"]`.
- Existing string convention: [src/lib/scoring/pitch.ts](../../src/lib/scoring/pitch.ts) `openStringMidi(tuning, gpString)` (string 1 = high E, tuning index 0 = string 6).

## 4. Scope and non-goals

- In scope: dev tooling, routes, flag, shared types/config/tuning/fingerprint, unit tests.
- Non-goals: any DSP, worker or UI beyond placeholder pages. Do not touch existing detection code.

## 5. Design

### 5.1 Dependencies and scripts

- devDependencies: `vitest` (latest 3.x), `fake-indexeddb` (latest).
- dependencies: `idb` (latest 8.x).
- `package.json` scripts (add; keep the existing ones):

```json
"test": "vitest run",
"test:watch": "vitest",
"wasm:build": "bash scripts/build-nnls-wasm.sh",
"wasm:check": "bash scripts/build-nnls-wasm.sh --check",
"nnls:bench": "tsx scripts/nnls/benchmark.ts",
"nnls:bench-solver": "tsx scripts/nnls/benchmark-solver.ts"
```

  The `wasm:*` and `nnls:*` targets get their scripts in M1B and M4. Adding the script entries now is fine.
- `vitest.config.ts`:

```ts
import path from "node:path";
import { defineConfig } from "vitest/config";
export default defineConfig({
  resolve: { alias: { "@": path.resolve(import.meta.dirname, "src") } },
  test: { environment: "node", include: ["src/**/*.test.ts", "scripts/**/*.test.ts"], testTimeout: 20_000 },
});
```

`import.meta.dirname` is the config file's directory. This repo's `tsconfig` uses `module: esnext`, which does not define a global `__dirname`.

- Test file convention: co-located `*.test.ts` next to the module (for example `src/lib/audio-detection/shared/tuning.test.ts`). Fixtures live in `__fixtures__/` directories.

### 5.2 Feature flag and routes

- Env var `NEXT_PUBLIC_ENABLE_NNLS_PLAYGROUND` (`"1"` enables). Add it to `.env.example` with a comment.
- Helper `src/lib/audio-detection/shared/flags.ts`:

```ts
export function isNnlsPlaygroundEnabled(): boolean {
  return process.env.NEXT_PUBLIC_ENABLE_NNLS_PLAYGROUND === "1";
}
```

- Routes (server components):
  - `src/app/dev/detector/nnls/page.tsx`: the playground (placeholder text "NNLS playground — coming in M1A/M3B")
  - `src/app/dev/detector/nnls/calibrate/page.tsx`: the calibration wizard (placeholder)
  - `src/app/dev/detector/nnls/refresh/page.tsx`: the per-session refresh (placeholder)
  - Each does the following, and exports `metadata` with `robots: { index: false }`:

```tsx
import { notFound, redirect } from "next/navigation";
import { getSession } from "@/lib/auth/session";
import { isNnlsPlaygroundEnabled } from "@/lib/audio-detection/shared/flags";
export default async function Page() {
  if (!isNnlsPlaygroundEnabled()) notFound();
  const session = await getSession();
  if (!session) redirect("/login");
  return <div className="max-w-6xl mx-auto p-4">…placeholder…</div>;
}
```

  - Optional `src/app/dev/detector/nnls/layout.tsx` with a small sub-nav (Playground · Calibrate · Refresh).

### 5.3 Shared types (`src/lib/audio-detection/shared/types.ts`)

These are canonical; later docs reference them by name. Don't modify [src/lib/detection/types.ts](../../src/lib/detection/types.ts), which has the Basic Pitch `DetectedNote`.

```ts
export type StringNumber = 1 | 2 | 3 | 4 | 5 | 6;        // 1 = highest string
export type Position = { string: StringNumber; fret: number; pitchMidi: number };
export type PositionState = "candidate" | "confirmed" | "ambiguous" | "rejected";
export type PositionEvidence = Position & {
  activation: number;          // summed variant coefficients (feature units)
  relActivation: number;       // activation / ||b||
  matchScore: number;          // heuristic in [0,1], NOT a probability
  margin: number;              // relative margin vs best competitor
  state: PositionState;
  reason?: string;             // e.g. "below-leakage", "same-pitch-ambiguous", "residual-high"
};
export type ScoreKind = "heuristic" | "calibrated";
export type PositionStatus = "verified" | "unverified" | "unsupported";
export type DetectorSource = "basicpitch" | "nnls";

export interface DetectorNote {
  id: string;                  // stable for the lifetime of the note
  pitchMidi: number;
  startMs: number;             // ctx-time ms, sample-derived
  endMs?: number;
  source: DetectorSource;
  position?: Position;         // only when positionStatus === "verified"
  alternatives?: PositionEvidence[];
  positionStatus: PositionStatus;
  amplitude?: number;
  matchScore?: number;
  scoreKind?: ScoreKind;
  centsDeviation?: number;     // omitted until independently estimated
  emittedAtMs: number;         // performance.now() at emission
  endReason?: "release" | "reattack" | "gap" | "stop";
}
export type ChordEvent = { id: string; noteIds: string[]; startMs: number; spreadMs: number; emittedAtMs: number };

export type FrameTimings = { featureMs: number; solverMs: number; decodeMs: number };
export type SolverStatus = "ok" | "silent" | "budget" | "maxIter" | "invalid";
export type SolverBackendName = "wasm-simd" | "wasm-scalar" | "ts";
export interface AnalysisFrame {
  frameIndex: number;
  startSample: number;         // analysis-rate (22050) sample index, inclusive
  endSample: number;           // exclusive
  sourceEndSample: number;     // source-rate sample index matching endSample
  timeMs: number;              // ctx-time ms of the analysis window end
  observed?: Float32Array;     // F, optional (captured on demand)
  reconstructed?: Float32Array;// F, optional
  activations: Float32Array;   // K, column order of the dictionary
  positions: PositionEvidence[];
  relativeResidual: number;
  objective: number;
  iterations: number;
  converged: boolean;
  solverStatus: SolverStatus;
  timings: FrameTimings;
  gapBefore: boolean;
}

export type InstrumentType = "acoustic" | "electric";
export type ProfileStatus = "draft" | "ready" | "incompatible";
export type ProfileString = { string: StringNumber; openMidi: number; maxFret: number };
export interface GuitarProfile {
  id: string;                  // uuid v4
  name: string;
  schemaVersion: 1;
  instrumentType: InstrumentType;
  strings: ProfileString[];    // always 6 entries, ordered string 6 -> 1
  referenceA4Hz: number;       // default 440
  input: { deviceId?: string; deviceLabel?: string; channel: 0 | 1 | "mix"; description?: string };
  setup: { pickup?: string; tone?: string; micPlacement?: string; notes?: string };
  inputGain: number;           // software gain applied in worker (default 1)
  openStringCents?: number[];  // measured at input check, string 6 -> 1
  featureFingerprint: string;
  dictionaryId?: string;
  status: ProfileStatus;
  createdAt: string;           // ISO
  updatedAt: string;
}
export type TemplateVariant = "attack" | "sustain";
export type ColumnInfo = { string: StringNumber; fret: number; variant: TemplateVariant };
export type Intensity = "soft" | "normal" | "hard";
```

### 5.4 Config schemas (`src/lib/audio-detection/shared/config.ts`)

zod schemas plus exported `DEFAULT_*` objects and `parse*` helpers. **The defaults are canonical**; they must match the README.

```ts
export const FeatureConfigSchema = z.object({
  analysisRate: z.literal(22050),
  fftSize: z.union([z.literal(2048), z.literal(4096), z.literal(8192)]),
  hop: z.number().int().min(128).max(4096),
  window: z.literal("hann-periodic"),
  fMinHz: z.number().min(20).max(500),
  fMaxHz: z.number().min(1000).max(11000),
  representation: z.enum(["magnitude", "power"]),
  highpassHz: z.number().min(0).max(80),
  noiseSubtract: z.boolean(),
  noiseSubtractFactor: z.number().min(0).max(4),
  weighting: z.enum(["identity", "inverse-noise"]),
  preprocVersion: z.literal(1),
});
export const DEFAULT_FEATURE_CONFIG: FeatureConfig = {
  analysisRate: 22050, fftSize: 4096, hop: 512, window: "hann-periodic",
  fMinHz: 40, fMaxHz: 8000, representation: "magnitude", highpassHz: 30,
  noiseSubtract: false, noiseSubtractFactor: 1.0, weighting: "identity", preprocVersion: 1,
};
// SolverConfigSchema / DEFAULT_SOLVER_CONFIG:
//   backend: "auto"|"wasm-simd"|"wasm-scalar"|"ts" = "auto"; lambdaMode: "relative"|"absolute" = "relative";
//   alpha 0.02 (0..1); lambdaAbs 0 (>=0); maxSweeps 30 (1..500); tol 1e-3 (1e-8..1e-1);
//   timeBudgetMs 8 (0.5..100); silenceGateFactor 3 (0..20)
// DecoderConfigSchema / DEFAULT_DECODER_CONFIG:
//   relMin 0.05; absMinFactor 2; stringMargin 0.15; residualMax 0.6; ambiguityDelta 0.02;
//   maxPositions 6 (1..6); relRef 0.3; marginRef 0.5; inspectionRel 0.02
// TrackerConfigSchema / DEFAULT_TRACKER_CONFIG:
//   onFrames 2; offFrames 3; enterScore 0.5; exitScore 0.3 (must be < enterScore, enforce via .refine);
//   strumWindowMs 120; reattackRatio 1.5; onsetBackdateMs 120; gapGraceFrames 2
// CalibrationConfigSchema / DEFAULT_CALIBRATION_CONFIG:
//   pluckPreMs 50; pluckPostMs 1200; maxPeak 0.98; minSnrDb 20; minSustainMs 300;
//   secondOnsetWindowMs 600; secondOnsetFluxRatio 0.5; centsTolerance 35; minYinConfidence 0.8;
//   minHarmonicPurity 0.5; attackFrames 4; sustainStartMs 250; sustainEndMs 900;
//   maxSustainFrames 24; aggregate "median"|"trimmed-mean" = "median"; storeAudio true
export type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K] };
export type DetectorConfig = { feature: FeatureConfig; solver: SolverConfig; decoder: DecoderConfig; tracker: TrackerConfig };
export const DEFAULT_DETECTOR_CONFIG: DetectorConfig;
export function mergeDetectorConfig(base: DetectorConfig, partial: DeepPartial<DetectorConfig>): DetectorConfig; // validates
```

Note that `featureBinRange` (5.6) also enforces `fMinHz < fMaxHz < analysisRate/2`.

### 5.5 Tuning helpers (`src/lib/audio-detection/shared/tuning.ts`)

```ts
export const STANDARD_OPEN_MIDI = [40, 45, 50, 55, 59, 64] as const; // string 6 -> 1
export function stringIndexLowToHigh(string: StringNumber): number;   // 6 -> 0 … 1 -> 5
export function openMidi(profile: Pick<GuitarProfile, "strings">, string: StringNumber): number;
export function midiAt(profile: Pick<GuitarProfile, "strings">, string: StringNumber, fret: number): number;
export function positionsForProfile(profile: Pick<GuitarProfile, "strings">): Position[]; // string 6->1, fret 0->maxFret
export function positionKey(p: { string: number; fret: number }): string;              // "6:3"
export function parsePositionKey(key: string): { string: StringNumber; fret: number };
export function noteName(midi: number): string;                                       // via tonal, e.g. "G#3"
export function midiToHz(midi: number, a4Hz?: number): number;
export function presetToOpenMidi(presetId: string): number[];                         // from TUNING_PRESETS, string 6 -> 1
export function defaultProfileStrings(openMidi?: readonly number[], maxFret?: number): ProfileString[]; // default 21
```

- `positionsForProfile` never yields a fret above that string's `maxFret`. A 21-fret profile gives 132 positions, 22 frets gives 138, and 24 gives 150.

### 5.6 Fingerprint (`src/lib/audio-detection/shared/fingerprint.ts`)

```ts
export function featureBinRange(cfg: FeatureConfig): { binLo: number; binHi: number; F: number };
// binLo = ceil(fMinHz * fftSize / analysisRate); binHi = floor(fMaxHz * fftSize / analysisRate); F = binHi - binLo + 1
// defaults => binLo 8, binHi 1486, F 1479
export function canonicalFeatureJson(cfg: FeatureConfig): string;  // sorted keys + bin range, EXCLUDING `hop`
export async function featureFingerprint(cfg: FeatureConfig): Promise<string>; // "f1-" + sha256 hex (crypto.subtle)
export function fnv1a32(s: string): string;                        // sync fallback/testing helper
```

- Node 24 provides `globalThis.crypto.subtle`, so tests can use the async SHA-256 directly.

## 6. Step-by-step todos

Phase 0 shipped before Vitest existed. When M0-01 lands, add these tests (there was no runner to put them in during Phase 0):

- `src/lib/audio/open-audio-input.test.ts` — `withTimeout` resolves, rejects with the original error, and times out as an `AudioInputError` whose `stage` is the stage passed in. `describeAudioInputError` maps each code, including the getUserMedia timeout copy: "Microphone permission prompt timed out — tap Retry and allow the mic."
- `src/lib/exercises/note-selection/mono-pitch-fallback.test.ts` — drive `MonoPitchFallbackDetector` with a fake `requestPcmTail` and synthetic sine PCM. A sustained note emits one `NoteOnEvent`. After RMS falls below half that note's peak, the same pitch can emit again. A pitch change emits without waiting for that RMS drop.

- [x] **M0-01 Vitest setup**
  - Files: `package.json`, `vitest.config.ts`, `src/lib/audio-detection/shared/sanity.test.ts` (delete after M0-06 if redundant)
  - Steps: install `vitest`, add the scripts and config (5.1).
  - Done when: `npm run test` runs and passes a trivial test that imports through the `@/` alias.
  - Tests: the sanity test.
- [x] **M0-02 Storage dependencies**
  - Files: `package.json`
  - Steps: `npm i idb` and `npm i -D fake-indexeddb`.
  - Done when: both resolve. `npm run build` still passes.
  - Tests: none.
- [x] **M0-03 Feature flag**
  - Files: `.env.example`, `src/lib/audio-detection/shared/flags.ts`
  - Steps: 5.2. Document that the flag needs a rebuild (it's inlined at build time).
  - Done when: the helper returns true only for `"1"`.
  - Tests: `flags.test.ts` with `vi.stubEnv`.
- [x] **M0-04 Gated route skeletons**
  - Files: the three `page.tsx` files and the optional `layout.tsx` under `src/app/dev/detector/nnls/`
  - Steps: 5.2.
  - Done when: with the flag off, every route returns 404. With the flag on and logged out, it redirects to `/login`. Logged in, the placeholder renders. Nothing links to them from `Nav.tsx`.
  - Tests: manual in `npm run dev`.
- [x] **M0-05 Shared types**
  - Files: `src/lib/audio-detection/shared/types.ts`
  - Steps: 5.3 verbatim (add JSDoc).
  - Done when: tsc passes.
  - Tests: none (types only).
- [x] **M0-06 Config schemas**
  - Files: `src/lib/audio-detection/shared/config.ts`, `config.test.ts`
  - Steps: 5.4. Implement `mergeDetectorConfig` with deep-partial merge plus validation.
  - Done when: every default parses. Invalid values (`exitScore >= enterScore`, `fMaxHz > 11025`) throw.
  - Tests: defaults parse, merge overrides one field, the invalid cases throw.
- [x] **M0-07 Tuning helpers**
  - Files: `src/lib/audio-detection/shared/tuning.ts`, `tuning.test.ts`
  - Steps: 5.5.
  - Done when: the tests pass.
  - Tests:
    - standard `midiAt(6,0)=40`, `midiAt(1,0)=64`, `midiAt(5,5)=50`
    - counts 132/138/150 for 21/22/24 frets
    - per-string maxFret respected (for example string 1 maxFret 24, others 21)
    - `positionKey`/`parsePositionKey` round-trip
    - `presetToOpenMidi("drop-d")[0] === 38`
    - `noteName(40) === "E2"`
- [x] **M0-08 Fingerprint**
  - Files: `src/lib/audio-detection/shared/fingerprint.ts`, `fingerprint.test.ts`
  - Steps: 5.6.
  - Done when: the defaults give `{binLo:8, binHi:1486, F:1479}`. The same config gives the same fingerprint. Changing `hop` does **not** change it (the draft allows hop changes without a rebuild, because each frame's features are identical). Changing `representation`, `fftSize`, `fMinHz`, `weighting` or `highpassHz` does change it. Key order doesn't matter.
  - Tests: as listed.
- [x] **M0-09 Docs/status**
  - Files: `docs/nnls/README.md` (status board), this doc
  - Steps: mark M0 Done. Note any deviations.
  - Done when: the docs are updated.

## 7. Verification

`npm run lint`, `npx tsc --noEmit`, `npm run test`, `npm run build`. Manual route gating checks (M0-04).

## 8. Exit criteria

- Vitest runs in CI-like conditions (`npm run test`, exit code 0).
- The routes are gated by both the flag and auth.
- The shared modules exist with passing tests, and their names and defaults match the README.

## 9. Risks and gotchas

- **zod 4 API differences from zod 3:** for example, `z.object().strict()` and error formatting. Check against the installed version, like `src/config/pitchDetection.config.ts` does.
- **`process.env.NEXT_PUBLIC_*` in client code is replaced at build time.** In server components it's read at runtime. The helper works in both, but the flag must be set at **build** time for the deployed image.
- **Don't put browser-only APIs** (`window`, `AudioContext`) in `shared/`. It must stay importable from Node tests and the worker.

## 10. Deviations

- Vitest's config uses `import.meta.dirname` (see 5.1). The M0-01 sanity test was removed once `config.test.ts` imported through `@/`.
- `FeatureConfigSchema` refines `fMinHz < fMaxHz < analysisRate / 2`, and `featureBinRange` throws on the same inequality. `TrackerConfigSchema` refines `exitScore < enterScore`. Frame counts, `maxSweeps`, and `maxPositions` are integers. Other numeric fields stay unbounded except where 5.4 states a range.
- `fnv1a32` is FNV-1a 32-bit over UTF-8 bytes (offset `0x811c9dc5`, prime `0x01000193`), returned as 8 lowercase hex characters.
- `src/app/dev/detector/nnls/layout.tsx` applies the same flag and auth gate as the pages, so the sub-nav is not rendered on the 404. Calibrate and refresh placeholders say they are coming in M2B.
- Phase 0's deferred tests landed with the runner: `src/lib/audio/open-audio-input.test.ts` and `src/lib/exercises/note-selection/mono-pitch-fallback.test.ts`.

## 11. Handoff

- `shared/types.ts`: all types in 5.3 (canonical names).
- `shared/types.ts` also exports `SolverBackendName`. `shared/config.ts` exports `DeepPartial`.
- `shared/config.ts`: `FeatureConfig`, `SolverConfig`, `DecoderConfig`, `TrackerConfig`, `CalibrationConfig`, `DetectorConfig`, the `DEFAULT_*` objects, `parseFeatureConfig`, `parseSolverConfig`, `parseDecoderConfig`, `parseTrackerConfig`, `parseCalibrationConfig`, `mergeDetectorConfig`.
- `shared/tuning.ts`: `STANDARD_OPEN_MIDI`, `midiAt`, `positionsForProfile`, `positionKey`, `parsePositionKey`, `noteName`, `midiToHz`, `presetToOpenMidi`, `defaultProfileStrings`, `stringIndexLowToHigh`, `openMidi`.
- `shared/fingerprint.ts`: `featureBinRange`, `featureFingerprint`, `canonicalFeatureJson`, `fnv1a32`.
- `shared/flags.ts`: `isNnlsPlaygroundEnabled`.
- The routes `/dev/detector/nnls`, `/calibrate`, `/refresh` (placeholders, filled in by M1A, M2B and M3B).
- `npm run test` and the `vitest.config.ts` conventions.
