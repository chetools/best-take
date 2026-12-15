import type {
  CalibrationPcmCapture,
  ChimeKind,
  ClickerDetection,
  ClickerTelemetry,
  RealtimeClickerConfig,
} from '../types/clickrec';
import type {
  WorkletInboundMessage,
  WorkletOutboundMessage,
} from '../dsp/clickerWorklet';
import clickerWorkletUrl from '../dsp/clickerWorklet.ts?worker&url';

const CHIME_MUTE_DURATION_SEC = 0.35;
const MIC_SWITCH_MUTE_DURATION_SEC = 0.15;

interface PendingCalibration {
  requestId: number;
  resolve: (capture: CalibrationPcmCapture) => void;
  reject: (err: Error) => void;
  timeoutId: ReturnType<typeof setTimeout>;
}

/**
 * Manages the Web Audio graph for ClickRec:
 * - Selectable mic (with AEC/NS/AGC disabled) split to:
 *   1) AudioWorkletNode('clicker-processor') -> silent GainNode(0) -> destination
 *   2) micRecGain(1) -> recAnalyser -> recDest (MediaStreamAudioDestinationNode)
 * - Optional phone WebRTC audio -> phoneRecGain(0|1) -> recAnalyser -> recDest ONLY
 *   (never routed to speakers or the clicker detector)
 * - Optional chime synth (440–780 Hz sine) -> ctx.destination ONLY
 *   (never routed to recDest) with an immediate 350 ms worklet mute gate
 */
export class AudioEngine {
  private ctx: AudioContext | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private silentGain: GainNode | null = null;
  private micRecGain: GainNode | null = null;
  private phoneRecGain: GainNode | null = null;
  private recDest: MediaStreamAudioDestinationNode | null = null;

  private recAnalyser: AnalyserNode | null = null;

  private micStream: MediaStream | null = null;
  private micSource: MediaStreamAudioSourceNode | null = null;
  private currentMicDeviceId: string | undefined = undefined;

  private phoneStream: MediaStream | null = null;
  private phoneSource: MediaStreamAudioSourceNode | null = null;
  private phoneMixEnabled = false;

  private detectorConfig: Partial<Omit<RealtimeClickerConfig, 'sampleRate'>> = {};

  private readonly clickListeners = new Set<(detection: ClickerDetection) => void>();
  private readonly telemetryListeners = new Set<
    (telemetry: ClickerTelemetry) => void
  >();

  private pendingCalibration: PendingCalibration | null = null;
  private calibrationRequestSeq = 0;
  private initPromise: Promise<void> | null = null;
  private initPromiseEpoch = -1;
  private disposedEpoch = 0;
  private micSwitchSeq = 0;

  async init(micDeviceId?: string): Promise<void> {
    const callEpoch = this.disposedEpoch;
    const entryMicSeq = micDeviceId !== undefined ? ++this.micSwitchSeq : null;

    while (this.initPromise) {
      const pending = this.initPromise;
      const pendingEpoch = this.initPromiseEpoch;
      try {
        await pending;
      } catch (err) {
        if (pendingEpoch === callEpoch && this.disposedEpoch === callEpoch) {
          throw err;
        }
      }
    }

    if (this.disposedEpoch !== callEpoch) {
      return;
    }

    const existingCtx = this.getLiveContext();
    if (existingCtx) {
      const targetSeq =
        entryMicSeq ?? (!this.micStream ? ++this.micSwitchSeq : null);

      if (existingCtx.state === 'suspended') {
        await existingCtx.resume().catch(() => {});
      }
      if (
        this.disposedEpoch !== callEpoch ||
        !this.getLiveContext() ||
        (targetSeq !== null && targetSeq !== this.micSwitchSeq)
      ) {
        return;
      }
      if (micDeviceId !== undefined && micDeviceId !== this.currentMicDeviceId) {
        await this.acquireAndConnectMic(micDeviceId, true, callEpoch, targetSeq);
      } else if (!this.micStream) {
        await this.acquireAndConnectMic(micDeviceId, false, callEpoch, targetSeq);
      }
      return;
    }

    const epoch = callEpoch;
    const runInit = async (): Promise<void> => {
      // Clean up any stale graph nodes (e.g. after external ctx.state === 'closed')
      // while preserving this.phoneStream so the fresh context reconnects it cleanly.
      if (
        this.ctx ||
        this.workletNode ||
        this.micStream ||
        this.phoneSource ||
        this.recDest ||
        this.micRecGain ||
        this.phoneRecGain ||
        this.silentGain
      ) {
        await this.teardownGraph();
        if (this.disposedEpoch !== epoch) {
          return;
        }
      }

      const ctx = new AudioContext();
      try {
        if (ctx.state === 'suspended') {
          await ctx.resume().catch(() => {
            // Autoplay policy may keep AudioContext suspended until a user gesture
          });
        }

        if (this.disposedEpoch !== epoch) {
          if (ctx.state !== 'closed') {
            await ctx.close().catch(() => {});
          }
          return;
        }

        await ctx.audioWorklet.addModule(clickerWorkletUrl);

        if (this.disposedEpoch !== epoch) {
          if (ctx.state !== 'closed') {
            await ctx.close().catch(() => {});
          }
          return;
        }

        const workletNode = new AudioWorkletNode(ctx, 'clicker-processor', {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          channelCount: 1,
          channelCountMode: 'explicit',
          outputChannelCount: [1],
          processorOptions: { ...this.detectorConfig },
        });

        // Pull the worklet through a 0-gain node so browsers keep calling process()
        // without leaking any mic audio to speakers.
        const silentGain = ctx.createGain();
        silentGain.gain.value = 0;
        workletNode.connect(silentGain);
        silentGain.connect(ctx.destination);

        // Recording mix destination. The mix gains feed recDest through an
        // AnalyserNode (in series, audio passes through unchanged) so the UI
        // can draw a live waveform of exactly what is being recorded.
        // Note: a MediaStreamAudioDestinationNode has no outputs, so the
        // analyser cannot be tapped off recDest itself.
        const recDest = ctx.createMediaStreamDestination();

        const recAnalyser = ctx.createAnalyser();
        recAnalyser.fftSize = 2048;
        recAnalyser.connect(recDest);

        const micRecGain = ctx.createGain();
        micRecGain.gain.value = 1;
        micRecGain.connect(recAnalyser);

        const phoneRecGain = ctx.createGain();
        phoneRecGain.gain.value = this.phoneMixEnabled ? 1 : 0;
        phoneRecGain.connect(recAnalyser);

        workletNode.port.onmessage = (
          event: MessageEvent<WorkletOutboundMessage>,
        ) => {
          this.handleWorkletMessage(event.data);
        };

        this.ctx = ctx;
        this.workletNode = workletNode;
        this.silentGain = silentGain;
        this.recDest = recDest;
        this.recAnalyser = recAnalyser;
        this.micRecGain = micRecGain;
        this.phoneRecGain = phoneRecGain;

        await this.acquireAndConnectMic(micDeviceId, false, epoch, null);

        if (this.disposedEpoch !== epoch) {
          if (this.ctx === ctx) {
            await this.teardownGraph();
          } else if (ctx.state !== 'closed') {
            await ctx.close().catch(() => {});
          }
          return;
        }

        // Apply any phone stream configured before init() (if not already connected during mic prompt)
        if (this.phoneStream && !this.phoneSource) {
          this.connectPhoneStream(this.phoneStream);
        }
      } catch (err) {
        if (this.ctx === ctx) {
          await this.teardownGraph();
        } else if (ctx.state !== 'closed') {
          await ctx.close().catch(() => {});
        }
        throw err;
      }
    };

    const promise = runInit().finally(() => {
      if (this.initPromise === promise) {
        this.initPromise = null;
        this.initPromiseEpoch = -1;
      }
    });
    this.initPromise = promise;
    this.initPromiseEpoch = epoch;
    await promise;
  }

  async setMicDevice(deviceId: string): Promise<void> {
    const callEpoch = this.disposedEpoch;
    const targetSeq = ++this.micSwitchSeq;

    while (this.initPromise) {
      try {
        await this.initPromise;
      } catch {
        // Settled state below determines whether AudioEngine is initialized
      }
    }

    if (this.disposedEpoch !== callEpoch) {
      return;
    }

    const liveCtx = this.getLiveContext();
    if (!liveCtx) {
      throw new Error(
        'AudioEngine must be initialized before setting microphone device',
      );
    }

    if (targetSeq !== this.micSwitchSeq) {
      return;
    }

    if (liveCtx.state === 'suspended') {
      await liveCtx.resume().catch(() => {});
    }

    if (
      this.disposedEpoch !== callEpoch ||
      targetSeq !== this.micSwitchSeq ||
      !this.getLiveContext()
    ) {
      return;
    }

    await this.acquireAndConnectMic(deviceId, true, callEpoch, targetSeq);
  }

  setPhoneAudioStream(stream: MediaStream | null): void {
    this.phoneStream = stream;
    this.disconnectPhoneSource();

    if (stream && this.ctx && this.ctx.state !== 'closed' && this.phoneRecGain) {
      this.connectPhoneStream(stream);
    }
  }

  setPhoneAudioMixEnabled(enabled: boolean): void {
    this.phoneMixEnabled = enabled;
    if (this.phoneRecGain && this.ctx && this.ctx.state !== 'closed') {
      this.phoneRecGain.gain.setValueAtTime(
        enabled ? 1 : 0,
        this.ctx.currentTime,
      );
    }
  }

  updateDetectorConfig(
    partial: Partial<Omit<RealtimeClickerConfig, 'sampleRate'>>,
  ): void {
    this.detectorConfig = { ...this.detectorConfig, ...partial };
    this.postWorkletMessage({
      type: 'config',
      config: partial,
    });
  }

  playChime(kind: ChimeKind): void {
    if (!this.ctx || this.ctx.state === 'closed') {
      return;
    }

    if (this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => {});
    }

    // Mute the clicker detector immediately so speaker-to-mic bleed cannot trigger
    this.postWorkletMessage({
      type: 'mute',
      durationSec: CHIME_MUTE_DURATION_SEC,
    });

    const ctx = this.ctx;
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';

    let durationSec: number;
    if (kind === 'start') {
      // Rising classroom start cue (520 Hz -> 780 Hz)
      osc.frequency.setValueAtTime(520, now);
      osc.frequency.setValueAtTime(780, now + 0.065);
      durationSec = 0.14;
    } else if (kind === 'stop') {
      // Falling classroom stop cue (660 Hz -> 440 Hz)
      osc.frequency.setValueAtTime(660, now);
      osc.frequency.setValueAtTime(440, now + 0.065);
      durationSec = 0.14;
    } else {
      // Crisp single marker cue (620 Hz)
      osc.frequency.setValueAtTime(620, now);
      durationSec = 0.095;
    }

    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(0.18, now + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + durationSec);

    // STRICTLY routed to ctx.destination ONLY (never to recDest)
    osc.connect(gain);
    gain.connect(ctx.destination);

    osc.onended = () => {
      try {
        osc.disconnect();
      } catch {
        // Ignore already disconnected
      }
      try {
        gain.disconnect();
      } catch {
        // Ignore already disconnected
      }
    };

    osc.start(now);
    osc.stop(now + durationSec + 0.01);
  }

  captureCalibrationPcm(durationMs = 3000): Promise<CalibrationPcmCapture> {
    if (
      !this.ctx ||
      !this.workletNode ||
      this.ctx.state === 'closed' ||
      this.initPromise !== null ||
      !this.micStream
    ) {
      return Promise.reject(
        new Error('AudioEngine must be initialized before calibration'),
      );
    }

    if (this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => {});
    }

    this.cancelPendingCalibration('Calibration superseded by a new request');

    const safeDurationMs = Number.isFinite(durationMs)
      ? Math.max(250, Math.min(20000, Math.round(durationMs)))
      : 3000;
    const requestId = ++this.calibrationRequestSeq;

    return new Promise<CalibrationPcmCapture>((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        if (this.pendingCalibration?.requestId === requestId) {
          this.pendingCalibration = null;
          this.postWorkletMessage({ type: 'cancel-calibration' });
          reject(
            new Error(
              `Calibration capture timed out after ${safeDurationMs} ms`,
            ),
          );
        }
      }, safeDurationMs + 2500);

      this.pendingCalibration = { requestId, resolve, reject, timeoutId };
      this.postWorkletMessage({
        type: 'start-calibration',
        durationMs: safeDurationMs,
        requestId,
      });
    });
  }

  getRecordingAudioTrack(): MediaStreamTrack | null {
    return this.recDest?.stream.getAudioTracks()[0] ?? null;
  }

  /** The MediaStream that carries exactly the audio being recorded (the recDest mix). */
  getRecordingStream(): MediaStream | null {
    return this.recDest?.stream ?? null;
  }

  /**
   * The AnalyserNode sitting in series in the recording mix (both rec gains
   * feed recDest through it). It only *observes* the mix — the mic/phone
   * routing into recDest and the chime's exclusion from recDest are
   * unchanged. Null until the engine is initialized.
   */
  /**
   * The audio context's current time (seconds) — the same clock the
   * detector's detection times are expressed in, used to age a
   * delivered detection back to its click's onset. Null when the
   * engine is not running.
   */
  getContextTimeSec(): number | null {
    if (!this.ctx || this.ctx.state === 'closed') return null;
    return this.ctx.currentTime;
  }

  getRecordingAnalyser(): AnalyserNode | null {
    return this.recAnalyser;
  }

  onClick(cb: (detection: ClickerDetection) => void): () => void {
    this.clickListeners.add(cb);
    return () => {
      this.clickListeners.delete(cb);
    };
  }

  onTelemetry(cb: (telemetry: ClickerTelemetry) => void): () => void {
    this.telemetryListeners.add(cb);
    return () => {
      this.telemetryListeners.delete(cb);
    };
  }

  async dispose(): Promise<void> {
    this.disposedEpoch++;
    this.micSwitchSeq++;
    this.cancelPendingCalibration('AudioEngine disposed');
    this.clickListeners.clear();
    this.telemetryListeners.clear();

    // Disconnect phone audio node only; do NOT stop external WebRTC tracks
    this.disconnectPhoneSource();
    this.phoneStream = null;

    await this.teardownGraph();
  }

  private async teardownGraph(): Promise<void> {
    this.micSwitchSeq++;
    this.cancelPendingCalibration('AudioEngine graph torn down');
    if (this.micSource) {
      try {
        this.micSource.disconnect();
      } catch {
        // Ignore
      }
      this.micSource = null;
    }

    if (this.micStream) {
      for (const track of this.micStream.getTracks()) {
        track.stop();
      }
      this.micStream = null;
    }

    // Disconnect phone audio node only; do NOT stop external WebRTC tracks
    this.disconnectPhoneSource();

    if (this.workletNode) {
      this.workletNode.port.onmessage = null;
      try {
        this.workletNode.disconnect();
      } catch {
        // Ignore
      }
      this.workletNode = null;
    }

    for (const node of [
      this.silentGain,
      this.micRecGain,
      this.phoneRecGain,
      this.recDest,
      this.recAnalyser,
    ]) {
      if (node) {
        try {
          node.disconnect();
        } catch {
          // Ignore
        }
      }
    }

    this.recAnalyser = null;
    this.silentGain = null;
    this.micRecGain = null;
    this.phoneRecGain = null;
    this.recDest = null;
    this.currentMicDeviceId = undefined;

    const ctx = this.ctx;
    this.ctx = null;
    if (ctx && ctx.state !== 'closed') {
      await ctx.close().catch(() => {});
    }
  }

  private getLiveContext(): AudioContext | null {
    return this.ctx && this.ctx.state !== 'closed' ? this.ctx : null;
  }

  private async acquireAndConnectMic(
    deviceId: string | undefined,
    isSwitch: boolean,
    expectedEpoch: number,
    targetSeq: number | null,
  ): Promise<void> {
    const isStale = (): boolean =>
      this.disposedEpoch !== expectedEpoch ||
      (targetSeq !== null && targetSeq !== this.micSwitchSeq) ||
      !this.getLiveContext() ||
      !this.workletNode ||
      !this.micRecGain;

    if (!this.getLiveContext() || !this.workletNode || !this.micRecGain) {
      throw new Error('AudioEngine graph is not initialized');
    }

    const newStream = await this.openMicStream(deviceId, isStale);
    if (!newStream) {
      return;
    }

    const liveCtx = this.getLiveContext();
    if (
      this.disposedEpoch !== expectedEpoch ||
      (targetSeq !== null && targetSeq !== this.micSwitchSeq) ||
      !liveCtx ||
      !this.workletNode ||
      !this.micRecGain
    ) {
      for (const track of newStream.getTracks()) {
        track.stop();
      }
      return;
    }

    let newSource: MediaStreamAudioSourceNode | null = null;
    try {
      newSource = liveCtx.createMediaStreamSource(newStream);

      // Route mic to detection worklet AND recording mix (never directly to destination)
      newSource.connect(this.workletNode);
      newSource.connect(this.micRecGain);
    } catch (err) {
      if (newSource) {
        try {
          newSource.disconnect();
        } catch {
          // Ignore
        }
      }
      for (const track of newStream.getTracks()) {
        track.stop();
      }
      throw err;
    }

    if (isSwitch) {
      this.postWorkletMessage({
        type: 'mute',
        durationSec: MIC_SWITCH_MUTE_DURATION_SEC,
      });
    }

    // Swap mic source only AFTER newSource succeeds, keeping recDest alive
    if (this.micSource) {
      try {
        this.micSource.disconnect();
      } catch {
        // Ignore
      }
    }
    if (this.micStream && this.micStream !== newStream) {
      for (const track of this.micStream.getTracks()) {
        track.stop();
      }
    }

    this.micStream = newStream;
    this.micSource = newSource;
    this.currentMicDeviceId =
      newStream.getAudioTracks()[0]?.getSettings().deviceId || deviceId;
  }

  private async openMicStream(
    deviceId: string | undefined,
    isStale: () => boolean,
  ): Promise<MediaStream | null> {
    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== 'function'
    ) {
      throw new Error(
        'Microphone access requires a secure context (HTTPS or localhost) with navigator.mediaDevices.getUserMedia',
      );
    }

    const baseAudioConstraints: MediaTrackConstraints = {
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
    };

    if (!deviceId) {
      return navigator.mediaDevices.getUserMedia({
        audio: baseAudioConstraints,
        video: false,
      });
    }

    try {
      return await navigator.mediaDevices.getUserMedia({
        audio: {
          ...baseAudioConstraints,
          deviceId: { exact: deviceId },
        },
        video: false,
      });
    } catch (err) {
      const errorName = err instanceof Error ? err.name : '';
      if (errorName === 'OverconstrainedError' || errorName === 'NotFoundError') {
        if (isStale()) {
          return null;
        }
        return navigator.mediaDevices.getUserMedia({
          audio: {
            ...baseAudioConstraints,
            deviceId: { ideal: deviceId },
          },
          video: false,
        });
      }
      throw err;
    }
  }

  private connectPhoneStream(stream: MediaStream): void {
    this.disconnectPhoneSource();

    if (!this.ctx || this.ctx.state === 'closed' || !this.phoneRecGain) {
      return;
    }
    if (stream.getAudioTracks().length === 0) {
      return;
    }

    // STRICTLY routed to phoneRecGain -> recDest ONLY (never workletNode or destination)
    const source = this.ctx.createMediaStreamSource(stream);
    source.connect(this.phoneRecGain);
    this.phoneSource = source;
  }

  private disconnectPhoneSource(): void {
    if (this.phoneSource) {
      try {
        this.phoneSource.disconnect();
      } catch {
        // Ignore
      }
      this.phoneSource = null;
    }
  }

  private postWorkletMessage(msg: WorkletInboundMessage): void {
    this.workletNode?.port.postMessage(msg);
  }

  private handleWorkletMessage(msg: WorkletOutboundMessage): void {
    switch (msg.type) {
      case 'click':
        for (const listener of this.clickListeners) {
          listener(msg.detection);
        }
        break;
      case 'telemetry':
        for (const listener of this.telemetryListeners) {
          listener(msg.telemetry);
        }
        break;
      case 'calibration-data':
        if (
          this.pendingCalibration &&
          this.pendingCalibration.requestId === msg.requestId
        ) {
          const pending = this.pendingCalibration;
          this.pendingCalibration = null;
          clearTimeout(pending.timeoutId);
          pending.resolve({
            pcm: msg.pcm,
            sampleRate: msg.sampleRate,
          });
        }
        break;
    }
  }

  private cancelPendingCalibration(reason: string): void {
    if (this.pendingCalibration) {
      const pending = this.pendingCalibration;
      this.pendingCalibration = null;
      clearTimeout(pending.timeoutId);
      this.postWorkletMessage({ type: 'cancel-calibration' });
      pending.reject(new Error(reason));
    }
  }
}
