import { scoreChordClip, type ChordClipScore, type ChordLabel, type EvaluationSpec } from "@/lib/audio-detection/debug/chord-metrics";
import type { DetectorEvent, FrameSummary } from "@/lib/audio-detection/detector/detector";

export type ReplayClip = {
  id: string;
  pcm: Float32Array;
  sampleRate: number;
  label: ChordLabel;
};

export type ReplayEngine = {
  reset(): void;
  push(pcm: Float32Array, sampleRate: number): { summaries: FrameSummary[]; events: DetectorEvent[] };
};

/** One solver reset per clip. Stop is checked before each clip so a pause does not finish the current buffer twice. */
export function replayLabelledClips(
  clips: readonly ReplayClip[],
  engine: ReplayEngine,
  spec?: EvaluationSpec,
  stop?: () => boolean,
): Array<{ id: string; score: ChordClipScore }> {
  const scores: Array<{ id: string; score: ChordClipScore }> = [];
  for (const clip of clips) {
    if (stop?.()) throw new Error("cancelled");
    engine.reset();
    const { summaries, events } = engine.push(clip.pcm, clip.sampleRate);
    scores.push({ id: clip.id, score: scoreChordClip(summaries, events, clip.label, spec) });
  }
  return scores;
}
