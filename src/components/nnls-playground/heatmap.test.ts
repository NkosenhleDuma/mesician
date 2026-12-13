import { describe, expect, it } from "vitest";
import { heatmapScale } from "./heatmap";

describe("heatmapScale", () => {
  it("returns the 99th percentile and falls back to 1 when nothing is positive", () => {
    const values = new Float32Array(100);
    for (let i = 0; i < values.length; i++) values[i] = i + 1;
    expect(heatmapScale(values)).toBe(99);
    expect(heatmapScale(new Float32Array())).toBe(1);
    expect(heatmapScale(new Float32Array([0, 0, 0]))).toBe(1);
  });
});
