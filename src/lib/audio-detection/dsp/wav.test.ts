import { describe, expect, it } from "vitest";
import { WavError, decodeWav, encodeWavInt16, toMono } from "./wav";

function writeFourCC(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < 4; i++) view.setUint8(offset + i, text.charCodeAt(i));
}

function buildWav(opts: {
  format: number;
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
  samples: number[];
  listBeforeData?: boolean;
  extensible?: boolean;
}): ArrayBuffer {
  const { format, channels, sampleRate, bitsPerSample, samples } = opts;
  const bytesPerSample = bitsPerSample / 8;
  const frames = samples.length / channels;
  const blockAlign = channels * bytesPerSample;
  const dataSize = frames * blockAlign;
  const fmtSize = opts.extensible ? 40 : 16;
  const listPayload = opts.listBeforeData ? new Uint8Array([1, 2, 3, 4, 5]) : null;
  const listBytes = listPayload ? 8 + listPayload.length + (listPayload.length & 1) : 0;
  const buffer = new ArrayBuffer(12 + 8 + fmtSize + listBytes + 8 + dataSize);
  const view = new DataView(buffer);
  writeFourCC(view, 0, "RIFF");
  view.setUint32(4, buffer.byteLength - 8, true);
  writeFourCC(view, 8, "WAVE");

  let offset = 12;
  writeFourCC(view, offset, "fmt ");
  view.setUint32(offset + 4, fmtSize, true);
  offset += 8;
  view.setUint16(offset, opts.extensible ? 0xfffe : format, true);
  view.setUint16(offset + 2, channels, true);
  view.setUint32(offset + 4, sampleRate, true);
  view.setUint32(offset + 8, sampleRate * blockAlign, true);
  view.setUint16(offset + 12, blockAlign, true);
  view.setUint16(offset + 14, bitsPerSample, true);
  if (opts.extensible) {
    view.setUint16(offset + 16, 22, true);
    view.setUint16(offset + 18, bitsPerSample, true);
    view.setUint32(offset + 20, channels === 1 ? 0x4 : 0x3, true);
    view.setUint16(offset + 24, format, true);
    // Rest of KSDATAFORMAT_SUBTYPE (PCM or float share the tail).
    const tail = [0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71];
    for (let i = 0; i < tail.length; i++) view.setUint8(offset + 26 + i, tail[i]);
  }
  offset += fmtSize;

  if (listPayload) {
    writeFourCC(view, offset, "LIST");
    view.setUint32(offset + 4, listPayload.length, true);
    for (let i = 0; i < listPayload.length; i++) view.setUint8(offset + 8 + i, listPayload[i]);
    offset += 8 + listPayload.length + (listPayload.length & 1);
  }

  writeFourCC(view, offset, "data");
  view.setUint32(offset + 4, dataSize, true);
  offset += 8;

  if (format === 3 && bitsPerSample === 32) {
    for (let i = 0; i < samples.length; i++) view.setFloat32(offset + i * 4, samples[i], true);
  } else if (format === 3 && bitsPerSample === 64) {
    for (let i = 0; i < samples.length; i++) view.setFloat64(offset + i * 8, samples[i], true);
  } else if (bitsPerSample === 8) {
    for (let i = 0; i < samples.length; i++) view.setUint8(offset + i, samples[i]);
  } else if (bitsPerSample === 16) {
    for (let i = 0; i < samples.length; i++) view.setInt16(offset + i * 2, samples[i], true);
  } else if (bitsPerSample === 24) {
    for (let i = 0; i < samples.length; i++) {
      let v = samples[i];
      if (v < 0) v += 0x1000000;
      view.setUint8(offset, v & 0xff);
      view.setUint8(offset + 1, (v >> 8) & 0xff);
      view.setUint8(offset + 2, (v >> 16) & 0xff);
      offset += 3;
    }
  } else if (bitsPerSample === 32) {
    for (let i = 0; i < samples.length; i++) view.setInt32(offset + i * 4, samples[i], true);
  }
  return buffer;
}

describe("decodeWav / encodeWavInt16", () => {
  it("round-trips Int16 within one LSB", () => {
    const frames = 64;
    const left = new Float32Array(frames);
    const right = new Float32Array(frames);
    for (let i = 0; i < frames; i++) {
      left[i] = Math.sin(i) * 0.9;
      right[i] = (i / frames) * 2 - 1;
    }
    left[0] = -1;
    left[1] = 1;
    left[2] = 0;
    const decoded = decodeWav(encodeWavInt16([left, right], 48000));
    expect(decoded.format).toBe("pcm");
    expect(decoded.bitsPerSample).toBe(16);
    expect(decoded.sampleRate).toBe(48000);
    expect(decoded.channels).toHaveLength(2);
    for (let i = 0; i < frames; i++) {
      expect(Math.abs(decoded.channels[0][i] - left[i])).toBeLessThanOrEqual(1 / 32768);
      expect(Math.abs(decoded.channels[1][i] - right[i])).toBeLessThanOrEqual(1 / 32768);
    }
  });

  it("decodes 24-bit PCM", () => {
    const decoded = decodeWav(
      buildWav({
        format: 1,
        channels: 1,
        sampleRate: 44100,
        bitsPerSample: 24,
        samples: [256, -8388608, 8388607],
      }),
    );
    expect(decoded.bitsPerSample).toBe(24);
    expect(decoded.channels[0][0]).toBeCloseTo(256 / 8388608, 7);
    expect(decoded.channels[0][1]).toBeCloseTo(-1, 7);
    expect(decoded.channels[0][2]).toBeCloseTo(8388607 / 8388608, 7);
  });

  it("decodes float32 and float64", () => {
    const f32 = decodeWav(
      buildWav({
        format: 3,
        channels: 1,
        sampleRate: 22050,
        bitsPerSample: 32,
        samples: [0.5, -0.25],
      }),
    );
    expect(f32.format).toBe("float");
    expect(f32.channels[0][0]).toBeCloseTo(0.5, 6);
    expect(f32.channels[0][1]).toBeCloseTo(-0.25, 6);

    const f64 = decodeWav(
      buildWav({
        format: 3,
        channels: 1,
        sampleRate: 22050,
        bitsPerSample: 64,
        samples: [0.125],
      }),
    );
    expect(f64.format).toBe("float");
    expect(f64.channels[0][0]).toBeCloseTo(0.125, 10);
  });

  it("decodes an extensible header", () => {
    const decoded = decodeWav(
      buildWav({
        format: 1,
        channels: 1,
        sampleRate: 48000,
        bitsPerSample: 16,
        samples: [16384],
        extensible: true,
      }),
    );
    expect(decoded.format).toBe("pcm");
    expect(decoded.channels[0][0]).toBeCloseTo(16384 / 32768, 6);
  });

  it("skips a LIST chunk that sits before data", () => {
    const decoded = decodeWav(
      buildWav({
        format: 1,
        channels: 1,
        sampleRate: 8000,
        bitsPerSample: 16,
        samples: [0, 32767],
        listBeforeData: true,
      }),
    );
    expect(decoded.channels[0][0]).toBe(0);
    expect(decoded.channels[0][1]).toBeCloseTo(32767 / 32768, 6);
  });

  it("throws WavError on a bad header, a bad format, and too many channels", () => {
    expect(() => decodeWav(new ArrayBuffer(4))).toThrow(WavError);
    const notWave = new ArrayBuffer(12);
    const view = new DataView(notWave);
    writeFourCC(view, 0, "RIFF");
    view.setUint32(4, 4, true);
    writeFourCC(view, 8, "NOPE");
    expect(() => decodeWav(notWave)).toThrow(WavError);
    expect(() =>
      decodeWav(
        buildWav({
          format: 2,
          channels: 1,
          sampleRate: 44100,
          bitsPerSample: 16,
          samples: [0],
        }),
      ),
    ).toThrow(WavError);
    expect(() =>
      decodeWav(
        buildWav({
          format: 1,
          channels: 3,
          sampleRate: 44100,
          bitsPerSample: 16,
          samples: [0, 0, 0],
        }),
      ),
    ).toThrow(/unsupported channel count/);
  });
});

describe("toMono", () => {
  it("selects a channel or averages them", () => {
    const decoded = decodeWav(
      encodeWavInt16([Float32Array.of(1, 0), Float32Array.of(0, 1)], 44100),
    );
    expect(Array.from(toMono(decoded, 0))).toEqual([
      expect.closeTo(1, 4),
      expect.closeTo(0, 4),
    ]);
    expect(toMono(decoded, 1)[1]).toBeGreaterThan(0.9);
    const mix = toMono(decoded, "mix");
    expect(mix[0]).toBeGreaterThan(0.4);
    expect(mix[0]).toBeLessThan(0.6);
    expect(mix[1]).toBeGreaterThan(0.4);
  });
});
