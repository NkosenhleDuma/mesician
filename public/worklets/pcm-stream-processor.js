/**
 * Streaming PCM capture for the NNLS detector.
 * Copies one selected channel (or a mix) into 1024-sample chunks and transfers
 * them to a worker port. Steady state reuses recycled buffers.
 */
const CHUNK = 1024;
const POOL_MAX = 32;
const METER_INTERVAL_SEC = 1 / 15;

class PcmStreamProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.channelIndex = 0;
    this.workerPort = null;
    this.pool = [];
    this.cur = null;
    this.curFill = 0;
    this.seq = 0;
    this.totalSamples = 0;
    this.chunkCtxFrame = 0;
    this.expectedFrame = null;
    this.pendingGap = true;
    this.allocs = 0;
    this.chunkPeak = 0;
    this.chunkSumSq = 0;
    this.chunkClipped = false;
    this.meterPeak = 0;
    this.meterSumSq = 0;
    this.meterN = 0;
    this.meterClipped = false;
    this.meterLastTime = 0;

    this.port.onmessage = (ev) => {
      const msg = ev.data;
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "config") {
        this.channelIndex = msg.channelIndex;
      } else if (msg.type === "attachPort") {
        this.attachWorker(ev.ports && ev.ports[0]);
      } else if (msg.type === "detach") {
        this.detachWorker();
      }
    };
  }

  attachWorker(port) {
    this.detachWorker();
    if (!port) return;
    this.workerPort = port;
    port.onmessage = (ev) => {
      const msg = ev.data;
      if (!msg || msg.type !== "recycle" || !msg.buffer) return;
      if (this.pool.length >= POOL_MAX) return;
      const recycled = new Float32Array(msg.buffer);
      if (recycled.length === CHUNK) this.pool.push(recycled);
    };
  }

  detachWorker() {
    if (this.workerPort) this.workerPort.onmessage = null;
    this.workerPort = null;
  }

  takeBuffer() {
    const reused = this.pool.pop();
    if (reused) return reused;
    this.allocs += 1;
    return new Float32Array(CHUNK);
  }

  sampleAt(channels, index) {
    if (!channels || channels.length === 0) return 0;
    if (this.channelIndex === "mix") {
      let sum = 0;
      let n = 0;
      for (let c = 0; c < channels.length; c++) {
        const ch = channels[c];
        if (ch && index < ch.length) {
          sum += ch[index];
          n += 1;
        }
      }
      return n > 0 ? sum / n : 0;
    }
    const wanted = this.channelIndex === 1 ? 1 : 0;
    const ch = channels[wanted] || channels[0];
    return ch && index < ch.length ? ch[index] : 0;
  }

  flushChunk() {
    const cur = this.cur;
    const rms = Math.sqrt(this.chunkSumSq / CHUNK);
    const message = {
      type: "pcm",
      seq: this.seq,
      startSample: this.totalSamples,
      ctxFrameAtStart: this.chunkCtxFrame,
      sampleRate,
      peak: this.chunkPeak,
      rms,
      clipped: this.chunkClipped,
      gap: this.pendingGap,
      allocs: this.allocs,
      data: cur,
    };
    this.cur = null;
    this.curFill = 0;
    this.chunkPeak = 0;
    this.chunkSumSq = 0;
    this.chunkClipped = false;
    this.pendingGap = false;
    this.seq += 1;
    this.totalSamples += CHUNK;
    if (this.workerPort) this.workerPort.postMessage(message, [cur.buffer]);
    else if (this.pool.length < POOL_MAX) this.pool.push(cur);
  }

  process(inputs) {
    const channels = inputs[0];
    const quantum = (channels && channels[0] && channels[0].length) || 128;
    const frame = globalThis.currentFrame;
    if (this.expectedFrame !== null && frame !== this.expectedFrame) this.pendingGap = true;
    this.expectedFrame = frame + quantum;

    for (let i = 0; i < quantum; i++) {
      const x = this.sampleAt(channels, i);
      const ax = x < 0 ? -x : x;
      if (!this.cur) this.cur = this.takeBuffer();
      if (this.curFill === 0) this.chunkCtxFrame = frame + i;
      if (ax > this.chunkPeak) this.chunkPeak = ax;
      this.chunkSumSq += x * x;
      if (ax >= 0.999) this.chunkClipped = true;
      this.cur[this.curFill] = x;
      this.curFill += 1;

      if (ax > this.meterPeak) this.meterPeak = ax;
      this.meterSumSq += x * x;
      this.meterN += 1;
      if (ax >= 0.999) this.meterClipped = true;

      if (this.curFill === CHUNK) this.flushChunk();
    }

    const now = typeof globalThis.currentTime === "number" ? globalThis.currentTime : frame / sampleRate;
    if (now - this.meterLastTime >= METER_INTERVAL_SEC) {
      const rms = this.meterN > 0 ? Math.sqrt(this.meterSumSq / this.meterN) : 0;
      this.port.postMessage({
        type: "meter",
        peak: this.meterPeak,
        rms,
        clipped: this.meterClipped,
        ctxFrame: frame,
        allocs: this.allocs,
      });
      this.meterPeak = 0;
      this.meterSumSq = 0;
      this.meterN = 0;
      this.meterClipped = false;
      this.meterLastTime = now;
    }
    return true;
  }
}

registerProcessor("pcm-stream-processor", PcmStreamProcessor);
