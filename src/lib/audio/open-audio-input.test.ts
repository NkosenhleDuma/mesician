import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AudioInputError,
  type AudioInputCode,
  type AudioInputStage,
  describeAudioInputError,
  withTimeout,
} from "./open-audio-input";

describe("withTimeout", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("resolves with the original value", async () => {
    await expect(withTimeout(Promise.resolve("ok"), 1_000, "resume")).resolves.toBe("ok");
  });

  it("rejects with the original error", async () => {
    const err = new Error("boom");
    await expect(withTimeout(Promise.reject(err), 1_000, "resume")).rejects.toBe(err);
  });

  it("times out as an AudioInputError for the stage passed in", async () => {
    vi.useFakeTimers();
    const pending = withTimeout(new Promise<string>(() => {}), 500, "get-user-media");
    const settled = pending.then(
      () => {
        throw new Error("expected a timeout");
      },
      (err: unknown) => err,
    );
    await vi.advanceTimersByTimeAsync(500);
    const err = await settled;
    expect(err).toBeInstanceOf(AudioInputError);
    expect(err).toMatchObject({ code: "timeout", stage: "get-user-media" });
  });
});

describe("describeAudioInputError", () => {
  const cases: Array<{ code: AudioInputCode; stage: AudioInputStage; message: string }> = [
    {
      code: "insecure",
      stage: "secure-context",
      message: "Mic blocked: open this page over HTTPS.",
    },
    {
      code: "unsupported",
      stage: "create-context",
      message: "Could not start audio in this browser.",
    },
    {
      code: "unsupported",
      stage: "get-user-media",
      message: "This browser cannot open a microphone.",
    },
    { code: "permission", stage: "get-user-media", message: "Mic permission denied." },
    { code: "not-found", stage: "get-user-media", message: "No microphone found." },
    {
      code: "overconstrained",
      stage: "get-user-media",
      message: "The microphone rejected the requested audio settings.",
    },
    {
      code: "timeout",
      stage: "get-user-media",
      message: "Microphone permission prompt timed out — tap Retry and allow the mic.",
    },
    { code: "timeout", stage: "resume", message: "Audio did not start in time. Tap Retry." },
    { code: "timeout", stage: "create-context", message: "Audio startup timed out. Tap Retry." },
    { code: "unknown", stage: "get-user-media", message: "Mic unavailable." },
  ];

  it.each(cases)("maps $code at $stage", ({ code, stage, message }) => {
    expect(describeAudioInputError(new AudioInputError(stage, code, "raw"))).toBe(message);
  });
});
