# M2B — Calibration Wizard UI, Per-Session Refresh and Profile Management

Status: Not started
Last updated: 2026-12-13
Links: [README](README.md) · [Requirements draft](requirements_draft.md) §5 · Previous: [M2A](m2a_implementation_plan.md) · Next: [M3A](m3a_implementation_plan.md)

## 1. Goal and outcome

Ship the **mobile-first, hands-free calibration wizard** at `/dev/detector/nnls/calibrate`, the **per-session refresh** at `/dev/detector/nnls/refresh`, and the **profile management UI** (list, rename, duplicate, delete, import, export). It's all built on the M2A back-end.

The intended experience on an Android phone in landscape, with an iRig and the guitar on your lap:
1. Fill in the profile setup.
2. Run the input check: level meter, a 2 s silence capture, and an open-string tuning check.
3. The phone shows a big prompt: **"String 5 · Fret 3 · SOFT"**.
4. You pluck. The app captures, checks quality, chimes and moves on automatically. The phone stays awake.
5. Rejections say why and re-prompt. Flagged plucks wait for an optional tap, while you can simply pluck again.
6. At the end, a coverage summary leads to **Build dictionary**, which produces a `ready` (or `draft`) profile.

The validation round (held-out prompts and chords) is **not** in this phase. It's [M4-01](m4_implementation_plan.md) because it needs the M3A detector.

## 2. Prerequisites

- M2A complete: repository, status and coverage, persistence, import/export, worker calibration messages, template builder, `rebuildProfile`.
- M1A/M1B: `PcmStreamCapture`, input devices, `NnlsWorkerClient` (with the M2A methods), `openAudioInput` with `deviceId`/`channelCount`.
- M0: the gated routes `/dev/detector/nnls/calibrate` and `/refresh` (placeholders), `shared/tuning.ts`.

## 3. Context: current code

- **Styling:** Tailwind CSS 4, with a dark zinc palette and emerald accents. See [src/components/tuner/TuningSelector.tsx](../../src/components/tuner/TuningSelector.tsx) for the select styling and [src/components/tuner/TunerGauge.tsx](../../src/components/tuner/TunerGauge.tsx), whose `TunerGauge({cents, noteName, inTuneProgress})` can be reused as the cents gauge.
- **Tuning presets:** [src/lib/tuner/tuning-presets.ts](../../src/lib/tuner/tuning-presets.ts) has `TUNING_PRESETS`, `getTuningPreset`, `tuningStringMidis`. The order is low→high; convert it with `presetToOpenMidi` from `shared/tuning.ts`, which returns string 6→1.
- **Wake lock:** [src/lib/hooks/use-screen-wake-lock.ts](../../src/lib/hooks/use-screen-wake-lock.ts) `useScreenWakeLock(active: boolean)`. It silently no-ops when unsupported.
- **Client-only pages:** the route `page.tsx` is a server component (flag plus session gate from M0) that renders a `"use client"` loader using `next/dynamic(..., {ssr:false})`. This mirrors `NoteGameShellLoader.tsx`.
- **Android:** the first `await` in a click handler must be `openAudioInput(...)` (user activation). HTTPS is required on the device; see the README's verification section. Device labels only appear after permission.
- Existing `StringCalibrationFlow` and the existing calibration libs are **unrelated. Don't modify them.**

## 4. Scope and non-goals

- In scope:
  - `calibration/wizard-state.ts` (a pure reducer)
  - the calibrate page and its components
  - the hands-free capture loop with chime and wake lock
  - the coverage summary and build
  - the refresh route
  - the profile management UI
  - Android landscape QA
- Non-goals:
  - the validation round (M4)
  - the playground (M3B)
  - any gameplay integration

## 5. Design

### 5.1 Files

```
src/app/dev/detector/nnls/calibrate/page.tsx        # server: gate + <CalibrateLoader/>
src/app/dev/detector/nnls/refresh/page.tsx          # server: gate + <RefreshLoader/>
src/lib/audio-detection/calibration/wizard-state.ts # pure reducer + selectors (unit-tested)
src/components/nnls-calibrate/
  CalibrateLoader.tsx        # "use client"; dynamic(() => import("./CalibrateWizard"), { ssr: false })
  CalibrateWizard.tsx        # owns AudioSession + reducer; renders the step
  useAudioSession.ts         # openAudioInput + AudioContext + PcmStreamCapture + NnlsWorkerClient lifecycle
  ProfileSetupForm.tsx
  InputCheckStep.tsx
  LevelMeter.tsx             # peak/RMS dBFS bar + clip light (also used by refresh + playground)
  FretboardGrid.tsx          # cells per string/fret with state colours
  CapturePrompt.tsx          # big prompt + status + last result
  CaptureControls.tsx        # Pause / Retake last / Skip cell / Accept flagged
  useCalibrationLoop.ts      # hands-free loop effect
  chime.ts                   # WebAudio beeps
  reasonText.ts              # reason code -> human text
  CoverageSummary.tsx
  ProfileManager.tsx         # list, rename, duplicate, delete, import/export, storage usage
  ImportDialog.tsx
  RefreshLoader.tsx, RefreshFlow.tsx
```

### 5.2 Audio session hook `useAudioSession.ts`

```ts
export type AudioSessionState = "idle" | "opening" | "running" | "error" | "device-lost";
export function useAudioSession(): {
  state: AudioSessionState; error?: { code: string; message: string };
  meter: MeterReading | null;                       // updated at ~15 Hz (OK for React: low rate)
  client: NnlsWorkerClient | null; inputs: AudioInputInfo[]; settings?: MediaTrackSettings; warnings: string[];
  start(opts: { deviceId?: string; channel: ChannelSelect; inputGain: number }): Promise<void>;  // call from click
  setChannel(ch: ChannelSelect): void;
  stop(): void;
};
```

`start`:
1. `openAudioInput({deviceId, channelCount: 2})` is the first await.
2. `PcmStreamCapture.ensureModule(ctx)`.
3. `client.init({config: DEFAULT_DETECTOR_CONFIG})`, if it isn't already initialised.
4. Create a `MessageChannel`, then `capture.connect(stream, {channel, workerPort: port1})`.
5. `client.attachCapture(port2, ctx.sampleRate, inputGain)`, then `client.startLive()`.
6. `rememberInput(...)`.
7. On `onDeviceLost`, set `state = "device-lost"` and pause the wizard loop.

Clean up on unmount: stop the tracks, close the context, detach, dispose.

### 5.3 Wizard reducer `src/lib/audio-detection/calibration/wizard-state.ts`

```ts
export type WizardStep = "setup" | "input-check" | "grid" | "summary";
export type LoopPhase = "idle" | "arming" | "listening" | "feedback" | "paused";
export interface Slot { key: CellKey; intensity: Intensity }
export interface WizardState {
  step: WizardStep;
  profileId?: string;
  order: CellKey[];                      // default: string 6 -> 1, fret 0 -> maxFret (per-string maxFret)
  intensities: Intensity[];              // ["soft", "normal", "hard"]
  coverage: Map<CellKey, CellCoverage>;  // from computeCoverage
  current?: Slot;
  phase: LoopPhase;
  last?: { pluckId?: string; slot: Slot; verdict: PluckVerdict; reasons: string[] };
  rejectStreak: number;                  // consecutive rejects on current slot
  startedAtMs?: number; activeMs: number; // active (unpaused) grid time, for "actual completion time"
}
export type WizardEvent =
  | { type: "SETUP_DONE"; profileId: string; order: CellKey[]; coverage: Map<CellKey, CellCoverage> }
  | { type: "INPUT_CHECK_DONE" }
  | { type: "ARMED" }
  | { type: "PLUCK_RESULT"; verdict: PluckVerdict; reasons: string[]; pluckId?: string; coverage: Map<CellKey, CellCoverage> }
  | { type: "FEEDBACK_DONE" }              // after feedback timer
  | { type: "ACCEPT_FLAGGED"; coverage: Map<CellKey, CellCoverage> }
  | { type: "RETAKE_LAST"; coverage: Map<CellKey, CellCoverage> }   // caller deleted last pluck
  | { type: "SKIP_CELL"; coverage: Map<CellKey, CellCoverage> }     // caller persisted skippedCells
  | { type: "SELECT_CELL"; key: CellKey }
  | { type: "PAUSE" } | { type: "RESUME" }
  | { type: "TICK"; deltaMs: number }      // 1 Hz from the component while phase !== "paused"
  | { type: "GO_SUMMARY" } | { type: "BACK_TO_GRID" } | { type: "BACK_TO_INPUT_CHECK" };
export function wizardReducer(s: WizardState, e: WizardEvent): WizardState;
export function nextOpenSlot(order: CellKey[], intensities: Intensity[], coverage: Map<CellKey, CellCoverage>, from?: Slot): Slot | undefined;
export function progress(coverage: Map<CellKey, CellCoverage>): { slotsDone: number; slotsTotal: number; cellsComplete: number; cellsTotal: number };
export const FEEDBACK_MS = { accept: 700, reject: 1400, flag: 0 /* waits; see 5.5 */ };
```

**Rules:**
- **`nextOpenSlot`:** starting at `from` (inclusive), it finds the first slot in `order × intensities` whose slot state is `none`, in cells that aren't `skipped`. It wraps around once. If there's none, it returns `undefined`, and the reducer sets `step = "summary"`.
- **Intensity order within a cell:** soft, normal, hard. The loop finishes a cell before moving to the next.
- **`PLUCK_RESULT`:**
  - `accept`: `phase = "feedback"`, reset `rejectStreak`.
  - `reject`: `phase = "feedback"`, `rejectStreak++`. When `rejectStreak ≥ 3`, the UI highlights "Skip cell" but never skips automatically.
  - `flag`: `phase = "listening"` (re-armed), with `last` kept so "Accept flagged" applies to it.
- **`FEEDBACK_DONE`:** after an accept, advance `current = nextOpenSlot(...)`. After a reject, keep the same slot. Either way, `phase = "arming"`.
- **`SELECT_CELL`:** sets `current` to the first open intensity of that cell (or `soft` if the cell is complete, which means recapture).

### 5.4 Steps

**Profile setup (`ProfileSetupForm`)** has these fields:
- name (required)
- instrument type (acoustic / electric)
- tuning preset (reuse the `TuningSelector` look), with a per-string MIDI override (note-name select E1–E4 range)
- fret count (default 21) with an optional per-string max
- A4 (default 440, range 415–466)
- input device and channel (from `useAudioSession.inputs`; requires the session to be started first, see below)
- pickup, tone and mic-placement notes

Behaviour:
- **Edit mode:** when opened with `?profile=<id>`, prefill the form. Changing the tuning or frets of an existing profile marks the affected plucks as stale. Show a confirmation, and leave the plucks in place: coverage is computed on the current cells only.
- The "Start audio" button sits at the top of the form. It's required before selecting the device, because labels need permission.
- Submit runs `repo.createProfile` or `updateProfile`, then `SETUP_DONE`.

**Input check (`InputCheckStep`)** has four parts:
1. **`LevelMeter`:** peak and RMS in dBFS, a clip light, and a target band of −30…−6 dBFS on plucks. Show warnings from `openAudioInput` (processing enabled, only 1 channel).
   - Channel picker 0/1/mix: show both channel meters if possible. A simple approach is to switch the channel and watch the meter. Text: "Use the channel your guitar is on (iRig: usually 0/left)".
   - An input gain slider (0.5–4×, stored as `profile.inputGain`).
2. **Silence capture:** "Mute strings and stay quiet: 2 s". This calls `client.measureNoise({durationMs: 2000})` and saves `noiseFloor`, `noiseRms` and `noiseFeatureFingerprint` to the profile. It also saves the noise PCM as an `AudioRecord` with `pluckId:"noise"` when `storeAudio` is on (see M2A 5.10).
   - If `noiseRms > 0.02`, warn: "Noisy input. Check cable, gain, hum".
3. **Open-string tuning:** `client.setPitchProbe(true)`. For each string 6→1, show `TunerGauge` against the profile's open MIDI plus A4. Hands-free: once the reading is stable (5 consecutive readings within ±3 cents, confidence ≥ 0.8), record the median cents and auto-advance to the next string.
   - Save the result to `openStringCents` (string 6→1).
   - If `|cents| > 20` on any string, recommend tuning and re-checking (the user can continue anyway).
4. **Guidance text:** mute the other strings with your fretting hand, don't bend, pluck at a consistent spot, and include soft, normal and hard dynamics.

**Fretboard grid (`FretboardGrid`):**
- Rows are strings 1 (top) to 6 (bottom), matching guitar tab orientation. Columns are frets 0..maxFret. In landscape on a phone, cells are at least 28 px with a horizontal scroll.
- Cell colours by `CellState`:
  - empty: zinc-800
  - partial: amber, with a 1/3 or 2/3 dot count
  - complete: emerald
  - flagged: orange outline
  - skipped: hatched or grey
  - current: a pulsing ring
- Tapping a cell dispatches `SELECT_CELL`. Long-press opens cell details: list the plucks with their quality numbers and a delete action.
- The prompt (`CapturePrompt`) sits above or beside the grid:
  - the **huge** text "String 5 · Fret 3 · SOFT"
  - the note name plus expected Hz
  - the state: Listening / Checking / ✓ Accepted / ✗ reason
  - the progress counter "123 / 396" and the active elapsed time

### 5.5 Hands-free loop `useCalibrationLoop.ts`

```ts
export function useCalibrationLoop(args: {
  state: WizardState; dispatch: (e: WizardEvent) => void;
  client: NnlsWorkerClient | null; repo: ProfileRepository; profile: ProfileRecord;
  cfg: CalibrationConfig; feature: FeatureConfig; audioCtx: AudioContext | null;
}): void;
```

1. When `step === "grid"`, `phase === "arming"` and there is a `current` slot:
   - compute `expectedHz` (M2A formula)
   - call `client.beginCalibration({position, intensity, expectedHz, armDelayMs: CHIME_MS + 150, noiseRms, noiseFloor, cfg})`
   - dispatch `ARMED` (phase becomes `listening`)
2. On the result:
   - **`accept`:** build the `PluckRecord` (`accepted:true`) and the `AudioRecord` (if `profile.storeAudio`). Run `await repo.savePluck(...)`, which is its own transaction. Recompute coverage and the profile status (`deriveProfileStatus`, `updateProfile`). Play `chime("accept")`, dispatch `PLUCK_RESULT`, then after `FEEDBACK_MS.accept` dispatch `FEEDBACK_DONE`.
   - **`flag`:** save with `accepted:false, flagged:true`. Play `chime("flag")` and dispatch `PLUCK_RESULT`, which immediately re-arms. The next accepted pluck for the same slot supersedes it; the flagged record stays for inspection. "Accept flagged" calls `repo.setPluckAccepted(last.pluckId, true)` and dispatches `ACCEPT_FLAGGED`, which advances.
   - **`reject`:** don't save. Play `chime("reject")`, show the `reasonText`, dispatch `PLUCK_RESULT`, then `FEEDBACK_DONE` after `FEEDBACK_MS.reject`.
3. **Pause** sends `calibration.cancel`; while paused nothing is armed. **Resume** re-arms. **Retake last** deletes the last accepted or flagged pluck (`repo.deletePluck`), sets `current` to its slot and re-arms. **Skip cell** calls `repo.setSkippedCell(profileId, key, true)` and advances.
4. **Device lost or worker error:** pause and show a banner with "Reconnect".
5. `useScreenWakeLock(state.step === "grid" && state.phase !== "paused")`.
6. Every storage write is wrapped. On `StorageError("quota")`, pause and show the quota banner with "Delete stored audio".

**`chime.ts`:** `chime(kind: "accept" | "flag" | "reject", ctx: AudioContext)`. A short oscillator envelope through `ctx.destination`:
- accept: 880 Hz then 1320 Hz, 2 × 60 ms
- flag: 660 Hz, 120 ms
- reject: 220 Hz, 200 ms

`CHIME_MS = 200`. Respect a "Sound" toggle stored in localStorage.

**`reasonText.ts`:**

| Reason code | Text shown |
| --- | --- |
| `clipped` | "Too loud — lower gain or pluck softer" |
| `double-pluck` | "Two plucks detected — pluck once" |
| `low-snr` | "Too quiet compared to background" |
| `short-sustain` | "Note died too fast — let it ring" |
| `wrong-pitch` | "Wrong note — check string/fret" |
| `octave-error` | "Octave mismatch — check string/fret" |
| `low-pitch-confidence` | "Pitch unclear — mute other strings" |
| `impure` | "Other strings ringing — mute them" |

### 5.6 Coverage summary and build (`CoverageSummary`)

- Counts of complete, partial, flagged, skipped and empty cells, plus the active time ("Calibrated in 41 min"; record it in §9).
- A list of missing and flagged cells with "Capture now" buttons that return to the grid with `SELECT_CELL`.
- **Build dictionary:**
  - Load `listPlucks` and the profile noise (floor, plus noise frames re-extracted from the stored noise audio via `extractFromAudio`; if there's no stored noise audio, use `measureNoise` again).
  - Run `client.buildDictionary(input)` with a progress bar, then `repo.saveDictionary`, then recompute the status.
  - Show the `BuildReport`: K, missing, rejected columns, number of correlated pairs, warnings.
- "Drafts allowed" text: a draft profile works in the playground, with a "draft" badge. **Strict mode needs `ready`.**
- A link to the playground with `?profile=<id>`.

### 5.7 Refresh route `/dev/detector/nnls/refresh` (`RefreshFlow`)

1. Select a profile (default: the last used, from localStorage `mesician_nnls_profile_v1`). Start audio, with the profile's device and channel pre-selected.
2. **Silence:** `measureNoise(2000)`.
3. **Open strings 6→1, hands-free:** use `beginCalibration` with `fret 0, intensity "normal"`, auto-advancing on accept. For each string compute:
   - **cents:** YIN from the pluck quality
   - **gain ratio:** `quality.sustainRms` of this pluck divided by the median `quality.sustainRms` of the profile's accepted normal-intensity plucks at `s:0`
   - **similarity:** cosine between the mean sustain frame (weighted, noise-subtracted per config) and the dictionary's sustain column for `s:0`
3. Then:
   - `gainRatio` is the median over strings.
   - Warnings: any similarity < 0.9, any `|cents| > 20`, or a gain ratio outside 0.5–2. Each warning comes with suggestions: "Use another profile", "Recapture flagged cells", "Recalibrate".
4. **Save:** the `SessionRecord` (`skipped:false`), with `persisted:false` by default. A "Persist to profile" button copies the noise floor and cents into the profile after confirmation. The session values are used by the playground for this session only (localStorage key `mesician_nnls_session_v1 = {profileId, sessionId}`).
5. **Skip:** saves a `SessionRecord` with `skipped:true`. The playground shows an "unrefreshed" badge.
6. A fingerprint mismatch or an incomplete profile shows a blocking notice for strict mode, whether or not refresh was skipped.

### 5.8 Profile management (`ProfileManager`)

This is shown at the top of `/calibrate` when no profile is selected, and as a panel the playground can open.
- **List:** name, status badge (draft / ready / incompatible), cells complete/total, updated time, size estimate.
- **Actions:** open (go to the grid), edit setup, rename (inline), duplicate, delete (with a confirmation that states what cascades), and export (a dialog with checkboxes "Include pluck features" and "Include raw audio", which downloads the `Blob`).
- **Import:** a file input that runs `previewImport`, then a dialog showing the counts, compatibility and id conflict, with "Import" or "Import as copy". Incompatible profiles show "Rebuild from audio" if audio was included.
- **Storage:** usage and quota from `getStorageEstimate`, the persistence state from `requestPersistentStorage` (called once when the page opens), and "Delete stored audio" per profile.
- **Incompatible profiles:** a "Rebuild" button runs `rebuildProfile` with progress, and lists the cells that need recapture.

## 6. Step-by-step todos

- [ ] **M2B-01 Route shell and wizard reducer**
  - Files: `calibrate/page.tsx`, `CalibrateLoader.tsx`, `CalibrateWizard.tsx`, `calibration/wizard-state.ts`, `wizard-state.test.ts`
  - Steps: implement 5.1 and 5.3. `CalibrateWizard` renders the steps as stubs.
  - Done when:
    - reducer tests cover `nextOpenSlot` (order, wrap, skipped, all done → summary)
    - the accept, reject and flag transitions are covered
    - `rejectStreak` behaves as specified
    - SELECT_CELL on a complete cell works
    - PAUSE/RESUME/TICK track `activeMs`
  - Tests: as listed.
- [ ] **M2B-02 Profile setup form**
  - Files: `ProfileSetupForm.tsx`, `useAudioSession.ts`, `LevelMeter.tsx`
  - Steps: implement 5.2 and 5.4 (setup).
  - Done when: creating and editing a profile persists correctly (check in DevTools → IndexedDB). Drop D sets string 6 to MIDI 38. Device labels appear after "Start audio".
  - Tests: manual. A small unit test for the form → `ProfileRecord` mapping function (export it as `formToProfileInput`).
- [ ] **M2B-03 Input check**
  - Files: `InputCheckStep.tsx`
  - Steps: implement 5.4 (input check).
  - Done when:
    - the meter responds
    - the silence capture saves the noise floor, RMS and noise audio
    - the tuning check auto-advances through 6 strings and saves `openStringCents`
    - the warnings appear for a noisy input and a detuned string (simulate by detuning)
  - Tests: manual.
- [ ] **M2B-04 Fretboard grid**
  - Files: `FretboardGrid.tsx`, `CapturePrompt.tsx`
  - Steps: implement 5.4 (grid).
  - Done when: all cell states render correctly from a fixture coverage map (use a temporary dev toggle or Storybook-free fixture page section), tapping and long-pressing work, and the layout is usable at 740×360 landscape.
  - Tests: manual. Screenshot in §9.
- [ ] **M2B-05 Hands-free capture loop**
  - Files: `useCalibrationLoop.ts`
  - Steps: implement 5.5 steps 1–2 and 4–6.
  - Done when: on desktop with a guitar, plucking soft, normal and hard on 6:0 auto-advances to 6:1 without touching the screen. A reload resumes at the first open slot with nothing lost. A double pluck shows the reason and re-prompts.
  - Tests: manual.
- [ ] **M2B-06 Controls, wake lock and chime**
  - Files: `CaptureControls.tsx`, `chime.ts`, `reasonText.ts`
  - Steps: implement 5.5 step 3, plus the chime and reason text.
  - Done when: Pause stops arming. Retake deletes and re-prompts. Skip marks the cell skipped. Accept flagged accepts and advances. The screen stays on during the grid step on Android. The sound toggle works.
  - Tests: manual. A unit test that `reasonText` covers every reason code from M2A `quality.ts`.
- [ ] **M2B-07 Coverage summary and build**
  - Files: `CoverageSummary.tsx`
  - Steps: implement 5.6.
  - Done when: building a dictionary from a partial profile gives a `draft` profile with a dictionary. A complete profile gives `ready`. The report is shown and the elapsed time recorded.
  - Tests: manual.
- [ ] **M2B-08 Refresh route**
  - Files: `refresh/page.tsx`, `RefreshLoader.tsx`, `RefreshFlow.tsx`
  - Steps: implement 5.7.
  - Done when: refresh produces a session with cents, gain and similarity for 6 strings. Detuning one string by 30 cents produces a warning. Skip records `skipped:true`. Persist updates the profile only after confirmation.
  - Tests: manual. A unit test for the warning-rule function (`refreshWarnings({cents, similarity, gainRatio})`, exported from `RefreshFlow` or `calibration/refresh-rules.ts`).
- [ ] **M2B-09 Profile management UI**
  - Files: `ProfileManager.tsx`, `ImportDialog.tsx`
  - Steps: implement 5.8.
  - Done when the round trip works on the device: export (with audio) → delete → import → identical coverage. Import as copy coexists with the original. Rename, duplicate and delete all work, and the storage numbers are shown.
  - Tests: manual.
- [ ] **M2B-10 Android landscape QA with iRig**
  - Files: §9 of this doc
  - Steps: on the Android phone in Chrome **and** the installed PWA, with the iRig, run a full calibration of at least strings 6 and 5 (all frets), with refresh, export and import.
  - Done when: §9 is filled in (device, Chrome version, the time per cell, failure reasons seen, any UI issues), and blockers are fixed or filed as todos in this doc.
  - Tests: manual.

## 7. Verification

`npm run lint`, `npx tsc --noEmit`, `npm run test`, `npm run build`. Manual checks on desktop and on Android (Chrome and PWA) with the iRig over HTTPS.

## 8. Exit criteria

- A full profile can be created hands-free on Android with the iRig. Progress survives a reload. The dictionary builds and the profile becomes `ready` when complete.
- Refresh works and records a session. Profiles can be exported, imported, duplicated and deleted.
- The actual full-calibration time is recorded (the draft's 45–60 min estimate is not assumed).

## 9. Findings log (fill in)

- Device / Chrome / PWA / iRig model:
- Full calibration active time:            Median seconds per slot:
- Most common reject reasons:
- UI issues found (landscape, touch targets, wake lock):
- Screenshots:

## 10. Risks and gotchas

- **React re-render cost.** Keep the meter at 15 Hz in state. Everything else is discrete. Don't put frame data in React state.
- **Wake lock** is released when the tab is hidden. The hook re-acquires it on `visibilitychange`; verify this on Android.
- **Chime pickup with a phone mic.** `armDelayMs` covers it. With the iRig it doesn't matter.
- **The PWA and the browser have separate storage on some Android versions.** A profile created in Chrome may not appear in the PWA. Use export/import and document it in §9.
- **Large profile reads.** `listPlucks` loads the frames. For coverage, consider adding a metadata-only cursor (`openCursor` that reads only the needed fields still clones the whole value; if it's slow, cache the coverage in the profile record as a follow-up).

## 11. Handoff

- **Routes:** `/dev/detector/nnls/calibrate`, `/dev/detector/nnls/refresh`.
- **Reusable components and hooks:** `useAudioSession`, `LevelMeter`, `FretboardGrid` (M3B's `FretHeatmap` is a separate canvas component, but shares the colour tokens), `ProfileManager`, `ImportDialog`, `chime`, `reasonText`.
- **Pure logic:** `wizardReducer`, `nextOpenSlot`, `progress`, `formToProfileInput`, `refreshWarnings`.
- **localStorage keys:** `mesician_nnls_profile_v1` (last profile), `mesician_nnls_session_v1` (`{profileId, sessionId}` of the current refresh), `mesician_nnls_input_v1` (M1A).
- **For M4-01:** the validation round adds a fifth wizard step `"validation"` after `"summary"`. The reducer's step union must be extended there.
