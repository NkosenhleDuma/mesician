import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AudioCaptureWorklet, PcmTailPayload } from "@/lib/audio/audio-capture-worklet";
import { MonoPitchFallbackDetector } from "./mono-pitch-fallback";

const SAMPLE_RATE = 22050;
const WINDOW = 2048;
const POLL_MS = 50;

function sine(freqHz: number, amplitude = 0.2): Float32Array {
  const pcm = new Float32Array(WINDOW);
  for (let i = 0; i < WINDOW; i++) {
    pcm[i] = amplitude * Math.sin((2 * Math.PI * freqHz * i) / SAMPLE_RATE);
  }
  return pcm;
}

function tail(pcm: Float32Array): PcmTailPayload {
  return { pcm, writeTotal: pcm.length, audioCtxTime: 0, sampleRate: SAMPLE_RATE };
}

async function advancePolls(count: number): Promise<void> {
  for (let i = 0; i < count; i++) await vi.advanceTimersByTimeAsync(POLL_MS);
}

describe("MonoPitchFallbackDetector", () => {
  const notes: number[] = [];
  let detector: MonoPitchFallbackDetector | null = null;
  let pcm = sine(440);

  beforeEach(() => {
    notes.length = 0;
    pcm = sine(440);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    vi.stubGlobal("window", {
      setInterval: (handler: () => void, timeout?: number) => setInterval(handler, timeout),
      clearInterval: (id: unknown) => {
        clearInterval(id as ReturnType<typeof setInterval>);
      },
    });
  });

  afterEach(() => {
    detector?.stop();
    detector = null;
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function start(capturePcm: () => Float32Array): MonoPitchFallbackDetector {
    const capture = {
      requestPcmTail: () => Promise.resolve(tail(capturePcm())),
    } as unknown as AudioCaptureWorklet;
    detector = new MonoPitchFallbackDetector(capture, (ev) => {
      notes.push(ev.pitchMidi);
    });
    detector.start();
    return detector;
  }

  it("emits one note-on for a sustained pitch", async () => {
    start(() => pcm);
    await advancePolls(2);
    expect(notes).toEqual([69]);
    await advancePolls(4);
    expect(notes).toEqual([69]);
  });

  it("emits the same pitch again after RMS falls below half the note peak", async () => {
    start(() => pcm);
    await advancePolls(2);
    expect(notes).toEqual([69]);

    pcm = new Float32Array(WINDOW);
    await advancePolls(1);
    pcm = sine(440);
    await advancePolls(2);
    expect(notes).toEqual([69, 69]);
  });

  it("emits a pitch change without waiting for an RMS drop", async () => {
    start(() => pcm);
    await advancePolls(2);
    expect(notes).toEqual([69]);

    pcm = sine(329.63);
    await advancePolls(2);
    expect(notes).toEqual([69, 64]);
  });
});
