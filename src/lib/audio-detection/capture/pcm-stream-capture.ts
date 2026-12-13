/**
 * Main-thread loader for `public/worklets/pcm-stream-processor.js`.
 * The worker port is transferred to the worklet; this class does not own the worker.
 */

const MODULE_PATH = "/worklets/pcm-stream-processor.js";

const modulePromises = new WeakMap<AudioContext, Promise<void>>();

export type ChannelSelect = 0 | 1 | "mix";

export type MeterReading = {
  peak: number;
  rms: number;
  clipped: boolean;
  ctxFrame: number;
  allocs?: number;
};

export class PcmStreamCapture {
  private node: AudioWorkletNode | null = null;
  private streamSource: MediaStreamAudioSourceNode | null = null;
  private stream: MediaStream | null = null;
  private readonly onEnded = (): void => {
    this.onDeviceLost?.();
  };

  onMeter: ((reading: MeterReading) => void) | null = null;
  onDeviceLost: (() => void) | null = null;

  constructor(private readonly ctx: AudioContext) {}

  /** `addModule` once per context. */
  static ensureModule(ctx: AudioContext): Promise<void> {
    let pending = modulePromises.get(ctx);
    if (!pending) {
      const url =
        typeof window !== "undefined" ? new URL(MODULE_PATH, window.location.origin).href : MODULE_PATH;
      pending = ctx.audioWorklet.addModule(url).catch((err: unknown) => {
        modulePromises.delete(ctx);
        throw err;
      });
      modulePromises.set(ctx, pending);
    }
    return pending;
  }

  get sourceSampleRate(): number {
    return this.ctx.sampleRate;
  }

  async connect(stream: MediaStream, opts: { channel: ChannelSelect; workerPort?: MessagePort }): Promise<void> {
    await PcmStreamCapture.ensureModule(this.ctx);
    this.disconnect();

    const node = new AudioWorkletNode(this.ctx, "pcm-stream-processor", {
      numberOfInputs: 1,
      numberOfOutputs: 0,
      channelCount: 2,
      channelCountMode: "explicit",
      channelInterpretation: "discrete",
    });
    node.port.onmessage = (ev: MessageEvent) => {
      const reading = asMeter(ev.data);
      if (reading) this.onMeter?.(reading);
    };
    node.port.postMessage({ type: "config", channelIndex: opts.channel });
    if (opts.workerPort) node.port.postMessage({ type: "attachPort" }, [opts.workerPort]);

    const source = this.ctx.createMediaStreamSource(stream);
    source.connect(node);
    this.node = node;
    this.streamSource = source;
    this.watch(stream);
  }

  setChannel(channel: ChannelSelect): void {
    this.node?.port.postMessage({ type: "config", channelIndex: channel });
  }

  /** Tell the worklet to drop its worker port, then disconnect the graph. */
  disconnect(): void {
    this.unwatch();
    const node = this.node;
    if (node) {
      node.port.postMessage({ type: "detach" });
      node.port.onmessage = null;
      try {
        node.disconnect();
      } catch {
        /* already disconnected */
      }
    }
    if (this.streamSource) {
      try {
        this.streamSource.disconnect();
      } catch {
        /* already disconnected */
      }
    }
    this.node = null;
    this.streamSource = null;
  }

  private watch(stream: MediaStream): void {
    this.unwatch();
    this.stream = stream;
    stream.addEventListener("inactive", this.onEnded);
    for (const track of stream.getAudioTracks()) track.addEventListener("ended", this.onEnded);
  }

  private unwatch(): void {
    const stream = this.stream;
    if (!stream) return;
    stream.removeEventListener("inactive", this.onEnded);
    for (const track of stream.getAudioTracks()) track.removeEventListener("ended", this.onEnded);
    this.stream = null;
  }
}

function asMeter(data: unknown): MeterReading | null {
  if (!data || typeof data !== "object") return null;
  const msg = data as Record<string, unknown>;
  if (msg.type !== "meter") return null;
  if (
    typeof msg.peak !== "number" ||
    typeof msg.rms !== "number" ||
    typeof msg.clipped !== "boolean" ||
    typeof msg.ctxFrame !== "number"
  ) {
    return null;
  }
  return {
    peak: msg.peak,
    rms: msg.rms,
    clipped: msg.clipped,
    ctxFrame: msg.ctxFrame,
    allocs: typeof msg.allocs === "number" ? msg.allocs : undefined,
  };
}
