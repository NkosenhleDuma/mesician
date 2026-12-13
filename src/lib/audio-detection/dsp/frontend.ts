import type { FeatureConfig } from "@/lib/audio-detection/shared/config";
import { Biquad } from "./highpass";
import { FeatureExtractor } from "./features";
import { OnsetDetector, type Onset } from "./onset";
import { StreamingResampler } from "./resampler";
import { StftFramer } from "./stft";

export type FeatureChunk = {
  data: Float32Array;
  startSample: number;
  ctxFrameAtStart: number;
  gap: boolean;
};

export type FeatureFrame = {
  frameIndex: number;
  startSample: number;
  endSample: number;
  sourceEndSample: number;
  timeMs: number;
  gapBefore: boolean;
  rms: number;
  peak: number;
  /** Reused buffer of length F. Copy if the values are retained. */
  features: Float32Array;
};

export type FrontendOptions = {
  feature: FeatureConfig;
  sourceRate: number;
  /** Default 4. `Infinity` computes every frame (offline and tests). */
  maxLagHops?: number;
  /** Default 1. Applied to source samples before resampling. */
  inputGain?: number;
  /**
   * When true, `pushChunk` resamples and reports onsets but does not emit frames.
   * Call `enforceLag` and then `flushFrames`. A gap still emits frames that were
   * already complete so their timestamps stay on the pre-gap clock.
   */
  deferFrames?: boolean;
  /** Called with the feature-extraction time of each emitted frame. */
  onFeatureMs?: (ms: number) => void;
};

type ClockMap = { startSample: number; ctxFrameAtStart: number };

/**
 * Resample → high-pass → STFT features and onsets.
 * One instance is the live or offline front-end. The analysis sample index stays
 * continuous across resampler resets; `analysisOrigin` is the global index of
 * local output 0.
 */
export class FeatureFrontend {
  readonly F: number;
  private readonly feature: FeatureConfig;
  private readonly sourceRate: number;
  private readonly maxLagHops: number;
  private readonly inputGain: number;
  private readonly deferFrames: boolean;
  private readonly onFeatureMs: ((ms: number) => void) | null;
  private readonly resampler: StreamingResampler;
  private readonly highpass: Biquad;
  private readonly framer: StftFramer;
  private readonly onset: OnsetDetector;
  private readonly extractor: FeatureExtractor;
  private featureOut: Float32Array;
  private scaled = new Float32Array(0);
  private analysis = new Float32Array(0);
  private analysisOrigin = 0;
  private sourceOrigin = 0;
  private map: ClockMap | null = null;
  private framesOut = 0;
  private framesDropped = 0;
  private gaps = 0;
  /** The view is valid only for the duration of the callback. */
  private sampleTap: ((samples: Float32Array, count: number, firstAnalysisSample: number) => void) | null = null;

  constructor(opts: FrontendOptions, featureOut?: Float32Array) {
    this.feature = opts.feature;
    this.sourceRate = opts.sourceRate;
    this.maxLagHops = opts.maxLagHops ?? 4;
    this.inputGain = opts.inputGain ?? 1;
    this.deferFrames = opts.deferFrames ?? false;
    this.onFeatureMs = opts.onFeatureMs ?? null;
    this.resampler = new StreamingResampler(opts.sourceRate, opts.feature.analysisRate);
    this.highpass = new Biquad(opts.feature.highpassHz, opts.feature.analysisRate);
    this.framer = new StftFramer({ fftSize: opts.feature.fftSize, hop: opts.feature.hop });
    this.onset = new OnsetDetector();
    this.extractor = new FeatureExtractor(opts.feature);
    this.F = this.extractor.F;
    this.featureOut = this.takeFeatureBuffer(featureOut);
  }

  pushChunk(
    chunk: FeatureChunk,
    onFrame: (frame: FeatureFrame) => void,
    onOnset?: (onset: Onset & { timeMs: number }) => void,
  ): void {
    if (chunk.gap) {
      this.enforceLag();
      this.emitReady(onFrame);
      this.openGap(chunk.startSample);
    } else if (this.map === null) {
      this.sourceOrigin = chunk.startSample;
    }

    this.map = { startSample: chunk.startSample, ctxFrameAtStart: chunk.ctxFrameAtStart };
    const input = this.applyGain(chunk.data);
    const produced = this.resample(input);
    this.highpass.process(this.analysis, 0, produced);
    if (this.sampleTap && produced > 0) this.sampleTap(this.analysis, produced, this.framer.newestSample);
    this.framer.write(this.analysis, produced);
    const onsets = this.onset.write(this.analysis, produced);
    if (onOnset) {
      for (const onset of onsets) {
        onOnset({ ...onset, timeMs: this.timeMs(this.sourceSampleForAnalysis(onset.sample)) });
      }
    }
    if (!this.deferFrames) this.emitReady(onFrame);
  }

  /** Drop frames older than `maxLagHops` behind the newest sample. Returns how many were dropped. */
  enforceLag(): number {
    if (!Number.isFinite(this.maxLagHops)) return 0;
    const hop = this.feature.hop;
    const newest = this.framer.newestSample;
    const next = this.framer.nextFrameEnd();
    if (newest - next <= this.maxLagHops * hop) return 0;
    const target = newest - (newest % hop);
    this.framer.skipTo(target);
    const dropped = Math.max(0, Math.round((this.framer.nextFrameEnd() - next) / hop));
    this.framesDropped += dropped;
    return dropped;
  }

  /** Emit frames that are currently computable. Used by the live worker after `enforceLag`. */
  flushFrames(onFrame: (frame: FeatureFrame) => void): void {
    this.emitReady(onFrame);
  }

  setNoiseFloor(spectrum: Float32Array | null, rms: number | null): void {
    this.extractor.setNoiseFloor(spectrum);
    this.onset.setNoiseRms(rms);
  }

  setWeights(weights: Float32Array | null): void {
    this.extractor.setWeights(weights);
  }

  /**
   * Called after resampling and the high-pass, before framing.
   * `samples` is valid only during the callback; `count` is the number of new analysis samples.
   * `firstAnalysisSample` is the same index space as onset `sample`.
   */
  setSampleTap(cb: ((samples: Float32Array, count: number, firstAnalysisSample: number) => void) | null): void {
    this.sampleTap = cb;
  }

  setFeatureOutput(buf: Float32Array): void {
    this.featureOut = this.takeFeatureBuffer(buf);
  }

  reset(): void {
    this.resampler.reset();
    this.highpass.reset();
    this.framer.reset();
    this.onset.reset();
    this.analysisOrigin = 0;
    this.sourceOrigin = 0;
    this.map = null;
    this.framesOut = 0;
    this.framesDropped = 0;
    this.gaps = 0;
  }

  stats(): { framesOut: number; framesDropped: number; gaps: number } {
    return { framesOut: this.framesOut, framesDropped: this.framesDropped, gaps: this.gaps };
  }

  private openGap(startSample: number): void {
    this.analysisOrigin = this.framer.newestSample;
    this.sourceOrigin = startSample;
    this.resampler.reset();
    this.highpass.reset();
    this.framer.markGap();
    this.onset.markGap();
    this.gaps += 1;
  }

  private emitReady(onFrame: (frame: FeatureFrame) => void): void {
    this.enforceLag();
    const framer = this.framer;
    while (framer.nextFrameEnd() <= framer.newestSample) {
      const frame = framer.computeNext();
      if (!frame) break;
      const started = this.onFeatureMs ? performance.now() : 0;
      this.extractor.extract(frame, this.featureOut, 0);
      if (this.onFeatureMs) this.onFeatureMs(performance.now() - started);
      this.framesOut += 1;
      onFrame({
        frameIndex: frame.frameIndex,
        startSample: frame.startSample,
        endSample: frame.endSample,
        sourceEndSample: this.sourceSampleForAnalysis(frame.endSample),
        timeMs: this.timeMs(this.sourceSampleForAnalysis(frame.endSample)),
        gapBefore: frame.gapBefore,
        rms: frame.rms,
        peak: frame.peak,
        features: this.featureOut,
      });
    }
  }

  private sourceSampleForAnalysis(analysisSample: number): number {
    return this.sourceOrigin + this.resampler.analysisToSourceSample(analysisSample - this.analysisOrigin);
  }

  private timeMs(sourceSample: number): number {
    if (!this.map) return (sourceSample / this.sourceRate) * 1000;
    return ((this.map.ctxFrameAtStart + (sourceSample - this.map.startSample)) / this.sourceRate) * 1000;
  }

  private applyGain(data: Float32Array): Float32Array {
    if (this.inputGain === 1) return data;
    if (this.scaled.length < data.length) this.scaled = new Float32Array(data.length);
    const gain = this.inputGain;
    for (let i = 0; i < data.length; i++) this.scaled[i] = data[i] * gain;
    return this.scaled.subarray(0, data.length);
  }

  private resample(input: Float32Array): number {
    const need = this.resampler.maxOutputFor(input.length);
    if (this.analysis.length < need) this.analysis = new Float32Array(need);
    return this.resampler.process(input, this.analysis);
  }

  private takeFeatureBuffer(buf: Float32Array | undefined): Float32Array {
    if (!buf) return new Float32Array(this.F);
    if (buf.length < this.F) throw new Error("feature output must have length >= F");
    return buf;
  }
}
