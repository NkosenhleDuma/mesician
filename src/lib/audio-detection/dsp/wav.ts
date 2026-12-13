export type DecodedWav = {
  sampleRate: number;
  channels: Float32Array[];
  bitsPerSample: number;
  format: "pcm" | "float";
};

export class WavError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WavError";
  }
}

type ParsedFormat = {
  audioFormat: number;
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
  blockAlign: number;
  kind: "pcm" | "float";
};

function fourCC(view: DataView, offset: number): string {
  return String.fromCharCode(
    view.getUint8(offset),
    view.getUint8(offset + 1),
    view.getUint8(offset + 2),
    view.getUint8(offset + 3),
  );
}

/**
 * Read a little-endian PCM or IEEE-float WAV.
 * Chunks may arrive in any order. Unknown chunks (`LIST`, `fact`, …) are skipped.
 * Integer samples are scaled by `1 / 2^(bits-1)`. 8-bit PCM is unsigned.
 */
export function decodeWav(buf: ArrayBuffer): DecodedWav {
  if (buf.byteLength < 12) throw new WavError("WAV too small");
  const view = new DataView(buf);
  if (fourCC(view, 0) !== "RIFF") throw new WavError("missing RIFF header");
  if (fourCC(view, 8) !== "WAVE") throw new WavError("missing WAVE header");

  let fmt: ParsedFormat | null = null;
  let dataOffset = -1;
  let dataSize = 0;
  let offset = 12;

  while (offset + 8 <= buf.byteLength) {
    const id = fourCC(view, offset);
    const size = view.getUint32(offset + 4, true);
    const start = offset + 8;
    if (size < 0 || start + size > buf.byteLength) {
      throw new WavError(`chunk ${id.trim()} exceeds the file`);
    }
    if (id === "fmt ") fmt = parseFmt(view, start, size);
    else if (id === "data") {
      dataOffset = start;
      dataSize = size;
    }
    offset = start + size + (size & 1);
  }

  if (!fmt) throw new WavError("missing fmt chunk");
  if (dataOffset < 0) throw new WavError("missing data chunk");
  return readInterleaved(view, dataOffset, dataSize, fmt);
}

export function encodeWavInt16(channels: Float32Array[], sampleRate: number): ArrayBuffer {
  if (channels.length < 1 || channels.length > 2) {
    throw new WavError("unsupported channel count");
  }
  if (!Number.isInteger(sampleRate) || sampleRate <= 0) {
    throw new WavError("invalid sample rate");
  }
  const frames = channels[0].length;
  for (const ch of channels) {
    if (ch.length !== frames) throw new WavError("channel lengths differ");
  }

  const numChannels = channels.length;
  const blockAlign = numChannels * 2;
  const dataSize = frames * blockAlign;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  writeFourCC(view, 0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeFourCC(view, 8, "WAVE");
  writeFourCC(view, 12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true);
  writeFourCC(view, 36, "data");
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < numChannels; c++) {
      let x = channels[c][i];
      if (x > 1) x = 1;
      else if (x < -1) x = -1;
      let q = Math.round(x * 32768);
      if (q > 32767) q = 32767;
      else if (q < -32768) q = -32768;
      view.setInt16(offset, q, true);
      offset += 2;
    }
  }
  return buffer;
}

/** Pick one channel, or the average of the channels present. */
export function toMono(decoded: DecodedWav, channel: 0 | 1 | "mix"): Float32Array {
  const channels = decoded.channels;
  if (channel === "mix") {
    const frames = channels[0].length;
    const out = new Float32Array(frames);
    const n = channels.length;
    for (let i = 0; i < frames; i++) {
      let sum = 0;
      for (let c = 0; c < n; c++) sum += channels[c][i];
      out[i] = sum / n;
    }
    return out;
  }
  return channels[channel] ?? channels[0];
}

function writeFourCC(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < 4; i++) view.setUint8(offset + i, text.charCodeAt(i));
}

function parseFmt(view: DataView, offset: number, size: number): ParsedFormat {
  if (size < 16) throw new WavError("fmt chunk is too small");
  let audioFormat = view.getUint16(offset, true);
  const channels = view.getUint16(offset + 2, true);
  const sampleRate = view.getUint32(offset + 4, true);
  const blockAlign = view.getUint16(offset + 12, true);
  let bitsPerSample = view.getUint16(offset + 14, true);

  if (audioFormat === 0xfffe) {
    if (size < 40) throw new WavError("extensible fmt chunk is too small");
    const validBits = view.getUint16(offset + 18, true);
    audioFormat = view.getUint16(offset + 24, true);
    if (validBits > 0) bitsPerSample = validBits;
  }

  if (channels < 1 || channels > 2) throw new WavError("unsupported channel count");
  if (sampleRate <= 0) throw new WavError("invalid sample rate");
  if (bitsPerSample <= 0 || bitsPerSample % 8 !== 0) throw new WavError("unsupported bit depth");

  let kind: "pcm" | "float";
  if (audioFormat === 1) {
    if (bitsPerSample !== 8 && bitsPerSample !== 16 && bitsPerSample !== 24 && bitsPerSample !== 32) {
      throw new WavError("unsupported bit depth");
    }
    kind = "pcm";
  } else if (audioFormat === 3) {
    if (bitsPerSample !== 32 && bitsPerSample !== 64) throw new WavError("unsupported bit depth");
    kind = "float";
  } else {
    throw new WavError(`unsupported WAV format ${audioFormat}`);
  }

  const packed = channels * (bitsPerSample / 8);
  if (blockAlign < packed) throw new WavError("invalid block align");

  return { audioFormat, channels, sampleRate, bitsPerSample, blockAlign, kind };
}

function readInterleaved(view: DataView, offset: number, size: number, fmt: ParsedFormat): DecodedWav {
  const frames = Math.floor(size / fmt.blockAlign);
  const channels: Float32Array[] = [];
  for (let c = 0; c < fmt.channels; c++) channels.push(new Float32Array(frames));
  const bytesPerSample = fmt.bitsPerSample / 8;
  const scale = fmt.kind === "pcm" ? 1 / 2 ** (fmt.bitsPerSample - 1) : 1;

  for (let i = 0; i < frames; i++) {
    const frame = offset + i * fmt.blockAlign;
    for (let c = 0; c < fmt.channels; c++) {
      channels[c][i] = readSample(view, frame + c * bytesPerSample, fmt, scale);
    }
  }

  return {
    sampleRate: fmt.sampleRate,
    channels,
    bitsPerSample: fmt.bitsPerSample,
    format: fmt.kind,
  };
}

function readSample(view: DataView, offset: number, fmt: ParsedFormat, scale: number): number {
  if (fmt.kind === "float") {
    return fmt.bitsPerSample === 32 ? view.getFloat32(offset, true) : view.getFloat64(offset, true);
  }
  switch (fmt.bitsPerSample) {
    case 8:
      return (view.getUint8(offset) - 128) * scale;
    case 16:
      return view.getInt16(offset, true) * scale;
    case 24: {
      const v = view.getUint8(offset) | (view.getUint8(offset + 1) << 8) | (view.getUint8(offset + 2) << 16);
      const signed = v & 0x800000 ? v - 0x1000000 : v;
      return signed * scale;
    }
    case 32:
      return view.getInt32(offset, true) * scale;
    default:
      throw new WavError("unsupported bit depth");
  }
}
