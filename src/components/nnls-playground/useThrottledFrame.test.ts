import { describe, expect, it } from "vitest";
import { frameDue } from "./useThrottledFrame";

describe("frameDue", () => {
  it("draws the first frame and then waits for the interval", () => {
    expect(frameDue(0, 0, 12, false)).toBe(true);
    expect(frameDue(50, 10, 12, false)).toBe(false);
    expect(frameDue(10 + 1000 / 12, 10, 12, false)).toBe(true);
  });

  it("does not draw while the document is hidden", () => {
    expect(frameDue(1000, 0, 12, true)).toBe(false);
  });
});
