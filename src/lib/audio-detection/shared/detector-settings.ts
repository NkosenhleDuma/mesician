import {
  LEGACY_DETECTOR_CONFIG,
  stabilisedDetectorConfig,
  type DetectorConfig,
} from "./config";

export const LEGACY_PRESET_ID = "builtin:legacy";
export const STABILISED_PRESET_ID = "builtin:stabilised";

export type SettingGroup = "feature" | "solver" | "decoder" | "tracker";
export type SettingPanel = "solver" | "constraints" | "temporal" | "confidence" | "analysis";
export type SettingKind = "number" | "boolean" | "enum";

export type SettingEffect = {
  /** Clears the solver warm start and temporal history. */
  warmStart: boolean;
  /** Drops tracker state and emits a discontinuity. */
  tracker: boolean;
  /** Needs a dictionary whose feature fingerprint matches. */
  dictionary: boolean;
};

export type DetectorSetting = {
  group: SettingGroup;
  key: string;
  label: string;
  unit?: string;
  explanation: string;
  kind: SettingKind;
  min?: number;
  max?: number;
  step?: number;
  /** Logarithmic slider. The numeric field stays linear in the stored unit. */
  log?: boolean;
  /** Wide domain: numeric field only, no slider. */
  numericOnly?: boolean;
  options?: readonly string[];
  effect: SettingEffect;
  /** Frame counts are shown as hop intervals. Three frames span two hops. */
  frameCount?: boolean;
};

const none: SettingEffect = { warmStart: false, tracker: false, dictionary: false };
const warm: SettingEffect = { warmStart: true, tracker: false, dictionary: false };
const track: SettingEffect = { warmStart: false, tracker: true, dictionary: false };
const dict: SettingEffect = { warmStart: false, tracker: false, dictionary: true };
const warmTrack: SettingEffect = { warmStart: true, tracker: true, dictionary: false };

export const DETECTOR_SETTINGS: readonly DetectorSetting[] = [
  { group: "feature", key: "analysisRate", label: "Analysis rate", unit: "Hz", explanation: "Fixed analysis sample rate.", kind: "number", numericOnly: true, effect: dict },
  { group: "feature", key: "fftSize", label: "FFT size", explanation: "Window length. Changing it needs a new dictionary.", kind: "enum", options: ["2048", "4096", "8192"], effect: dict },
  { group: "feature", key: "hop", label: "Hop", unit: "samples", explanation: "Advance between frames. Does not rebuild the dictionary. Resets timing and tracking.", kind: "number", min: 128, max: 4096, step: 1, effect: track },
  { group: "feature", key: "window", label: "Window", explanation: "Analysis window.", kind: "enum", options: ["hann-periodic"], effect: dict },
  { group: "feature", key: "fMinHz", label: "Minimum frequency", unit: "Hz", explanation: "Lowest bin kept in the feature.", kind: "number", min: 20, max: 500, step: 1, effect: dict },
  { group: "feature", key: "fMaxHz", label: "Maximum frequency", unit: "Hz", explanation: "Highest bin kept in the feature.", kind: "number", min: 1000, max: 11000, step: 10, effect: dict },
  { group: "feature", key: "representation", label: "Representation", explanation: "Magnitude or power spectrum.", kind: "enum", options: ["magnitude", "power"], effect: dict },
  { group: "feature", key: "highpassHz", label: "Highpass", unit: "Hz", explanation: "Analysis highpass before the STFT.", kind: "number", min: 0, max: 80, step: 1, effect: dict },
  { group: "feature", key: "noiseSubtract", label: "Noise subtract", explanation: "Subtract a fraction of the noise floor from features.", kind: "boolean", effect: dict },
  { group: "feature", key: "noiseSubtractFactor", label: "Noise subtract factor", explanation: "Scale on the subtracted noise floor.", kind: "number", min: 0, max: 4, step: 0.05, effect: dict },
  { group: "feature", key: "weighting", label: "Spectral weighting", explanation: "Identity leaves templates as recorded. Inverse-magnitude is an optional experiment and rebuilds the dictionary.", kind: "enum", options: ["identity", "inverse-noise", "inverse-magnitude"], effect: dict },
  { group: "feature", key: "whiteningGamma", label: "Whitening gamma", explanation: "Exponent for inverse-magnitude weights. Used only in that mode.", kind: "number", min: 0, max: 0.75, step: 0.05, effect: dict },
  { group: "feature", key: "maxRelativeWeight", label: "Maximum relative bin weight", explanation: "Cap on the loudest bin weight relative to the quietest, for inverse-magnitude.", kind: "number", min: 1, max: 10, step: 0.25, effect: dict },
  { group: "solver", key: "backend", label: "Solver backend", explanation: "WASM is the live default. TypeScript is the reference.", kind: "enum", options: ["auto", "wasm-simd", "wasm-scalar", "ts"], effect: warm },
  { group: "solver", key: "lambdaMode", label: "Sparsity mode", explanation: "Relative scales lambda from the observation. Absolute uses lambda directly. Off sets lambda to zero.", kind: "enum", options: ["off", "relative", "absolute"], effect: warm },
  { group: "solver", key: "alpha", label: "Relative sparsity alpha", explanation: "Lambda is alpha times the largest correlation when sparsity is relative.", kind: "number", min: 0, max: 0.1, step: 0.001, effect: warm },
  { group: "solver", key: "lambdaAbs", label: "Absolute lambda", explanation: "Nonnegative penalty used when sparsity is absolute. Inactive in relative mode.", kind: "number", min: 0, step: 0.001, numericOnly: true, effect: warm },
  { group: "solver", key: "maxSweeps", label: "Full-solver max sweeps", explanation: "Coordinate-descent passes on the full dictionary.", kind: "number", min: 1, max: 100, step: 1, effect: warm },
  { group: "solver", key: "tol", label: "Relative KKT tolerance", explanation: "Stop when the normalised KKT residual falls below this.", kind: "number", min: 1e-6, max: 1e-1, step: 0.001, log: true, effect: warm },
  { group: "solver", key: "timeBudgetMs", label: "Solver budget", unit: "ms", explanation: "Wall-clock cap on a full solve. Checked once per sweep.", kind: "number", min: 0.5, max: 100, step: 0.5, effect: warm },
  { group: "solver", key: "silenceGateFactor", label: "Silence gate", explanation: "Skip the solve when the frame is this many noise-norms quieter than the floor. Zero disables it.", kind: "number", min: 0, max: 20, step: 0.1, effect: none },
  { group: "solver", key: "warmStart", label: "Warm start", explanation: "Reuse the previous coefficients on the next contiguous frame.", kind: "boolean", effect: warm },
  { group: "solver", key: "temporalEnabled", label: "Temporal regularisation", explanation: "Applies position continuity. Off keeps the mu value but uses zero for the solve.", kind: "boolean", effect: warm },
  { group: "solver", key: "temporalMu", label: "Position continuity mu", explanation: "Pulls position energy toward the previous frame. Zero reproduces the unregularised objective. Normalised dictionary units.", kind: "number", min: 0, max: 1, step: 0.005, effect: warm },
  { group: "solver", key: "onsetMuScale", label: "Onset continuity multiplier", explanation: "Scales mu on a broadband onset so a new attack is not held to the previous position.", kind: "number", min: 0, max: 1, step: 0.05, effect: warm },
  { group: "decoder", key: "constrained", label: "Constrained decoder", explanation: "Refit at most one fret per string. Off keeps the legacy argmax decoder.", kind: "boolean", effect: track },
  { group: "decoder", key: "candidatesPerString", label: "Candidate frets per string", explanation: "Shortlist size, excluding null and forced inclusions.", kind: "number", min: 1, max: 6, step: 1, effect: track },
  { group: "decoder", key: "searchPasses", label: "Search passes", explanation: "Passes of single-string and joint substitutions.", kind: "number", min: 1, max: 5, step: 1, effect: track },
  { group: "decoder", key: "maxRefits", label: "Maximum restricted refits", unit: "/frame", explanation: "Hard cap on subset solves. The search returns the best feasible support when this is hit.", kind: "number", min: 1, max: 100, step: 1, effect: track },
  { group: "decoder", key: "restrictedSweeps", label: "Restricted solver max sweeps", explanation: "Coordinate passes inside each subset refit.", kind: "number", min: 1, max: 100, step: 1, effect: track },
  { group: "decoder", key: "refitBudgetMs", label: "Decoder soft budget", unit: "ms", explanation: "Live wall-clock cap. Offline runs can ignore it.", kind: "number", min: 1, max: 20, step: 1, effect: track },
  { group: "decoder", key: "jointSwaps", label: "Joint cross-string substitutions", explanation: "Try moving a pitch onto another string in the same hypothesis, including unisons.", kind: "boolean", effect: track },
  { group: "decoder", key: "alternatives", label: "Alternative evaluation", explanation: "Compare each selected fret with the best hypothesis that drops it.", kind: "boolean", effect: track },
  { group: "decoder", key: "minCostMargin", label: "Minimum alternative cost margin", explanation: "Normalised cost gap required before a position is treated as distinguished.", kind: "number", min: 0, max: 0.2, step: 0.001, effect: track },
  { group: "decoder", key: "minRemovalFitGain", label: "Minimum removal fit gain", explanation: "Normalised residual-squared improvement required to treat a fret as spectrally supported.", kind: "number", min: 0, max: 0.1, step: 0.001, effect: track },
  { group: "decoder", key: "residualCandidates", label: "Residual candidates", explanation: "Extra positions recovered from the full-solve residual. They still have to win a refit. Zero disables recovery.", kind: "number", min: 0, max: 4, step: 1, effect: track },
  { group: "decoder", key: "relMin", label: "Relative activation enter", explanation: "Minimum activation relative to the observation norm.", kind: "number", min: 0, max: 1, step: 0.01, effect: track },
  { group: "decoder", key: "absMinFactor", label: "Leakage factor", explanation: "Multiplies the per-position leakage threshold.", kind: "number", min: 0, max: 20, step: 0.1, effect: track },
  { group: "decoder", key: "stringMargin", label: "String margin", explanation: "Legacy decoder: how far the best fret must lead the second.", kind: "number", min: 0, max: 1, step: 0.01, effect: track },
  { group: "decoder", key: "residualMax", label: "Residual limit", explanation: "Gate the frame when the relative residual exceeds this.", kind: "number", min: 0, max: 2, step: 0.01, effect: track },
  { group: "decoder", key: "ambiguityDelta", label: "Ambiguity delta", explanation: "Legacy refit gap below which two frets stay ambiguous.", kind: "number", min: 0, max: 1, step: 0.001, effect: track },
  { group: "decoder", key: "maxPositions", label: "Maximum positions", explanation: "Legacy cap on selected positions.", kind: "number", min: 1, max: 6, step: 1, effect: track },
  { group: "decoder", key: "relRef", label: "Score activation reference", explanation: "Heuristic score saturates at this relative activation.", kind: "number", min: 0, max: 2, step: 0.01, effect: none },
  { group: "decoder", key: "marginRef", label: "Score margin reference", explanation: "Heuristic score saturates at this margin.", kind: "number", min: 0, max: 2, step: 0.01, effect: none },
  { group: "decoder", key: "inspectionRel", label: "Inspection threshold", explanation: "Positions below this relative activation are omitted from the compact list.", kind: "number", min: 0, max: 1, step: 0.001, effect: none },
  { group: "tracker", key: "perString", label: "Per-string tracker", explanation: "One fret or silence per string, with hysteresis. Off keeps the legacy note tracker.", kind: "boolean", effect: track },
  { group: "tracker", key: "onFrames", label: "New-note confirmation", unit: "frames", explanation: "Contiguous frames above the enter score before a note opens.", kind: "number", min: 1, max: 8, step: 1, frameCount: true, effect: track },
  { group: "tracker", key: "offFrames", label: "Release confirmation", unit: "frames", explanation: "Contiguous low-evidence frames before a note closes.", kind: "number", min: 1, max: 12, step: 1, frameCount: true, effect: track },
  { group: "tracker", key: "enterScore", label: "Enter score", explanation: "Heuristic score required to start a note.", kind: "number", min: 0, max: 1, step: 0.01, effect: track },
  { group: "tracker", key: "exitScore", label: "Release score", explanation: "Hold while the score stays at or above this. Must be below the enter score.", kind: "number", min: 0, max: 1, step: 0.01, effect: track },
  { group: "tracker", key: "switchFrames", label: "Fret-switch confirmation", unit: "frames", explanation: "Contiguous frames a challenger must lead before the fret changes.", kind: "number", min: 1, max: 10, step: 1, frameCount: true, effect: track },
  { group: "tracker", key: "switchAdvantage", label: "Fret-switch activation advantage", unit: "%", explanation: "Challenger activation must exceed the incumbent by this fraction.", kind: "number", min: 0, max: 1, step: 0.05, effect: track },
  { group: "tracker", key: "onsetSwitchFrames", label: "Onset-assisted switch confirmation", unit: "frames", explanation: "Shorter confirmation when a local onset is inside the onset window.", kind: "number", min: 1, max: 5, step: 1, frameCount: true, effect: track },
  { group: "tracker", key: "onsetWindowMs", label: "Onset association window", unit: "ms", explanation: "How long an onset may relax continuity and shorten a fret switch.", kind: "number", min: 10, max: 200, step: 5, effect: warmTrack },
  { group: "tracker", key: "strumWindowMs", label: "Strum aggregation window", unit: "ms", explanation: "Nearby note-ons share a strum id. Notes are not delayed until the window ends.", kind: "number", min: 40, max: 300, step: 10, effect: track },
  { group: "tracker", key: "reattackRatio", label: "Re-attack ratio", explanation: "Same-fret energy jump, relative to the recent minimum, that opens a new note.", kind: "number", min: 1, max: 8, step: 0.1, effect: track },
  { group: "tracker", key: "onsetBackdateMs", label: "Onset backdate", unit: "ms", explanation: "How far a note start may move back to a detected onset.", kind: "number", min: 0, max: 300, step: 5, effect: track },
  { group: "tracker", key: "gapGraceFrames", label: "Gap grace", unit: "frames", explanation: "Dropped frames tolerated before a legacy note ends. A gap is not an observation.", kind: "number", min: 0, max: 8, step: 1, frameCount: true, effect: track },
];

export type SettingValue = number | boolean | string;

const TEMPORAL_KEYS = new Set(["temporalEnabled", "temporalMu", "onsetMuScale", "onsetWindowMs"]);
const CONSTRAINT_KEYS = new Set([
  "constrained",
  "candidatesPerString",
  "searchPasses",
  "maxRefits",
  "restrictedSweeps",
  "refitBudgetMs",
  "jointSwaps",
  "residualCandidates",
]);
const ANALYSIS_KEYS = new Set([
  "relRef",
  "marginRef",
  "inspectionRel",
]);

/** Panel shown in the playground. Config keys stay on their original group. */
export function settingPanel(setting: DetectorSetting): SettingPanel {
  if (TEMPORAL_KEYS.has(setting.key)) return "temporal";
  if (CONSTRAINT_KEYS.has(setting.key)) return "constraints";
  if (setting.group === "feature" || ANALYSIS_KEYS.has(setting.key)) return "analysis";
  if (setting.group === "solver") return "solver";
  return "confidence";
}

export const SETTING_PANELS: readonly SettingPanel[] = ["solver", "constraints", "temporal", "confidence", "analysis"];

export function settingValue(config: DetectorConfig, setting: DetectorSetting): SettingValue {
  const group = config[setting.group] as Record<string, SettingValue>;
  const value = group[setting.key];
  if (value === undefined) throw new Error(`Missing setting ${setting.group}.${setting.key}`);
  return value;
}

export function legacySettingValue(setting: DetectorSetting): SettingValue {
  return settingValue(LEGACY_DETECTOR_CONFIG, setting);
}

export function stabilisedSettingValue(setting: DetectorSetting): SettingValue {
  return settingValue(stabilisedDetectorConfig(), setting);
}

/** Span of `frames` observations, excluding acquisition latency. Zero frames is zero. */
export function frameSpanMs(frames: number, hop: number, sampleRate = 22050): number {
  if (!(frames > 0) || !(hop > 0) || !(sampleRate > 0)) return 0;
  return ((frames - 1) * hop * 1000) / sampleRate;
}

export function effectLabel(effect: SettingEffect): string {
  const parts: string[] = [];
  if (effect.dictionary) parts.push("rebuilds the dictionary");
  if (effect.warmStart) parts.push("resets the solver");
  if (effect.tracker) parts.push("resets tracking");
  return parts.length > 0 ? parts.join(", ") : "visual only";
}
