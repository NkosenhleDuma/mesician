import type { ChordExercise, ChordFret, ChordOmittedShape, ProfileRecord } from "@/lib/audio-detection/profiles/schema";
import type { ProfileString, StringNumber } from "@/lib/audio-detection/shared/types";

const LOW_TO_HIGH: readonly StringNumber[] = [6, 5, 4, 3, 2, 1];

type FretMark = number | "x";

type ShapeSeed = {
  id: string;
  name: string;
  role: ChordExercise["role"];
  category: string;
  direction: ChordExercise["direction"];
  kind: ChordExercise["kind"];
  attacksExpected: number;
  /** String 6 → 1. `x` is a mute. Fret 0 is an open string. */
  frets: readonly FretMark[];
  relativeEvents?: ChordExercise["relativeEvents"];
};

const OPTIMISATION: readonly ShapeSeed[] = [
  { id: "e-major", name: "E major", role: "optimisation", category: "open", direction: "down", kind: "chord", attacksExpected: 1, frets: [0, 2, 2, 1, 0, 0] },
  { id: "a-minor", name: "A minor", role: "optimisation", category: "open", direction: "down", kind: "chord", attacksExpected: 1, frets: ["x", 0, 2, 2, 1, 0] },
  { id: "g-major", name: "G major", role: "optimisation", category: "open", direction: "down", kind: "chord", attacksExpected: 1, frets: [3, 2, 0, 0, 0, 3] },
  { id: "f-major", name: "F major", role: "optimisation", category: "barre", direction: "down", kind: "chord", attacksExpected: 1, frets: [1, 3, 3, 2, 1, 1] },
  { id: "e5", name: "E5", role: "optimisation", category: "power", direction: "down", kind: "chord", attacksExpected: 1, frets: [0, 2, 2, "x", "x", "x"] },
  { id: "e4-unison", name: "E4 unison", role: "optimisation", category: "unison", direction: "pluck", kind: "chord", attacksExpected: 1, frets: ["x", "x", "x", "x", 5, 0] },
  { id: "e5-upper", name: "E5 upper", role: "optimisation", category: "power", direction: "down", kind: "chord", attacksExpected: 1, frets: ["x", 7, 9, 9, "x", "x"] },
  { id: "c-barre", name: "C barre", role: "optimisation", category: "barre", direction: "down", kind: "chord", attacksExpected: 1, frets: [8, 10, 10, 9, 8, 8] },
  { id: "g-triad", name: "G triad", role: "optimisation", category: "triad", direction: "down", kind: "chord", attacksExpected: 1, frets: ["x", "x", 12, 12, 12, "x"] },
  { id: "am-triad", name: "A minor triad", role: "optimisation", category: "triad", direction: "pluck", kind: "chord", attacksExpected: 1, frets: ["x", "x", "x", 14, 13, 12] },
  { id: "e5-unison-upper", name: "E5 unison upper", role: "optimisation", category: "unison", direction: "pluck", kind: "chord", attacksExpected: 1, frets: ["x", "x", "x", "x", 17, 12] },
  { id: "dissonant", name: "Dissonant triad", role: "optimisation", category: "cluster", direction: "down", kind: "chord", attacksExpected: 1, frets: ["x", "x", 7, 7, 6, "x"] },
];

const UNSEEN: readonly ShapeSeed[] = [
  { id: "c-major", name: "C major", role: "unseen", category: "open", direction: "down", kind: "chord", attacksExpected: 1, frets: ["x", 3, 2, 0, 1, 0] },
  { id: "a-barre", name: "A barre", role: "unseen", category: "barre", direction: "down", kind: "chord", attacksExpected: 1, frets: [5, 7, 7, 6, 5, 5] },
  { id: "upper-triad", name: "Upper triad", role: "unseen", category: "triad", direction: "down", kind: "chord", attacksExpected: 1, frets: ["x", "x", 15, 14, 13, "x"] },
  { id: "e4-unison-held", name: "E4 unison held out", role: "unseen", category: "unison", direction: "pluck", kind: "chord", attacksExpected: 1, frets: ["x", "x", "x", 9, 5, "x"] },
];

const REGRESSION: readonly ShapeSeed[] = [
  {
    id: "reg-low-e",
    name: "Low E",
    role: "regression",
    category: "single",
    direction: "pluck",
    kind: "events",
    attacksExpected: 1,
    frets: [0, "x", "x", "x", "x", "x"],
    relativeEvents: [{ string: 6, fret: 0, startOffsetMs: 0, durationMs: 700 }],
  },
  {
    id: "reg-high-e",
    name: "High e",
    role: "regression",
    category: "single",
    direction: "pluck",
    kind: "events",
    attacksExpected: 1,
    frets: ["x", "x", "x", "x", "x", 0],
    relativeEvents: [{ string: 1, fret: 0, startOffsetMs: 0, durationMs: 700 }],
  },
  {
    id: "reg-reattack",
    name: "High e re-attack",
    role: "regression",
    category: "reattack",
    direction: "pluck",
    kind: "events",
    attacksExpected: 2,
    frets: ["x", "x", "x", "x", "x", 0],
    relativeEvents: [
      { string: 1, fret: 0, startOffsetMs: 0, durationMs: 350 },
      { string: 1, fret: 0, startOffsetMs: 500, durationMs: 350 },
    ],
  },
];

const SEEDS: readonly ShapeSeed[] = [...OPTIMISATION, ...UNSEEN, ...REGRESSION];

export function optimisationShapeCount(): number {
  return OPTIMISATION.length;
}

export function displayFrets(exercise: ChordExercise): Array<number | "x"> {
  return LOW_TO_HIGH.map((string) => {
    if (exercise.silentStrings.includes(string)) return "x";
    return exercise.positions.find((position) => position.string === string)?.fret ?? "x";
  });
}

export type ChordChartWindow = {
  /** First fret space on the diagram. `1` when the nut is drawn. */
  firstFret: number;
  span: number;
  showNut: boolean;
};

/** Crop a shape to the frets it uses. Open shapes keep the nut. */
export function chartWindow(frets: readonly (number | "x")[]): ChordChartWindow {
  const sounded = frets.filter((mark): mark is number => typeof mark === "number");
  const fretted = sounded.filter((fret) => fret > 0);
  if (fretted.length === 0) return { firstFret: 1, span: 4, showNut: true };
  const min = Math.min(...fretted);
  const max = Math.max(...fretted);
  const hasOpen = sounded.some((fret) => fret === 0);
  if (hasOpen || min <= 1) return { firstFret: 1, span: Math.max(4, max), showNut: true };
  return { firstFret: min, span: Math.max(4, max - min + 1), showNut: false };
}

function limitsOf(strings: readonly ProfileString[]): Map<StringNumber, number> {
  const limits = new Map<StringNumber, number>();
  for (const row of strings) limits.set(row.string, row.maxFret);
  return limits;
}

function materialise(seed: ShapeSeed, limits: Map<StringNumber, number>, clamp: boolean): { exercise: ChordExercise } | { reason: string } {
  const positions: ChordFret[] = [];
  const silentStrings: StringNumber[] = [];
  for (let index = 0; index < LOW_TO_HIGH.length; index++) {
    const string = LOW_TO_HIGH[index]!;
    const mark = seed.frets[index];
    const maxFret = limits.get(string);
    if (mark == null || maxFret == null) return { reason: "the guitar is missing a string" };
    if (mark === "x") {
      silentStrings.push(string);
      continue;
    }
    if (mark > maxFret && !clamp) return { reason: `fret ${mark} on string ${string} is above ${maxFret}` };
    positions.push({ string, fret: Math.min(mark, maxFret) });
  }
  return {
    exercise: {
      id: clamp ? `${seed.id}-clamped` : seed.id,
      name: clamp ? `${seed.name} (clamped)` : seed.name,
      role: seed.role,
      category: seed.category,
      direction: seed.direction,
      intensity: "normal",
      positions,
      silentStrings,
      kind: seed.kind,
      attacksExpected: seed.attacksExpected,
      ...(seed.relativeEvents ? { relativeEvents: seed.relativeEvents.map((event) => ({ ...event })) } : {}),
    },
  };
}

export function catalogueFor(strings: readonly ProfileString[], includeIds: readonly string[] = []): { exercises: ChordExercise[]; omitted: ChordOmittedShape[] } {
  if (strings.length !== 6 || LOW_TO_HIGH.some((string) => !strings.some((row) => row.string === string))) {
    throw new Error("Chord catalogue needs six strings");
  }
  const limits = limitsOf(strings);
  const wanted = new Set(includeIds);
  const exercises: ChordExercise[] = [];
  const omitted: ChordOmittedShape[] = [];
  for (const seed of SEEDS) {
    const fitted = materialise(seed, limits, false);
    if ("exercise" in fitted) {
      exercises.push(fitted.exercise);
      continue;
    }
    const replacement = materialise(seed, limits, true);
    if (!("exercise" in replacement)) continue;
    if (wanted.has(seed.id) || wanted.has(replacement.exercise.id)) {
      exercises.push(replacement.exercise);
      continue;
    }
    omitted.push({ id: seed.id, name: seed.name, reason: fitted.reason, replacement: replacement.exercise });
  }
  return { exercises, omitted };
}

export function guitarDictionaryReady(profile: Pick<ProfileRecord, "status" | "dictionaryId">): boolean {
  return profile.status === "ready" && Boolean(profile.dictionaryId);
}
