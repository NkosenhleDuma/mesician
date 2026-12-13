import { describe, expect, it, vi } from "vitest";
import { TypedEmitter } from "./emitter";

describe("TypedEmitter", () => {
  it("stops calling a listener after unsubscribe", () => {
    const emitter = new TypedEmitter<{ tick: number }>();
    const seen: number[] = [];
    const off = emitter.on("tick", (value) => seen.push(value));
    emitter.emit("tick", 1);
    off();
    emitter.emit("tick", 2);
    expect(seen).toEqual([1]);
  });

  it("keeps later listeners when one throws", () => {
    const emitter = new TypedEmitter<{ tick: number }>();
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const seen: number[] = [];
    emitter.on("tick", () => {
      throw new Error("listener failed");
    });
    emitter.on("tick", (value) => seen.push(value));
    expect(() => emitter.emit("tick", 4)).not.toThrow();
    expect(seen).toEqual([4]);
    emitter.clear();
    emitter.emit("tick", 5);
    expect(seen).toEqual([4]);
    error.mockRestore();
  });
});
