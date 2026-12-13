import { describe, expect, it } from "vitest";
import { estimateProfileBytes, requestPersistentStorage } from "./persistence";

describe("estimateProfileBytes", () => {
  const frames = (4 + 24) * 1479 * 4;
  const audio = 65 * 1024;

  it("counts frames and optional audio per pluck", () => {
    expect(estimateProfileBytes(1, 1, false)).toBe(frames);
    expect(estimateProfileBytes(2, 3, true)).toBe(2 * 3 * (frames + audio));
    expect(estimateProfileBytes(4)).toBe(4 * 3 * (frames + audio));
  });
});

describe("requestPersistentStorage", () => {
  it("reports unsupported when the Storage API is missing", async () => {
    expect(await requestPersistentStorage()).toBe("unsupported");
  });
});
