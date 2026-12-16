import { describe, expect, it } from "vitest";
import { storedPluck } from "./useCalibrationLoop";

describe("storedPluck", () => {
  it("stores a clean accept without a flag", () => {
    expect(storedPluck("accept", false)).toEqual({ save: true, accepted: true, flagged: false });
  });

  it("stores a flag for review and discards a reject", () => {
    expect(storedPluck("flag", false)).toEqual({ save: true, accepted: false, flagged: true });
    expect(storedPluck("reject", false)).toEqual({ save: false, accepted: false, flagged: false });
  });

  it("keeps a rejected or flagged take when the cell is overridden", () => {
    expect(storedPluck("reject", true)).toEqual({ save: true, accepted: true, flagged: true });
    expect(storedPluck("flag", true)).toEqual({ save: true, accepted: true, flagged: true });
    expect(storedPluck("accept", true)).toEqual({ save: true, accepted: true, flagged: false });
  });
});
