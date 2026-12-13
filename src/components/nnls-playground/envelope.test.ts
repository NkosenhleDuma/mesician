import { describe, expect, it } from "vitest";
import { envelope } from "./envelope";

describe("envelope", () => {
  it("buckets min and max across the buffer", () => {
    const result = envelope([0, 1, -1, 0.5], 2);
    expect(Array.from(result.min)).toEqual([0, -1]);
    expect(Array.from(result.max)).toEqual([1, 0.5]);
  });

  it("returns zeros for an empty buffer", () => {
    const result = envelope([], 4);
    expect(Array.from(result.min)).toEqual([0, 0, 0, 0]);
    expect(Array.from(result.max)).toEqual([0, 0, 0, 0]);
  });
});
