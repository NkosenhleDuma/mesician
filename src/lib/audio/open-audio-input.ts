export type AudioInputStage = "secure-context" | "create-context" | "get-user-media" | "resume";

export type AudioInputCode =
  | "insecure"
  | "unsupported"
  | "permission"
  | "not-found"
  | "overconstrained"
  | "timeout"
  | "unknown";

export class AudioInputError extends Error {
  readonly stage: AudioInputStage;
  readonly code: AudioInputCode;

  constructor(stage: AudioInputStage, code: AudioInputCode, message: string, cause?: unknown) {
    super(message);
    this.name = "AudioInputError";
    this.stage = stage;
    this.code = code;
    if (cause !== undefined) this.cause = cause;
  }
}

export type OpenAudioInputOptions = {
  /** Exact device id. If it is missing, this throws `not-found` and does not switch devices. */
  deviceId?: string;
  /** Requested as `{ ideal }`. Default 1. */
  channelCount?: number;
  /** Default `"interactive"`. */
  latencyHint?: AudioContextLatencyCategory;
  /** Permission prompts can sit for a while. Default 30s. */
  getUserMediaTimeoutMs?: number;
  /** Default 3s. A timeout here is a warning, not a thrown error. */
  resumeTimeoutMs?: number;
  /** Default true: a zero-gain node connected to the destination keeps the context alive. */
  keepAlive?: boolean;
};

export type OpenedAudioInput = {
  ctx: AudioContext;
  stream: MediaStream;
  track: MediaStreamTrack;
  settings: MediaTrackSettings;
  warnings: string[];
  /** Zero-gain node connected to `ctx.destination`, or null when `keepAlive` is false. */
  keepAlive: GainNode | null;
  /** Stops tracks, disconnects the keep-alive node, and closes the context. */
  close(): Promise<void>;
};

/**
 * Reject `p` with an `AudioInputError` of code `"timeout"` if it is still pending after `ms`.
 * The original rejection is passed through unchanged.
 */
export function withTimeout<T>(p: Promise<T>, ms: number, stage: AudioInputStage): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new AudioInputError(stage, "timeout", `Timed out at ${stage} after ${ms}ms`));
    }, ms);
    p.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function errorName(err: unknown): string | null {
  if (!err || typeof err !== "object" || !("name" in err)) return null;
  const name = (err as { name: unknown }).name;
  return typeof name === "string" ? name : null;
}

function mapMediaError(err: unknown): AudioInputError {
  const name = errorName(err);
  if (name === "NotAllowedError" || name === "SecurityError") {
    return new AudioInputError("get-user-media", "permission", "Mic permission denied.", err);
  }
  if (name === "NotFoundError") {
    return new AudioInputError("get-user-media", "not-found", "No microphone found.", err);
  }
  if (name === "OverconstrainedError") {
    return new AudioInputError("get-user-media", "overconstrained", "Microphone constraints not supported.", err);
  }
  const message = err instanceof Error ? err.message : "Mic unavailable.";
  return new AudioInputError("get-user-media", "unknown", message, err);
}

function asAudioInputError(err: unknown): AudioInputError {
  return err instanceof AudioInputError ? err : mapMediaError(err);
}

function createAudioContext(latencyHint: AudioContextLatencyCategory): AudioContext {
  const legacy = (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  const Ctor = window.AudioContext ?? legacy;
  if (!Ctor) {
    throw new AudioInputError(
      "create-context",
      "unsupported",
      "This browser cannot create an audio context.",
    );
  }
  try {
    return new Ctor({ latencyHint });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not create an audio context.";
    throw new AudioInputError("create-context", "unsupported", message, err);
  }
}

async function requestStream(constraints: MediaStreamConstraints, timeoutMs: number): Promise<MediaStream> {
  const pending = navigator.mediaDevices.getUserMedia(constraints);
  try {
    return await withTimeout(pending, timeoutMs, "get-user-media");
  } catch (err) {
    if (err instanceof AudioInputError && err.code === "timeout") {
      void pending.then((stream) => stream.getTracks().forEach((track) => track.stop())).catch(() => {});
    }
    throw err;
  }
}

async function abandon(
  ctx: AudioContext,
  stream: MediaStream | null,
  keepAlive: GainNode | null,
): Promise<void> {
  stream?.getTracks().forEach((track) => track.stop());
  try {
    keepAlive?.disconnect();
  } catch {
    /* already disconnected */
  }
  if (ctx.state !== "closed") await ctx.close().catch(() => {});
}

/**
 * Open the microphone and an AudioContext.
 *
 * MUST be called synchronously from a user-gesture handler (first statement, before any await).
 * The context is constructed and `resume()` is started before this function awaits, while the
 * gesture's transient activation is still current.
 */
export function openAudioInput(opts: OpenAudioInputOptions = {}): Promise<OpenedAudioInput> {
  if (typeof window === "undefined" || !window.isSecureContext) {
    return Promise.reject(
      new AudioInputError("secure-context", "insecure", "Mic blocked: open this page over HTTPS."),
    );
  }

  let ctx: AudioContext;
  try {
    ctx = createAudioContext(opts.latencyHint ?? "interactive");
  } catch (err) {
    return Promise.reject(err);
  }
  void ctx.resume();
  return finishOpen(ctx, opts);
}

async function finishOpen(ctx: AudioContext, opts: OpenAudioInputOptions): Promise<OpenedAudioInput> {
  const warnings: string[] = [];
  let stream: MediaStream | null = null;
  let keepAlive: GainNode | null = null;

  try {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new AudioInputError("get-user-media", "unsupported", "This browser cannot open a microphone.");
    }

    const channelCount = opts.channelCount ?? 1;
    const deviceId = opts.deviceId;
    const gumTimeout = opts.getUserMediaTimeoutMs ?? 30_000;
    const audio: MediaTrackConstraints = {
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
      channelCount: { ideal: channelCount },
    };
    if (deviceId) audio.deviceId = { exact: deviceId };

    try {
      stream = await requestStream({ audio }, gumTimeout);
    } catch (err) {
      const name = errorName(err);
      if (deviceId && (name === "OverconstrainedError" || name === "NotFoundError")) {
        throw new AudioInputError(
          "get-user-media",
          "not-found",
          "Saved input is unavailable. Pick a device again.",
          err,
        );
      }
      if (name !== "OverconstrainedError") throw asAudioInputError(err);
      warnings.push("Microphone opened with relaxed constraints after OverconstrainedError.");
      try {
        stream = await requestStream({ audio: true }, gumTimeout);
      } catch (retryErr) {
        throw asAudioInputError(retryErr);
      }
    }

    if (ctx.state !== "running") {
      try {
        await withTimeout(ctx.resume(), opts.resumeTimeoutMs ?? 3_000, "resume");
      } catch (err) {
        if (err instanceof AudioInputError && err.code === "timeout") {
          warnings.push(`AudioContext did not start (state=${ctx.state})`);
        } else {
          throw err;
        }
      }
      const stateNow = String(ctx.state);
      if (
        stateNow !== "running" &&
        !warnings.some((warning) => warning.startsWith("AudioContext did not start"))
      ) {
        warnings.push(`AudioContext did not start (state=${stateNow})`);
      }
    }

    const track = stream.getAudioTracks()[0];
    if (!track) {
      throw new AudioInputError("get-user-media", "not-found", "No microphone found.");
    }

    const settings = track.getSettings();
    if (settings.echoCancellation === true) warnings.push("echoCancellation still enabled");
    if (settings.noiseSuppression === true) warnings.push("noiseSuppression still enabled");
    if (settings.autoGainControl === true) warnings.push("autoGainControl still enabled");
    if (typeof settings.channelCount === "number" && settings.channelCount < channelCount) {
      warnings.push(`channelCount ${settings.channelCount} < requested ${channelCount}`);
    }

    if (opts.keepAlive !== false) {
      keepAlive = ctx.createGain();
      keepAlive.gain.value = 0;
      keepAlive.connect(ctx.destination);
    }

    const openedStream = stream;
    const openedKeepAlive = keepAlive;
    let closed = false;
    return {
      ctx,
      stream: openedStream,
      track,
      settings,
      warnings,
      keepAlive: openedKeepAlive,
      async close() {
        if (closed) return;
        closed = true;
        openedStream.getTracks().forEach((item) => item.stop());
        try {
          openedKeepAlive?.disconnect();
        } catch {
          /* already disconnected */
        }
        if (ctx.state !== "closed") await ctx.close();
      },
    };
  } catch (err) {
    await abandon(ctx, stream, keepAlive);
    throw err instanceof AudioInputError ? err : asAudioInputError(err);
  }
}

export function describeAudioInputError(err: unknown): string {
  if (typeof window !== "undefined" && !window.isSecureContext) {
    return "Mic blocked: open this page over HTTPS.";
  }
  if (err instanceof AudioInputError) {
    switch (err.code) {
      case "insecure":
        return "Mic blocked: open this page over HTTPS.";
      case "unsupported":
        return err.stage === "create-context"
          ? "Could not start audio in this browser."
          : "This browser cannot open a microphone.";
      case "permission":
        return "Mic permission denied.";
      case "not-found":
        return "No microphone found.";
      case "overconstrained":
        return "The microphone rejected the requested audio settings.";
      case "timeout":
        if (err.stage === "get-user-media") {
          return "Microphone permission prompt timed out — tap Retry and allow the mic.";
        }
        if (err.stage === "resume") return "Audio did not start in time. Tap Retry.";
        return "Audio startup timed out. Tap Retry.";
      default:
        return "Mic unavailable.";
    }
  }

  const name = errorName(err);
  if (name === "NotAllowedError" || name === "SecurityError") return "Mic permission denied.";
  if (name === "NotFoundError") return "No microphone found.";
  if (name === "OverconstrainedError") return "The microphone rejected the requested audio settings.";
  return "Mic unavailable.";
}
