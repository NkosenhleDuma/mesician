import { afterEach, describe, expect, it, vi } from "vitest";
import { NOTE_GAME_CONFIG, getDifficulty } from "./config";
import { NoteGameEngine } from "./game-engine";
import type { NoteGameSessionConfig } from "./types";

const config: NoteGameSessionConfig = {
  mode: "wide",
  difficulty: "medium",
  accidentalMode: "naturals",
  fretboardLength: 12,
  durationSec: 60,
};

describe("NoteGameEngine gaps", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("hides the next note during the gap, then opens a scoring window", () => {
    vi.useFakeTimers();
    const engine = new NoteGameEngine();
    engine.start(config);
    const first = engine.getState().currentChallenge;
    expect(first).not.toBeNull();
    expect(engine.getState().challengeState).toBe("waiting");

    engine.handleDetectedNote({
      pitchMidi: 60 + first!.targetPitchClass,
      timeMs: first!.startedAt + 200,
      velocity: 100,
    });
    expect(engine.getState().challengeState).toBe("gap");
    expect(engine.getState().currentChallenge).toBeNull();

    vi.advanceTimersByTime(NOTE_GAME_CONFIG.gapMs - 1);
    expect(engine.getState().challengeState).toBe("gap");

    vi.advanceTimersByTime(1);
    const next = engine.getState();
    expect(next.challengeState).toBe("waiting");
    expect(next.currentChallenge).not.toBeNull();
    expect(next.challengeRemainingMs).toBe(getDifficulty("medium").answerWindowMs);
    engine.dispose();
  });

  it("ignores a detection during the gap", () => {
    vi.useFakeTimers();
    const engine = new NoteGameEngine();
    engine.start(config);
    const first = engine.getState().currentChallenge!;
    engine.handleDetectedNote({
      pitchMidi: 60 + first.targetPitchClass,
      timeMs: first.startedAt + 100,
      velocity: 100,
    });
    const score = engine.getState().score;
    engine.handleDetectedNote({ pitchMidi: 61, timeMs: first.startedAt + 300, velocity: 100 });
    expect(engine.getState().score).toBe(score);
    expect(engine.getState().wrongNotes).toBe(0);
    expect(engine.getState().challengeState).toBe("gap");
    engine.dispose();
  });
});
