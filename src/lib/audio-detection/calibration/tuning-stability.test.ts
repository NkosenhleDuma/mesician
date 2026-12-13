import { describe, expect, it } from "vitest";
import { pushTuningReading } from "./tuning-stability";

describe("pushTuningReading", () => {
  it("locks the median of five readings within ±3 cents", () => {
    const locked = [10, 11, 9, 12, 10].reduce(
      (state, cents) => pushTuningReading(state.buffer, cents, 0.9),
      { buffer: [] as number[], locked: null as number | null },
    );
    expect(locked.locked).toBe(10);
    expect(locked.buffer).toEqual([]);
  });

  it("drops the streak when confidence falls or the pitch jumps", () => {
    const started = pushTuningReading([1, 1, 1], null, 0.95);
    expect(started.buffer).toEqual([]);
    const jumped = [0, 0, 0, 0].reduce((buffer, cents) => pushTuningReading(buffer, cents, 0.9).buffer, [] as number[]);
    expect(pushTuningReading(jumped, 20, 0.9).locked).toBeNull();
  });
});
