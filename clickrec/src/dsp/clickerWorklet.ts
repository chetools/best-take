import type {
  ClickerDetection,
  ClickerTelemetry,
  RealtimeClickerConfig,
} from '../types/clickrec';
import { RealtimeClickerDetector } from './realtimeClicker';

// File-scoped ambient AudioWorkletGlobalScope declarations (not included in TS 5.8 lib.dom/webworker)
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  constructor(options?: AudioWorkletNodeOptions);
  process(
    inputs: Float32Array[][],
    outputs: Float32Array[][],
    parameters: Record<string, Float32Array>,
  ): boolean;
}

declare function registerProcessor(
  name: string,
  processorCtor: new (options?: AudioWorkletNodeOptions) => AudioWorkletProcessor,
): void;

declare const sampleRate: number;
declare const currentTime: number;

export type WorkletInboundMessage =
  | {
      type: 'config';
      config: Partial<Omit<RealtimeClickerConfig, 'sampleRate'>>;
    }
  | {
      type: 'mute';
      durationSec: number;
    }
  | {
      type: 'reset';
    }
  | {
      type: 'start-calibration';
      durationMs: number;
      requestId: number;
    }
  | {
      type: 'cancel-calibration';
    };

export type WorkletOutboundMessage =
  | {
      type: 'click';
      detection: ClickerDetection;
    }
  | {
      type: 'telemetry';
      telemetry: ClickerTelemetry;
    }
  | {
      type: 'calibration-data';
      requestId: number;
      pcm: Float32Array;
      sampleRate: number;
    };

class ClickerProcessor extends AudioWorkletProcessor {
  private readonly detector: RealtimeClickerDetector;
  private readonly telemetryIntervalQuanta: number;
  private quantaSinceTelemetry = 0;
  private windowMaxPeak = 0;
  private windowMaxCrest = 0;

  // Raw unfiltered mono PCM capture buffer for 3-second calibration
  private calBuffer: Float32Array | null = null;
  private calOffset = 0;
  private calibrationRequestId: number | null = null;

  constructor(options?: AudioWorkletNodeOptions) {
    super(options);

    const procOpts = (options?.processorOptions ?? {}) as Partial<
      Omit<RealtimeClickerConfig, 'sampleRate'>
    >;

    this.detector = new RealtimeClickerDetector({
      sampleRate,
      cutoffHz: procOpts.cutoffHz,
      sensitivity: procOpts.sensitivity,
      baselineRms: procOpts.baselineRms,
    });

    // ~25 Hz telemetry cadence (128 samples per Web Audio render quantum)
    this.telemetryIntervalQuanta = Math.max(
      1,
      Math.round(sampleRate / (128 * 25)),
    );

    this.port.onmessage = (event: MessageEvent<WorkletInboundMessage>) => {
      this.handleMessage(event.data);
    };
  }

  private postTelemetryNow(useWindowPeaks: boolean): void {
    const latest = this.detector.getTelemetry();
    const telemetry: ClickerTelemetry = useWindowPeaks
      ? {
          peak: Math.max(this.windowMaxPeak, latest.peak),
          crestFactor: Math.max(this.windowMaxCrest, latest.crestFactor),
          threshold: latest.threshold,
          noiseFloor: latest.noiseFloor,
          muted: latest.muted,
        }
      : latest;

    if (useWindowPeaks) {
      this.windowMaxPeak = 0;
      this.windowMaxCrest = 0;
    }

    const message: WorkletOutboundMessage = {
      type: 'telemetry',
      telemetry,
    };
    this.port.postMessage(message);
  }

  private handleMessage(msg: WorkletInboundMessage): void {
    switch (msg.type) {
      case 'config':
        this.detector.updateConfig(msg.config);
        this.postTelemetryNow(false);
        break;
      case 'mute':
        this.detector.muteForSec(msg.durationSec);
        this.postTelemetryNow(false);
        break;
      case 'reset':
        this.detector.reset();
        this.windowMaxPeak = 0;
        this.windowMaxCrest = 0;
        this.quantaSinceTelemetry = 0;
        this.postTelemetryNow(false);
        break;
      case 'start-calibration': {
        const rawMs = Number.isFinite(msg.durationMs) ? msg.durationMs : 3000;
        const clampedMs = Math.max(250, Math.min(20000, rawMs));
        const totalSamples = Math.max(
          128,
          Math.round((clampedMs / 1000) * sampleRate),
        );
        this.calBuffer = new Float32Array(totalSamples);
        this.calOffset = 0;
        this.calibrationRequestId = msg.requestId;
        break;
      }
      case 'cancel-calibration':
        this.calBuffer = null;
        this.calOffset = 0;
        this.calibrationRequestId = null;
        break;
    }
  }

  process(
    inputs: Float32Array[][],
    _outputs: Float32Array[][],
    _parameters: Record<string, Float32Array>,
  ): boolean {
    const mono = inputs[0]?.[0];
    if (!mono || mono.length === 0) {
      return true;
    }

    // Capture raw unfiltered mono PCM when calibration is active
    if (this.calBuffer !== null) {
      const remaining = this.calBuffer.length - this.calOffset;
      const toCopy = mono.length < remaining ? mono.length : remaining;
      if (toCopy > 0) {
        this.calBuffer.set(
          toCopy === mono.length ? mono : mono.subarray(0, toCopy),
          this.calOffset,
        );
        this.calOffset += toCopy;
      }

      if (this.calOffset >= this.calBuffer.length) {
        const completed = this.calBuffer;
        const requestId = this.calibrationRequestId ?? 0;
        this.calBuffer = null;
        this.calOffset = 0;
        this.calibrationRequestId = null;
        const message: WorkletOutboundMessage = {
          type: 'calibration-data',
          requestId,
          pcm: completed,
          sampleRate,
        };
        this.port.postMessage(message, [completed.buffer]);
      }
    }

    const detections = this.detector.processSamples(mono, currentTime);
    for (let i = 0; i < detections.length; i++) {
      const message: WorkletOutboundMessage = {
        type: 'click',
        detection: detections[i],
      };
      this.port.postMessage(message);
    }

    const latest = this.detector.getTelemetry();
    if (latest.peak > this.windowMaxPeak) {
      this.windowMaxPeak = latest.peak;
    }
    if (latest.crestFactor > this.windowMaxCrest) {
      this.windowMaxCrest = latest.crestFactor;
    }

    this.quantaSinceTelemetry++;
    if (this.quantaSinceTelemetry >= this.telemetryIntervalQuanta) {
      this.quantaSinceTelemetry = 0;
      this.postTelemetryNow(true);
    }

    return true;
  }
}

registerProcessor('clicker-processor', ClickerProcessor);
