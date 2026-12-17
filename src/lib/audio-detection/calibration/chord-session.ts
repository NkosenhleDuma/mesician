import { floatToInt16, int16ToFloat } from "@/lib/audio-detection/calibration/pcm";
import { EVALUATION_SPEC, type ChordLabel, type EvaluationSpec } from "@/lib/audio-detection/debug/chord-metrics";
import { StreamingResampler } from "@/lib/audio-detection/dsp/resampler";
import type { ChordExercise, ChordQuality, ChordSplit, ChordTakeRecord } from "@/lib/audio-detection/profiles/schema";
import type { ProfileString } from "@/lib/audio-detection/shared/types";

export type ChordPhase = "catalogue" | "pass1" | "pass2" | "heldout" | "review" | "search" | "results";

const HARD_FLAGS = new Set(["empty", "short", "clipped", "quiet", "multiple-attacks", "short-hold"]);

export function pcmHash(pcm: Int16Array): string {
  let hash = 2166136261;
  for (let index = 0; index < pcm.length; index += 17) {
    hash ^= pcm[index] ?? 0;
    hash = Math.imul(hash, 16777619);
  }
  hash ^= pcm.length;
  return (hash >>> 0).toString(16);
}

export function toAnalysisPcm(pcm: Int16Array, sampleRate: number): Int16Array {
  if (sampleRate === 22050) return pcm;
  if (!Number.isInteger(sampleRate) || sampleRate <= 0) throw new Error("sample rate must be a positive integer");
  const resampler = new StreamingResampler(sampleRate, 22050);
  const input = int16ToFloat(pcm);
  const output = new Float32Array(resampler.maxOutputFor(input.length));
  const count = resampler.process(input, output);
  return floatToInt16(output.subarray(0, count));
}

export function assessTake(
  pcm: Int16Array,
  sampleRate: number,
  attacksExpected = 1,
  spec: EvaluationSpec = EVALUATION_SPEC,
): {
  quality: "confirmed" | "rejected";
  flags: string[];
  onsetSample: number;
  stableStartSample: number;
  stableEndSample: number;
} {
  const flags: string[] = [];
  if (pcm.length === 0) flags.push("empty");
  if (!(sampleRate > 0) || pcm.length < sampleRate * 0.6) flags.push("short");
  let peak = 0;
  for (let index = 0; index < pcm.length; index++) peak = Math.max(peak, Math.abs(pcm[index] ?? 0));
  if (peak >= 32000) flags.push("clipped");
  if (pcm.length > 0 && peak < 800) flags.push("quiet");
  const threshold = Math.max(1200, peak * 0.25);
  const release = threshold * 0.4;
  const gapSamples = Math.round((150 / 1000) * sampleRate);
  let attacks = 0;
  let inBurst = false;
  let below = 0;
  let onset = 0;
  for (let index = 0; index < pcm.length; index++) {
    const magnitude = Math.abs(pcm[index] ?? 0);
    if (magnitude >= threshold) {
      if (!inBurst) {
        if (attacks === 0 || below >= gapSamples) {
          if (attacks === 0) onset = index;
          attacks += 1;
        }
        inBurst = true;
      }
      below = 0;
    } else if (magnitude < release) {
      inBurst = false;
      below += 1;
    } else if (!inBurst) {
      below = 0;
    }
  }
  if (attacks > attacksExpected) flags.push("multiple-attacks");
  if (pcm.length > 0 && onset < sampleRate * 0.05) flags.push("early-onset");
  const delay = Math.round((spec.stableDelayMs / 1000) * sampleRate);
  const hold = Math.round(1.15 * sampleRate);
  const last = Math.max(0, pcm.length - 1);
  const stableStart = Math.min(last, Math.max(0, onset + delay));
  const stableEnd = Math.min(last, Math.max(stableStart, onset + hold));
  if (pcm.length > 0 && stableEnd - stableStart < sampleRate * 0.4) flags.push("short-hold");
  return {
    quality: flags.some((flag) => HARD_FLAGS.has(flag)) ? "rejected" : "confirmed",
    flags,
    onsetSample: Math.max(0, onset),
    stableStartSample: stableStart,
    stableEndSample: stableEnd,
  };
}

export function resolveQuality(auto: "confirmed" | "rejected", choice: "accept" | "suspect" | "reject"): ChordQuality {
  if (choice === "reject" || auto === "rejected") return "rejected";
  if (choice === "suspect") return "suspect";
  return "confirmed";
}

export function takeSplit(role: ChordExercise["role"], pass: 1 | 2 | null): ChordSplit {
  if (role === "regression") return "regression";
  if (role === "unseen") return "unseen_validation";
  if (pass === 2) return "repeat_validation";
  return "development";
}

export function confirmedTake(takes: readonly ChordTakeRecord[], exerciseId: string, pass: 1 | 2 | null): ChordTakeRecord | undefined {
  return takes.find((take) => take.exerciseId === exerciseId && take.pass === pass && take.quality === "confirmed");
}

export function exercisesForPhase(exercises: readonly ChordExercise[], phase: "pass1" | "pass2" | "heldout"): ChordExercise[] {
  if (phase === "heldout") return exercises.filter((exercise) => exercise.role !== "optimisation");
  return exercises.filter((exercise) => exercise.role === "optimisation");
}

export function phaseComplete(phase: "pass1" | "pass2" | "heldout", exercises: readonly ChordExercise[], takes: readonly ChordTakeRecord[]): boolean {
  const pass = phase === "pass1" ? 1 : phase === "pass2" ? 2 : null;
  return exercisesForPhase(exercises, phase).every((exercise) => confirmedTake(takes, exercise.id, pass));
}

export function pendingExercises(phase: "pass1" | "pass2" | "heldout", exercises: readonly ChordExercise[], takes: readonly ChordTakeRecord[]): ChordExercise[] {
  const pass = phase === "pass1" ? 1 : phase === "pass2" ? 2 : null;
  return exercisesForPhase(exercises, phase).filter((exercise) => !confirmedTake(takes, exercise.id, pass));
}

export function canEnterPhase(phase: ChordPhase, exercises: readonly ChordExercise[], takes: readonly ChordTakeRecord[]): boolean {
  if (phase === "catalogue" || phase === "pass1") return true;
  if (phase === "pass2") return phaseComplete("pass1", exercises, takes);
  if (phase === "heldout") return phaseComplete("pass2", exercises, takes);
  if (phase === "review" || phase === "search" || phase === "results") return phaseComplete("heldout", exercises, takes);
  return false;
}

export function suggestedPhase(
  exercises: readonly ChordExercise[],
  takes: readonly ChordTakeRecord[],
  run?: { status?: string; validation?: unknown } | null,
): ChordPhase {
  if (run?.validation) return "results";
  if (run?.status === "paused" || run?.status === "running") return "search";
  if (!phaseComplete("pass1", exercises, takes)) return takes.some((take) => take.pass === 1) ? "pass1" : "catalogue";
  if (!phaseComplete("pass2", exercises, takes)) return "pass2";
  if (!phaseComplete("heldout", exercises, takes)) return "heldout";
  return "review";
}

export function withoutExercisePass(takes: readonly ChordTakeRecord[], exerciseId: string, pass: 1 | 2 | null): ChordTakeRecord[] {
  return takes.filter((take) => !(take.exerciseId === exerciseId && take.pass === pass));
}

export function samePcmAsOtherPass(takes: readonly ChordTakeRecord[], exerciseId: string, pcmHashValue: string, pass: 1 | 2 | null): boolean {
  return takes.some((take) => take.exerciseId === exerciseId && take.pass !== pass && take.pass != null && take.pcmHash === pcmHashValue);
}

export function dropExerciseScores<T>(cache: Readonly<Record<string, T>>, exerciseId: string): Record<string, T> {
  const next: Record<string, T> = {};
  for (const [key, value] of Object.entries(cache)) {
    if (key === exerciseId || key.startsWith(`${exerciseId}:`)) continue;
    next[key] = value;
  }
  return next;
}

export function labelForTake(
  take: Pick<
    ChordTakeRecord,
    | "split"
    | "kind"
    | "expectedPositions"
    | "expectedSilentStrings"
    | "relativeEvents"
    | "onsetSample"
    | "stableStartSample"
    | "stableEndSample"
    | "sampleRate"
  >,
  strings: readonly ProfileString[],
  feature: { hop: number; analysisRate: number },
): ChordLabel {
  const openMidi = [6, 5, 4, 3, 2, 1].map((string) => {
    const row = strings.find((item) => item.string === string);
    if (!row) throw new Error("Chord label is missing a string");
    return row.openMidi;
  });
  const midiAtString = (string: number, fret: number) => (openMidi[6 - string] ?? 0) + fret;
  const positions = take.expectedPositions.map((position) => ({ ...position, midi: midiAtString(position.string, position.fret) }));
  const onsetMs = (take.onsetSample / take.sampleRate) * 1000;
  const endMs = (take.stableEndSample / take.sampleRate) * 1000;
  const events =
    take.kind === "events" && take.relativeEvents
      ? take.relativeEvents.map((event) => ({
          midi: midiAtString(event.string, event.fret),
          string: event.string,
          fret: event.fret,
          startMs: onsetMs + event.startOffsetMs,
          endMs: onsetMs + event.startOffsetMs + event.durationMs,
        }))
      : positions.map((position) => ({
          midi: position.midi,
          string: position.string,
          fret: position.fret,
          startMs: onsetMs,
          endMs,
        }));
  return {
    split: take.split,
    kind: take.kind,
    positions,
    silentStrings: [...take.expectedSilentStrings],
    onsetSample: take.onsetSample,
    stableStartSample: take.stableStartSample,
    stableEndSample: take.stableEndSample,
    sampleRate: take.sampleRate,
    hop: feature.hop,
    analysisRate: feature.analysisRate,
    openMidi,
    events,
  };
}
