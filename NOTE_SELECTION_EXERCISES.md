# Fretboard Note Selection Game — Pseudo Implementation Spec



Use models as guidance but prefer the existing ones.

## 1. Objective

Implement a timed **guitar fretboard note-identification game/exercise**.

The exercise should:

- procedurally generate note challenges;
- support multiple fretboard-selection modes;
- use the application's existing real-time pitch/note detector;
- reward both **accuracy and response speed**;
- penalize incorrect notes immediately;
- support streaks;
- operate for a configurable session duration;
- store detailed historical results;
- visualize performance over time, especially **score × difficulty**;
- visually show the active playable portion of the guitar fretboard.

Pitch detection itself is out of scope.

The game must consume stable note events from the existing detector module, particularly the existing `note_on` event stream. The detector already exposes pitch as MIDI values and handles stabilization/de-duplication before gameplay receives the event.

---



# 2. Core Gameplay Loop

A session consists of procedurally generated challenges.

Conceptually:

```text
Start Session
    ↓
Generate Challenge
    ↓
Display Target + Allowed Fretboard Area
    ↓
Start Challenge Timer
    ↓
Listen for note_on events
    ↓
Correct?
 ┌───────┴────────┐
Yes               No
 ↓                 ↓
Score            Immediate penalty
Update streak    Reset/reduce streak
 ↓                 ↓
Next challenge   Continue until timeout
                   ↓
                Timeout
                   ↓
           Mark challenge failed
                   ↓
         Reveal valid position(s)
                   ↓
              Next challenge
```

Continue until the configured **session duration** expires.

---



# 3. Session Configuration

A session must be constructed from explicit configuration.

Suggested shape:

```ts
type NoteGameSessionConfig = {
  mode: GameMode;
  difficulty: DifficultyPreset;

  accidentalMode: "naturals" | "all";

  fretboardLength: 12 | 21;

  durationSec:
    | 60
    | 180
    | 300
    | 600;

  regionId?: FretboardRegionId;

  revealDurationMs?: number;
};
```

The implementation should avoid hard-coding these values throughout the game.

Use the application's global/configuration framework where appropriate.

---



# 4. Game Modes



## 4.1 Single-String Mode

Purpose:

> Given a note and a string, find that note on the specified string.

Each challenge procedurally selects:

```text
random target note
+
random guitar string
```

Example:

```text
Find: C
String: 4th string / D string
```

The next challenge independently selects another random string.

Example sequence:

```text
C on string 4
F# on string 1
A on string 5
D on string 2
...
```

Do not keep the player on one string for an entire session.

### Fretboard UI

Highlight the entire currently selected string within the active fret range.

All other strings should be visually de-emphasized.

### Valid answers

Any occurrence of the requested pitch class on that string is valid.

Example:

```text
Target: E
String: low E

Valid:
fret 0
fret 12
```

Because the exercise tests **note identity**, fret `0` and fret `12` are equivalent answers where both exist.

---



# 5. Region Mode

Purpose:

> Find the requested note anywhere inside a predefined fretboard region.

Example:

```text
Target: C#
Region: strings 1–3, frets 5–9
```

Any matching C#/Db position inside the region is valid.

A detected matching pitch outside the region cannot physically be distinguished from another occurrence of the same pitch class purely from pitch detection in every case.

Therefore gameplay validation should primarily test the **detected pitch class**, while the UI communicates where the player is expected to find it.

Where octave information from MIDI pitch makes a position uniquely impossible within the current region, the game may reject it.

Do not attempt unreliable string-position inference.

---



# 6. Wide Mode

Wide mode uses the complete configured fretboard.

```text
strings: 1–6

frets:
0–12
or
0–21
```

A target note may be played at any valid position.

Example:

```text
Find: G
```

The player chooses any valid G within the available fretboard.

---



# 7. Predefined Regions

Regions must be declared centrally rather than scattered through gameplay code.

Example representation:

```ts
type FretboardRegion = {
  id: string;
  name: string;

  minString: number;
  maxString: number;

  minFret: number;
  maxFret: number;
};
```

Initial regions may resemble:

```text
Lower / Open:
strings 1–6
frets 0–4

Low-Mid:
strings 1–6
frets 3–7

Middle:
strings 1–6
frets 5–9

Upper-Mid:
strings 1–6
frets 8–12

Treble Strings:
strings 1–3
frets 0–12

Bass Strings:
strings 4–6
frets 0–12
```

Exact initial region definitions may be adjusted during implementation/UI refinement.

The important architectural constraint is:

> Regions are data/configuration, not game-specific conditional logic.

Regions exceeding the selected `fretboardLength` must be clipped or excluded.

---



# 8. Fretboard Length

Support:

```text
12-fret mode
21-fret mode
```

The range includes the open string:

```text
12-fret mode → frets 0–12
21-fret mode → frets 0–21
```

The fretboard renderer and procedural generator must use the same configured range.

---



# 9. Notes and Accidentals



## 9.1 Pitch-class model

Internally normalize detected notes into one of 12 pitch classes:

```text
C
C#/Db
D
D#/Eb
E
F
F#/Gb
G
G#/Ab
A
A#/Bb
B
```

Suggested representation:

```ts
pitchClass = midiNote % 12;
```

Scoring should use pitch class, not spelling.

Therefore:

```text
C# == Db
D# == Eb
F# == Gb
...
```

for correctness purposes.

---



# 10. Accidental Modes

Support two settings:

## Naturals

Generate only:

```text
C D E F G A B
```



## All

Generate all 12 pitch classes.

For enharmonic notes, randomly choose the displayed spelling.

Example:

```text
challenge 1 → C#
challenge 2 → Eb
challenge 3 → Gb
challenge 4 → Db
```

The spelling does not affect answer validation.

Example:

```text
Displayed target: Db

Detected pitch:
C#

Result:
correct
```

---



# 11. Procedural Challenge Generation

Challenges should be generated individually rather than pre-generated as a fixed sequence.

Suggested shape:

```ts
type NoteChallenge = {
  id: string;

  targetPitchClass: number;
  displayName: string;

  mode: GameMode;

  string?: number;
  regionId?: string;

  validPositions: FretPosition[];

  startedAt: number;
};
```

Where:

```ts
type FretPosition = {
  string: number;
  fret: number;
  midiPitch: number;
  pitchClass: number;
};
```

---



# 12. Challenge Generation Rules

The generator must ensure that every generated challenge has at least one valid answer in the currently allowed fretboard area.

Pseudo:

```text
allowedPositions =
    fretboard
    filtered by game mode
    filtered by fretboard length

candidatePitchClasses =
    accidental setting
    intersect
    pitches represented inside allowedPositions

target =
    random(candidatePitchClasses)

validPositions =
    positions in allowedPositions matching target
```

Do not generate impossible challenges.

---



# 13. Repetition Avoidance

Pure random generation can generate undesirable sequences such as:

```text
C
C
C
C
```

Implement lightweight anti-repetition logic.

At minimum:

```text
do not generate the exact same challenge twice consecutively
```

For single-string mode, challenge identity should include both:

```text
pitch class + string
```

Optionally maintain a short recent-history buffer and reduce the probability of recently used notes.

Do **not** make the sequence deterministic or exhaustive unless explicitly configured later.

---



# 14. Difficulty

Difficulty represents **time pressure**, not fretboard complexity.

Use fixed named presets backed by configurable values.

Example:

```ts
type DifficultyPreset = {
  id: "beginner" | "easy" | "medium" | "hard" | "expert";

  answerWindowMs: number;
  scoreMultiplier: number;
};
```

Initial baseline values could be:


| Difficulty | Time per note | Multiplier |
| ---------- | ------------- | ---------- |
| Beginner   | 6000 ms       | 1.0×       |
| Easy       | 4500 ms       | 1.2×       |
| Medium     | 3000 ms       | 1.5×       |
| Hard       | 2000 ms       | 2.0×       |
| Expert     | 1200 ms       | 3.0×       |


These values are **initial tuning values**, not immutable game rules.

Store them centrally so they can be adjusted based on testing.

---



# 15. Session Duration

Difficulty and session duration are separate concepts.

Difficulty controls:

```text
time available per challenge
```

Session duration controls:

```text
how long the complete exercise lasts
```

Initial supported durations:

```text
1 minute
3 minutes
5 minutes
10 minutes
```

Suggested:

```ts
60
180
300
600
```

seconds.

The session ends when the overall session timer reaches zero.

Do not start another challenge after session expiry.

If the timer expires during an active challenge, either discard that incomplete challenge or record it as incomplete rather than incorrect.

Prefer **incomplete/not scored** so session duration does not introduce arbitrary final-question failures.

---



# 16. Detection Integration

Use the existing note detector.

Subscribe to:

```ts
detector.on("note_on", handleDetectedNote);
```

The detector produces stabilized MIDI pitches after inference/de-duplication.

Convert:

```ts
const detectedPitchClass = pitchMidi % 12;
```

Then compare against:

```ts
challenge.targetPitchClass
```

The note-selection game must **not**:

- run Basic Pitch directly;
- inspect raw audio;
- implement its own pitch stabilizer;
- duplicate detector threshold logic.

---



# 17. Input Debouncing

A sustained note must not produce repeated penalties or repeated successes.

Although the detector already de-duplicates sustained notes, the game should still defend against accidental duplicate events.

Maintain something similar to:

```ts
lastHandledDetection = {
  pitchMidi,
  timestamp
};
```

Ignore duplicate gameplay input within a small configurable guard interval where appropriate.

This is gameplay-level protection only and should not replace detector stabilization.

---



# 18. Correct Answer

When the detected pitch class matches the target:

```text
correct
```

Immediately:

1. stop the challenge timer;
2. calculate response time;
3. calculate score;
4. increase streak;
5. visually indicate success;
6. generate the next challenge.

Keep transition feedback short enough that it does not materially reduce playable session time.

---



# 19. Incorrect Note

Any non-matching playable note detected during an active challenge counts as an incorrect attempt.

Immediately:

```text
apply score penalty
increment wrongAttempts
reset/reduce streak
provide brief incorrect feedback
```

The same challenge remains active.

Example:

```text
Target: C

Player:
D → penalty
E → penalty
C → correct
```

This challenge should record:

```text
wrongAttempts = 2
result = correct
```

---



# 20. Timeout

If the answer window expires without a correct answer:

```text
result = timeout
```

Then:

1. stop accepting input for the challenge;
2. reset the streak;
3. apply timeout penalty / award no completion score;
4. reveal **all valid target-note positions** within the current allowed area;
5. wait for a short configurable reveal period;
6. move to the next procedurally generated challenge.

Example:

```text
Target: C

Region:
strings 1–6
frets 0–12

Timeout →

highlight every C inside that region
```

Suggested configurable value:

```ts
revealDurationMs = 1200;
```

---



# 21. Fretboard Rendering

The exercise screen should prominently render a guitar fretboard.

It must reflect:

```text
6 strings
configured fret count
open-string positions
fret numbers / useful landmarks
```

The renderer should derive notes from tuning rather than storing arbitrary labels per position.

Initial tuning:

```text
6: E2
5: A2
4: D3
3: G3
2: B3
1: E4
```

---



# 22. Active-Area Visualization



## Single-string mode

Highlight:

```text
selected string
```

De-emphasize the other five strings.

---



## Region mode

Highlight:

```text
selected predefined region
```

Clearly visually distinguish:

```text
playable region
vs
outside region
```

---



## Wide mode

The complete configured fretboard is active.

No region mask is necessary.

---



# 23. Do Not Reveal the Answer Initially

While a challenge is active:

- show the target note;
- show the allowed area;
- **do not highlight the target note's fret positions**.

The player must recall/find the position.

---



# 24. Failure Reveal

After timeout, highlight every valid position for the requested note within the current challenge area.

Example:

```text
Target: A
String mode: string 6

Reveal:
fret 5
fret 17       // when available in 21-fret mode
```

For region/wide mode:

```text
highlight all valid positions
```

The reveal should use the same note-position calculation used by the challenge generator.

Do not maintain a separate manually encoded answer map.

---



# 25. Optional Correct-Answer Feedback

On success, briefly highlighting the actual correct pitch positions is permitted but should not delay gameplay significantly.

The timeout reveal is mandatory.

Success reveal can remain subtle because speed is part of the exercise.

---



# 26. Scoring Objectives

Score should represent:

```text
accuracy
+
speed
+
streak performance
+
difficulty
```

The scoring implementation should be configurable rather than tightly coupled to UI logic.

---



# 27. Suggested Base Scoring Model

For a correct answer:

```text
remainingRatio =
    max(0, answerWindowMs - responseTimeMs)
    / answerWindowMs
```

Then:

```text
speedFactor =
    baseSpeedFactor
    + remainingRatio * speedBonusFactor
```

Example:

```text
base points = 100
speed bonus = up to +100
```

Therefore:

```text
baseScore =
    100
    + 100 * remainingRatio
```

Then:

```text
score =
    baseScore
    * difficultyMultiplier
    * streakMultiplier
```

---



# 28. Streak Multiplier

Suggested initial curve:

```text
0–2 correct   → 1.0×
3–5           → 1.1×
6–9           → 1.25×
10–19         → 1.5×
20+           → 2.0×
```

Keep this configurable.

An incorrect note should break the current perfect-answer streak.

A timeout must break the streak.

---



# 29. Wrong-Note Penalty

Wrong notes incur an immediate score penalty.

Suggested baseline:

```text
wrongNotePenalty =
    25 × difficultyMultiplier
```

Prevent the session score from falling below zero unless negative scores are deliberately desired later.

Example:

```ts
score = Math.max(
  0,
  score - wrongNotePenalty
);
```

---



# 30. Challenge Metrics

Every completed challenge should record at least:

```ts
type ChallengeResult = {
  challengeId: string;

  targetPitchClass: number;
  targetDisplayName: string;

  mode: GameMode;

  selectedString?: number;
  regionId?: string;

  startedAt: number;
  completedAt: number;

  responseTimeMs?: number;

  wrongAttempts: number;

  result:
    | "correct"
    | "timeout"
    | "incomplete";

  scoreAwarded: number;

  streakBefore: number;
  streakAfter: number;
};
```

This allows future analytics beyond the initial requirements.

---



# 31. Session Metrics

At completion calculate:

```ts
type NoteGameSessionResult = {
  id: string;

  startedAt: string;
  endedAt: string;

  config: NoteGameSessionConfig;

  score: number;

  challengesPresented: number;
  correct: number;
  timeouts: number;
  wrongNotes: number;

  accuracy: number;

  avgResponseTimeMs: number | null;
  medianResponseTimeMs: number | null;

  bestStreak: number;

  challengeResults: ChallengeResult[];
};
```

---



# 32. Accuracy

Define session accuracy explicitly.

Suggested primary metric:

```text
accuracy =
correct challenges
/
completed challenges
```

Where:

```text
completed challenges =
correct + timeout
```

Incorrect attempts should additionally be tracked separately.

This avoids a player who eventually reaches the correct answer being counted identically to someone who played it immediately.

Display both:

```text
Challenge accuracy: 85%
Wrong notes: 7
```

---



# 33. Response-Time Metrics

Response-time statistics should consider **correctly completed challenges only**.

Store at least:

```text
average response time
median response time
```

Median is important because occasional long searches can heavily skew the average.

---



# 34. Session End Screen

At minimum show:

```text
Final score
Difficulty
Game mode

Correct answers
Timeouts
Wrong notes

Accuracy
Average response time
Best streak
```

Optionally show:

```text
score compared with previous session
personal best for this configuration
```

---



# 35. Persistence

Persist complete session summaries.

Prefer also persisting challenge-level results so more useful analytics can be added without schema redesign.

The storage layer should support filtering by:

```text
date/time
difficulty
mode
duration
fretboard length
accidental setting
region
score
accuracy
response time
best streak
```

Do not store only a single `score` value.

---



# 36. Historical Analytics

Implement a history view.

Primary visualization:

```text
Score over time
grouped / filterable by difficulty
```

Example:

```text
Y-axis: Score
X-axis: Session date
Series:
Beginner
Easy
Medium
Hard
Expert
```

Because sessions may have different durations, raw score should **not** be the only comparison metric.

Also derive:

```text
scorePerMinute
```

This enables comparison between:

```text
1-minute session
vs
10-minute session
```

---



# 37. Recommended History Charts

Initial charts:

### Score history

```text
scorePerMinute × date
```

Filter/group by difficulty.

### Accuracy history

```text
accuracy × date
```



### Speed history

```text
median response time × date
```

Lower is better.

### Streak history

```text
best streak × date
```

The first implementation does not need sophisticated statistical analysis.

---



# 38. History Filters

Support filtering by:

```text
difficulty
game mode
session duration
fretboard length
accidental mode
region
date range
```

Filters may initially be simple dropdowns.

---



# 39. Fair Comparison

Do not directly treat scores from fundamentally different configurations as equivalent.

For example:

```text
Beginner / Naturals / Single String

vs

Expert / All Notes / Wide
```

are different exercises.

Store enough configuration metadata that history can compare like-for-like sessions.

Difficulty-specific personal bests should at minimum be separate.

Ideally personal best keys include:

```text
mode
difficulty
accidental mode
fretboard length
session duration
region where applicable
```

---



# 40. Fretboard Data Model

Maintain a shared fretboard model.

Example:

```ts
type GuitarString = {
  number: 1 | 2 | 3 | 4 | 5 | 6;
  openMidi: number;
};

type FretPosition = {
  string: number;
  fret: number;
  midiPitch: number;
  pitchClass: number;
};
```

Position pitch:

```text
midiPitch =
openStringMidi + fret
```

Pitch class:

```text
pitchClass =
midiPitch % 12
```

This same model must power:

```text
challenge generation
valid-position calculation
answer reveal
fretboard labels/debugging
```

---



# 41. Suggested Game State Machine

```ts
type GameState =
  | "idle"
  | "starting"
  | "active"
  | "revealing"
  | "finished";
```

Challenge state:

```ts
type ChallengeState =
  | "waiting"
  | "correct"
  | "timeout";
```

Transitions:

```text
idle
 ↓
starting
 ↓
active
 ↓
┌───────────────────────────────┐
│ challenge generated           │
│       ↓                       │
│ waiting                       │
│   ↓ correct     ↓ timeout     │
│ next            revealing     │
│                  ↓            │
│                next           │
└───────────────────────────────┘
 ↓
session timer expires
 ↓
finished
```

---



# 42. Session Timer vs Challenge Timer

Maintain two independent clocks.

## Session clock

```text
How long the entire exercise lasts.
```

Example:

```text
5 minutes
```



## Challenge clock

```text
How long the player gets to answer the current note.
```

Derived from difficulty.

Example:

```text
Medium:
3 seconds per note
```

Do not derive one from the other.

---



# 43. Pause / Detector Interruption

If the detector becomes unavailable during the session:

```text
mic disconnected
permission lost
detector error
```

pause gameplay rather than letting challenge timers continuously fail the player.

The detector exposes state/error information that can be consumed by the game for this purpose.

No scores should be lost because of detector downtime.

---



# 44. UI Layout — Gameplay

Suggested conceptual structure:

```text
┌───────────────────────────────────────┐
│ Score        Streak        02:14      │
│                                       │
│              FIND                     │
│                                       │
│               C#                      │
│                                       │
│             ● ● ● ○ ○                 │
│          challenge timer              │
│                                       │
│ ┌───────────────────────────────────┐ │
│ │                                   │ │
│ │          GUITAR FRETBOARD         │ │
│ │                                   │ │
│ │    highlighted playable area      │ │
│ │                                   │ │
│ └───────────────────────────────────┘ │
│                                       │
│ Medium · Region · All notes           │
└───────────────────────────────────────┘
```

The target note should be visually dominant.

The allowed fretboard area should be obvious without revealing the answer.

---



# 45. UI — Timeout Reveal

Example:

```text
TIMEOUT

C#

[all valid C#/Db positions highlighted]
```

After `revealDurationMs`, automatically continue.

Do not require the player to manually dismiss each failed challenge during a timed session.

---



# 46. Setup Screen

Before starting:

```text
Mode
  Single String
  Region
  Wide

Region
  [only applicable to Region]

Notes
  Naturals
  All

Fretboard
  12 frets
  21 frets

Difficulty
  Beginner
  Easy
  Medium
  Hard
  Expert

Duration
  1 min
  3 min
  5 min
  10 min
```

Settings should persist as the user's most recently selected configuration if the application already has a suitable preferences mechanism.

---



# 47. Configuration Architecture

Gameplay tuning values must be centralized and documented.

For example:

```ts
noteGame: {
  difficulties: {...},

  durationsSec: [
    60,
    180,
    300,
    600
  ],

  regions: [...],

  scoring: {
    baseCorrectPoints: 100,
    maxSpeedBonus: 100,
    wrongNotePenalty: 25,
    streakThresholds: [...]
  },

  revealDurationMs: 1200,

  duplicateInputGuardMs: ...
}
```

Avoid unexplained numeric constants inside game components.

---



# 48. Debug View Integration

The project already has a debug view associated with note detection.

Add relevant **gameplay-level metrics/state** there as appropriate without replacing detector metrics.

Useful debug fields:

```text
game state
current challenge ID
target pitch class
display spelling

selected string / region

challenge started at
challenge elapsed ms
challenge remaining ms

latest detected MIDI note
latest detected pitch class

wrong attempts

current score
current streak

session remaining time

valid positions for current challenge
```

The existing detection framework already tracks inference/latency telemetry separately.

---



# 49. Important Pitch-vs-Position Limitation

The implementing agent must explicitly account for this architectural fact:

> Audio pitch detection identifies pitch, not the physical string/fret used.

The same pitch may occur at multiple fretboard positions.

Therefore:

### Wide / region mode

If the detected MIDI pitch corresponds to one of the allowed target-note pitches in that region, it can be validated accurately.

### Single-string mode

The system generally cannot prove the player physically used the requested string if the same MIDI pitch exists elsewhere on the guitar.

The string highlight should therefore be treated as the **exercise instruction**, not an infallible physical-string detector.

Do not build fragile heuristics pretending that pitch recognition determines the played string.

---



# 50. Open Strings and Octaves

Open strings are first-class fretboard positions:

```text
fret = 0
```

The twelfth fret is the octave of the open string.

For note-name exercises:

```text
open E
and
12th-fret E
```

both satisfy:

```text
Find E
```

provided they are inside the permitted exercise area.

Likewise, all octave-equivalent versions of the requested pitch class are valid unless the specific game mode constrains them.

---



# 51. Suggested Component Separation

Avoid placing all logic inside one UI component.

Suggested modules:

```text
NoteGameEngine
    session/challenge lifecycle

ChallengeGenerator
    procedural generation

FretboardModel
    tuning / positions / note lookup

NoteMatcher
    detected MIDI → challenge correctness

ScoreEngine
    scoring / penalty / streak

NoteGameStore
    current game state

NoteGameHistoryRepository
    persistence

FretboardView
    visualization

NoteGameSetupView

NoteGamePlayView

NoteGameResultsView

NoteGameHistoryView
```

---



# 52. Core API Sketch

Example:

```ts
interface NoteGameEngine {
  start(config: NoteGameSessionConfig): void;

  stop(): NoteGameSessionResult;

  handleDetectedNote(note: NoteOn): void;

  getState(): NoteGameState;

  subscribe(
    handler: (state: NoteGameState) => void
  ): () => void;
}
```

Do not tightly couple the engine to React/component lifecycle.

---



# 53. Acceptance Criteria



## Functional

1. User can configure:
  - mode;
  - difficulty;
  - natural/all notes;
  - 12/21 frets;
  - session duration.
2. Region mode uses predefined fretboard regions.
3. Single-string mode randomly selects a new string as part of each generated challenge.
4. Challenges are procedurally generated.
5. Impossible challenges are never generated.
6. Enharmonics are treated as identical pitches:

```text
C# == Db
```

1. In `all` mode, either enharmonic spelling may be displayed.
2. Open strings are included.
3. Existing detector `note_on` events drive gameplay.
4. Correct answers:

- award score;
- incorporate response time;
- update streak.

1. Wrong notes:

- immediately incur a penalty;
- break/reduce the streak;
- do not end the challenge.

1. Challenge timeout:

- marks challenge incorrect;
- reveals every valid location;
- automatically proceeds.

1. Session ends based on duration rather than number of questions.

---



## Visualization

1. Fretboard renders the configured number of frets.
2. Single-string mode clearly highlights the selected string.
3. Region mode clearly highlights the active region.
4. Wide mode uses the complete fretboard.
5. Answers are **not** visible before failure.
6. Timeout reveals all target positions in the allowed area.

---



## Persistence

1. Session history survives application restart.
2. Stored history includes:

- score;
- difficulty;
- mode;
- session duration;
- accidental mode;
- fretboard length;
- region where applicable;
- accuracy;
- response times;
- best streak.

1. Challenge-level results are retained or otherwise available for later analytics.

---



## Analytics

1. History can chart score over time.
2. Difficulty can be separated or filtered.
3. `scorePerMinute` is available so differently sized sessions can be meaningfully compared.
4. Accuracy and response-time history can also be displayed.

---



# 54. Out of Scope

Do not include in this implementation:

- new pitch-detection algorithms;
- modifications to Basic Pitch unless required for an existing detector integration bug;
- tablature recognition;
- chord recognition;
- physical string recognition from audio;
- MIDI hardware input;
- sight-reading/staff notation;
- adaptive difficulty;
- multiplayer;
- leaderboards;
- cloud synchronization.

These may be separate future features.

---



# 55. Implementation Priority

Recommended implementation order:

```text
1. Shared fretboard model
2. Challenge generator
3. Game state machine
4. Existing note_on detector integration
5. Correct / wrong / timeout handling
6. Difficulty timers
7. Score + streak engine
8. Fretboard visualization
9. Failure reveal
10. Session persistence
11. Results screen
12. Historical charts
13. Debug-view additions
```

The core design requirement is to keep **pitch detection**, **musical/fretboard modeling**, **gameplay state**, **scoring**, and **presentation** as separate concerns.