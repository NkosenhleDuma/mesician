import { readSessionPointer } from "@/lib/audio-detection/calibration/session-keys";
import { PcmStreamCapture, type ChannelSelect } from "@/lib/audio-detection/capture/pcm-stream-capture";
import type { ProfileRepository } from "@/lib/audio-detection/profiles/repository";
import type { SessionRecord } from "@/lib/audio-detection/profiles/schema";
import {
  DEFAULT_DETECTOR_CONFIG,
  mergeDetectorConfig,
  type DeepPartial,
  type DetectorConfig,
  type FeatureConfig,
} from "@/lib/audio-detection/shared/config";
import { featureFingerprint } from "@/lib/audio-detection/shared/fingerprint";
import type { SolverBackendName } from "@/lib/audio-detection/shared/types";
import { NnlsWorkerClient, type OfflineAnalysisResult } from "@/lib/audio-detection/worker/nnls-worker-client";
import {
  DetectorError,
  type DetectorEvent,
  type DetectorEventMap,
  type DetectorEventName,
  type DetectorStatusInfo,
  type FrameSummary,
  type PitchDetectorEngine,
} from "./detector";
import { TypedEmitter } from "./emitter";
import { strictStatus } from "./strict-status";

export class NnlsDetector implements PitchDetectorEngine {
  readonly kind = "nnls";
  private readonly emitter = new TypedEmitter<DetectorEventMap>();
  private readonly client: NnlsWorkerClient;
  private readonly ownsClient: boolean;
  private readonly capture: PcmStreamCapture;
  private readonly repo: ProfileRepository;
  private readonly wasmBaseUrl: string | undefined;
  private config: DetectorConfig;
  private channel: ChannelSelect;
  private inputGain = 1;
  private running = false;
  private backend: SolverBackendName | undefined;
  private revertFeature: FeatureConfig | null = null;
  private readonly offs: Array<() => void> = [];
  private status: DetectorStatusInfo = { state: "idle", strict: false, strictBlockers: [] };

  constructor(opts: {
    ctx: AudioContext;
    stream: MediaStream;
    channel: ChannelSelect;
    repo: ProfileRepository;
    client?: NnlsWorkerClient;
    config?: DeepPartial<DetectorConfig>;
    wasmBaseUrl?: string;
  }) {
    this.client = opts.client ?? new NnlsWorkerClient();
    this.ownsClient = opts.client === undefined;
    this.capture = new PcmStreamCapture(opts.ctx);
    this.repo = opts.repo;
    this.channel = opts.channel;
    this.config = mergeDetectorConfig(DEFAULT_DETECTOR_CONFIG, opts.config ?? {});
    this.wasmBaseUrl = opts.wasmBaseUrl;
    this.stream = opts.stream;
    this.ctx = opts.ctx;
  }

  private readonly stream: MediaStream;
  private readonly ctx: AudioContext;

  async init(): Promise<void> {
    await PcmStreamCapture.ensureModule(this.ctx);
    const ready = await this.client.init({ config: this.config, wasmBaseUrl: this.wasmBaseUrl });
    if (ready.backend === "ts" || ready.backend === "wasm-scalar" || ready.backend === "wasm-simd") {
      this.backend = ready.backend;
    }
    this.offs.push(
      this.client.on("event", (msg) => {
        if (msg.event.type === "chord") this.emitter.emit("chord", msg.event.chord);
        else if (msg.event.type === "detector_discontinuity") this.emitter.emit("detector_discontinuity", { timeMs: msg.event.timeMs, reason: msg.event.reason });
        else this.emitter.emit(msg.event.type, msg.event.note);
      }),
    );
    this.offs.push(this.client.on("frameSummary", (msg) => this.emitter.emit("frame", msg.summary)));
    this.offs.push(
      this.client.on("error", (msg) => {
        if (msg.stage === "config" && msg.message === "feature change requires rebuild" && this.revertFeature) {
          this.config = { ...this.config, feature: this.revertFeature };
        }
        this.emitter.emit("error", { stage: msg.stage, message: msg.message });
      }),
    );
    this.publish({ ...this.status, state: "idle", backend: this.backend });
  }

  async loadProfile(profileId: string, opts?: { sessionId?: string }): Promise<DetectorStatusInfo> {
    this.publish({ ...this.status, state: "loading", profileId });
    const profile = await this.repo.getProfile(profileId);
    const fingerprint = await featureFingerprint(this.config.feature);
    const dictionary = profile ? await this.repo.getDictionary(profileId, fingerprint) : undefined;
    if (!profile || !dictionary) {
      const error = new DetectorError("no-dictionary");
      this.emitter.emit("error", { stage: "loadProfile", message: error.message });
      this.publish({ ...this.status, state: "error", profileId, strict: false });
      throw error;
    }
    const session = await this.lookupSession(profileId, opts?.sessionId);
    this.inputGain = profile.inputGain > 0 ? profile.inputGain : 1;
    this.client.setInputGain(this.inputGain);
    await this.client.loadDictionary(dictionary);
    await this.client.loadProfileSession(
      { id: profile.id, strings: profile.strings, referenceA4Hz: profile.referenceA4Hz },
      toEngineSession(session),
    );
    const gate = strictStatus({
      profileStatus: profile.status,
      fingerprintMatches: profile.featureFingerprint === fingerprint,
      session,
    });
    return this.publish({
      state: this.running ? "running" : "ready",
      profileId,
      profileStatus: profile.status,
      strict: gate.strict,
      strictBlockers: gate.strictBlockers,
      backend: this.backend,
      unrefreshed: gate.unrefreshed,
    });
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const ports = new MessageChannel();
    this.client.attachCapture(ports.port2, this.ctx.sampleRate, this.inputGain);
    this.client.startLive();
    void this.capture.connect(this.stream, { channel: this.channel, workerPort: ports.port1 }).catch((err: unknown) => {
      this.emitter.emit("error", {
        stage: "start",
        message: err instanceof Error ? err.message : "capture failed",
      });
    });
    this.publish({ ...this.status, state: "running" });
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    try {
      this.client.stopLive();
    } catch {
      /* Worker init may still be in flight. */
    }
    this.capture.disconnect();
    if (this.status.state === "running") this.publish({ ...this.status, state: "ready" });
  }

  dispose(): void {
    this.stop();
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.emitter.clear();
    if (this.ownsClient) this.client.dispose();
  }

  setConfig(partial: Record<string, unknown>, revision?: number): void {
    let next: DetectorConfig;
    try {
      next = mergeDetectorConfig(this.config, partial as DeepPartial<DetectorConfig>);
    } catch (err) {
      this.emitter.emit("error", {
        stage: "config",
        message: err instanceof Error ? err.message : "invalid config",
      });
      return;
    }
    this.revertFeature = this.config.feature;
    this.config = next;
    this.client.setConfig(partial as DeepPartial<DetectorConfig>, revision);
  }

  setChannel(channel: ChannelSelect): void {
    this.channel = channel;
    this.capture.setChannel(channel);
  }

  subscribeFrames(opts: { summaries: boolean; positionActivations: boolean }): void {
    this.client.subscribeFrames(opts);
  }

  analyzeBuffer(
    pcm: Float32Array,
    sampleRate: number,
    opts?: { onProgress?: (done: number, total: number) => void },
  ): Promise<{ frames: number; events: DetectorEvent[]; summaries: FrameSummary[] }> {
    return this.client.analyzeOffline(pcm, sampleRate, opts).then((result: OfflineAnalysisResult) => ({
      frames: result.frames,
      events: result.events,
      summaries: result.summaries,
    }));
  }

  on<E extends DetectorEventName>(event: E, cb: (payload: DetectorEventMap[E]) => void): () => void {
    return this.emitter.on(event, cb);
  }

  private async lookupSession(profileId: string, sessionId: string | undefined): Promise<SessionRecord | null> {
    if (sessionId) {
      const row = await this.repo.getSession(sessionId);
      return row?.profileId === profileId ? row : null;
    }
    const pointer = readSessionPointer();
    if (!pointer || pointer.profileId !== profileId) return null;
    const row = await this.repo.getSession(pointer.sessionId);
    return row?.profileId === profileId ? row : null;
  }

  private publish(status: DetectorStatusInfo): DetectorStatusInfo {
    this.status = status;
    this.emitter.emit("status", status);
    return status;
  }
}

function toEngineSession(session: SessionRecord | null): {
  noiseFloor: Float32Array | null;
  noiseRms: number | null;
  severeWarnings: boolean;
} | null {
  if (!session) return null;
  if (session.skipped) return { noiseFloor: null, noiseRms: null, severeWarnings: false };
  return {
    noiseFloor: session.noiseFloor ? session.noiseFloor.slice() : null,
    noiseRms: session.noiseRms ?? null,
    severeWarnings: session.warnings.length > 0,
  };
}
