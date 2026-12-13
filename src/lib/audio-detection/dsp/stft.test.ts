import { describe, expect, it } from "vitest";
import { StftFramer } from "./stft";

function signal(index: number): number {
  return Math.fround(Math.sin(index * 0.017));
}

function writeSignal(framer: StftFramer, from: number, count: number): void {
  const buf = new Float32Array(Math.min(count, 8192));
  let left = count;
  let index = from;
  while (left > 0) {
    const n = Math.min(left, buf.length);
    for (let i = 0; i < n; i++) buf[i] = signal(index + i);
    framer.write(buf, n);
    index += n;
    left -= n;
  }
}

function expectRawFrame(start: number, end: number, rms: number, peak: number): void {
  let sumSq = 0;
  let expectPeak = 0;
  for (let i = start; i < end; i++) {
    const x = signal(i);
    sumSq += x * x;
    const ax = x < 0 ? -x : x;
    if (ax > expectPeak) expectPeak = ax;
  }
  const expectRms = Math.sqrt(sumSq / (end - start));
  expect(rms).toBeCloseTo(expectRms, 5);
  expect(peak).toBeCloseTo(expectPeak, 5);
}

describe("StftFramer", () => {
  it("waits for fftSize samples and lands frame ends on hop multiples", () => {
    const framer = new StftFramer({ fftSize: 4096, hop: 512 });
    writeSignal(framer, 0, 4095);
    expect(framer.computeNext()).toBeNull();
    expect(framer.nextFrameEnd()).toBe(4096);
    expect(framer.newestSample).toBe(4095);

    writeSignal(framer, 4095, 1);
    const frame = framer.computeNext();
    expect(frame).not.toBeNull();
    expect(frame!.startSample).toBe(0);
    expect(frame!.endSample).toBe(4096);
    expect(frame!.endSample % 512).toBe(0);
    expect(frame!.gapBefore).toBe(false);
    expect(frame!.frameIndex).toBe(0);
    expect(framer.nextFrameEnd()).toBe(4608);
    expectRawFrame(0, 4096, frame!.rms, frame!.peak);
  });

  it("aligns the first end when hop does not divide fftSize", () => {
    const framer = new StftFramer({ fftSize: 2048, hop: 300 });
    expect(framer.nextFrameEnd()).toBe(2100);
    writeSignal(framer, 0, 2099);
    expect(framer.computeNext()).toBeNull();
    writeSignal(framer, 2099, 1);
    const frame = framer.computeNext()!;
    expect(frame.endSample).toBe(2100);
    expect(frame.startSample).toBe(2100 - 2048);
  });

  it("markGap waits for fftSize fresh samples and flags only that frame", () => {
    const framer = new StftFramer({ fftSize: 4096, hop: 512 });
    writeSignal(framer, 0, 5000);
    while (framer.computeNext()) {
      /* drain */
    }
    const at = framer.newestSample;
    expect(at).toBe(5000);
    framer.markGap();
    expect(framer.nextFrameEnd()).toBe(at + 4096);

    writeSignal(framer, at, 4095);
    expect(framer.computeNext()).toBeNull();
    writeSignal(framer, at + 4095, 1 + 512);
    const flagged = framer.computeNext()!;
    expect(flagged.gapBefore).toBe(true);
    expect(flagged.startSample).toBe(at);
    expect(flagged.endSample).toBe(at + 4096);
    expect((flagged.endSample - at) % 512).toBe(0);

    const next = framer.computeNext()!;
    expect(next.gapBefore).toBe(false);
    expect(next.endSample).toBe(at + 4096 + 512);
  });

  it("skipTo drops intervening frames and sets gapBefore", () => {
    const framer = new StftFramer({ fftSize: 4096, hop: 512 });
    const target = 4096 + 512 * 6;
    writeSignal(framer, 0, target);
    const first = framer.computeNext()!;
    expect(first.endSample).toBe(4096);
    const reused = first.re;

    framer.skipTo(target);
    const skipped = framer.computeNext()!;
    expect(skipped.endSample).toBe(target);
    expect(skipped.gapBefore).toBe(true);
    expect(skipped.frameIndex).toBe(1);
    expect(skipped.re).toBe(reused);
    expect(framer.computeNext()).toBeNull();
  });

  it("reads the right samples after the ring has wrapped three times", () => {
    const ringSize = 65536;
    const framer = new StftFramer({ fftSize: 4096, hop: 512, ringSize });
    const total = ringSize * 3;
    let cursor = 0;
    let frames = 0;
    const chunk = 4096;
    while (cursor < total) {
      const n = Math.min(chunk, total - cursor);
      writeSignal(framer, cursor, n);
      cursor += n;
      for (;;) {
        const frame = framer.computeNext();
        if (!frame) break;
        expect(frame.endSample % 512).toBe(0);
        expectRawFrame(frame.startSample, frame.endSample, frame.rms, frame.peak);
        frames++;
      }
    }
    expect(frames).toBe(Math.floor((total - 4096) / 512) + 1);
  });
});
