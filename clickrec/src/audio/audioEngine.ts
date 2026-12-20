import type { ChimeKind } from '../types/clickrec';

/**
 * Manages the Web Audio graph for ClickRec:
 * - The one selected microphone (captured with echoCancellation and
 *   noiseSuppression enabled) feeds micRecGain(1) -> recAnalyser ->
 *   recDest (MediaStreamAudioDestinationNode). It is the only audio
 *   source in the recording mix: phone and VDO.Ninja preview audio
 *   is never connected here, so it can neither be played through the
 *   speakers nor mixed into the recording.
 * - Optional chime synth (440–780 Hz sine) -> ctx.destination ONLY
 *   (never routed to recDest).
 */
export class AudioEngine {
  private ctx: AudioContext | null = null;
  private micRecGain: GainNode | null = null;
  private recDest: MediaStreamAudioDestinationNode | null = null;

  private recAnalyser: AnalyserNode | null = null;

  private micStream: MediaStream | null = null;
  private micSource: MediaStreamAudioSourceNode | null = null;
  private currentMicDeviceId: string | undefined = undefined;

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
      // Clean up any stale graph nodes (e.g. after external ctx.state === 'closed').
      if (this.ctx || this.micStream || this.recDest || this.micRecGain) {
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

        this.ctx = ctx;
        this.recDest = recDest;
        this.recAnalyser = recAnalyser;
        this.micRecGain = micRecGain;

        await this.acquireAndConnectMic(micDeviceId, false, epoch, null);

        if (this.disposedEpoch !== epoch) {
          if (this.ctx === ctx) {
            await this.teardownGraph();
          } else if (ctx.state !== 'closed') {
            await ctx.close().catch(() => {});
          }
          return;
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

  playChime(kind: ChimeKind): void {
    if (!this.ctx || this.ctx.state === 'closed') {
      return;
    }

    if (this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => {});
    }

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

  getRecordingAudioTrack(): MediaStreamTrack | null {
    return this.recDest?.stream.getAudioTracks()[0] ?? null;
  }

  /** The MediaStream that carries exactly the audio being recorded (the recDest mix). */
  getRecordingStream(): MediaStream | null {
    return this.recDest?.stream ?? null;
  }

  /**
   * The AnalyserNode sitting in series in the recording mix (the mic
   * gain feeds recDest through it). It only *observes* the mix.
   * Null until the engine is initialized.
   */
  getRecordingAnalyser(): AnalyserNode | null {
    return this.recAnalyser;
  }

  async dispose(): Promise<void> {
    this.disposedEpoch++;
    this.micSwitchSeq++;
    await this.teardownGraph();
  }

  private async teardownGraph(): Promise<void> {
    this.micSwitchSeq++;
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

    for (const node of [this.micRecGain, this.recDest, this.recAnalyser]) {
      if (node) {
        try {
          node.disconnect();
        } catch {
          // Ignore
        }
      }
    }

    this.recAnalyser = null;
    this.micRecGain = null;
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
    _isSwitch: boolean,
    expectedEpoch: number,
    targetSeq: number | null,
  ): Promise<void> {
    const isStale = (): boolean =>
      this.disposedEpoch !== expectedEpoch ||
      (targetSeq !== null && targetSeq !== this.micSwitchSeq) ||
      !this.getLiveContext() ||
      !this.micRecGain;

    if (!this.getLiveContext() || !this.micRecGain) {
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

      // Route the mic to the recording mix only (never directly to destination)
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
      echoCancellation: true,
      noiseSuppression: true,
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

}
