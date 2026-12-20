import {
  ALL_FORMATS,
  AudioBufferSink,
  BlobSource,
  Input,
  VideoSampleSink,
} from 'mediabunny';

export interface PreviewBackendCallbacks {
  onTimeUpdate: (timeSec: number) => void;
  onEnded: () => void;
  onError: (message: string) => void;
}

/**
 * WebCodecs + Web Audio preview player fallback used automatically when the browser
 * cannot play an .mkv (Matroska) or codec natively inside <video> (e.g., Safari / Firefox).
 */
export class WebCodecsPreviewBackend {
  private input: Input | null = null;
  private videoSink: VideoSampleSink | null = null;
  private audioSink: AudioBufferSink | null = null;

  private canvas: HTMLCanvasElement | null = null;
  private audioCtx: AudioContext | null = null;
  private gainNode: GainNode | null = null;
  private activeSources = new Set<AudioBufferSourceNode>();

  private playing = false;
  private currentTime = 0;
  private duration = 0;
  private playbackRate = 1;
  private volume = 1;
  private muted = false;

  private playStartWallMs = 0;
  private playStartMediaSec = 0;
  private rafId: number | null = null;
  private audioPumpToken = 0;
  private videoPumpToken = 0;
  private loadToken = 0;
  private seekToken = 0;
  private disposed = false;

  private readonly callbacks: PreviewBackendCallbacks;

  constructor(callbacks: PreviewBackendCallbacks) {
    this.callbacks = callbacks;
  }

  attachCanvas(canvas: HTMLCanvasElement | null): void {
    this.canvas = canvas;
    if (canvas && !this.playing && this.videoSink) {
      void this.renderFrameAt(this.currentTime, ++this.seekToken);
    }
  }

  get isPlaying(): boolean {
    return this.playing;
  }

  get time(): number {
    if (this.playing) {
      const elapsedSec = ((performance.now() - this.playStartWallMs) / 1000) * this.playbackRate;
      return Math.min(this.duration, this.playStartMediaSec + elapsedSec);
    }
    return this.currentTime;
  }

  async load(file: File, audioTrackIndex = 0): Promise<{ width: number; height: number; duration: number }> {
    const token = ++this.loadToken;
    this.seekToken++;
    this.pause();
    this.disposeInputOnly();
    if (this.disposed) {
      return { width: 1280, height: 720, duration: 0 };
    }

    const input = new Input({
      formats: ALL_FORMATS,
      source: new BlobSource(file),
    });
    this.input = input;

    const duration = await input.computeDuration();
    if (token !== this.loadToken || this.disposed) {
      input.dispose();
      return { width: 1280, height: 720, duration: 0 };
    }

    const videoTrack = await input.getPrimaryVideoTrack();
    const audioTracks = await input.getAudioTracks();
    if (token !== this.loadToken || this.disposed) {
      input.dispose();
      return { width: 1280, height: 720, duration: 0 };
    }
    const audioTrack = audioTracks[audioTrackIndex] ?? audioTracks[0] ?? null;

    const canVideo = videoTrack ? await videoTrack.canDecode() : false;
    const canAudio = audioTrack ? await audioTrack.canDecode() : false;
    if (token !== this.loadToken || this.disposed) {
      input.dispose();
      return { width: 1280, height: 720, duration: 0 };
    }

    this.duration = duration;
    this.videoSink = canVideo && videoTrack ? new VideoSampleSink(videoTrack) : null;
    this.audioSink = canAudio && audioTrack ? new AudioBufferSink(audioTrack) : null;
    this.currentTime = 0;

    const width = videoTrack ? await videoTrack.getDisplayWidth() : 1280;
    const height = videoTrack ? await videoTrack.getDisplayHeight() : 720;
    if (token !== this.loadToken || this.disposed) {
      return { width: 1280, height: 720, duration: 0 };
    }

    if (this.canvas && width > 0 && height > 0) {
      this.canvas.width = width;
      this.canvas.height = height;
    }

    await this.renderFrameAt(0, ++this.seekToken);
    return { width, height, duration };
  }

  async setAudioTrackIndex(audioTrackIndex: number): Promise<void> {
    if (!this.input || this.disposed) return;
    const token = this.loadToken;
    const wasPlaying = this.playing;
    const t = this.time;
    this.pause();
    const audioTracks = await this.input.getAudioTracks();
    if (token !== this.loadToken || this.disposed) return;
    const audioTrack = audioTracks[audioTrackIndex] ?? audioTracks[0] ?? null;
    const canAudio = audioTrack ? await audioTrack.canDecode() : false;
    if (token !== this.loadToken || this.disposed) return;
    this.audioSink = canAudio && audioTrack ? new AudioBufferSink(audioTrack) : null;
    await this.seek(t);
    if (wasPlaying && token === this.loadToken && !this.disposed) {
      this.play();
    }
  }

  private async renderFrameAt(timeSec: number, token = this.seekToken): Promise<void> {
    if (!this.videoSink || !this.canvas || this.disposed) return;
    const clamped = Math.max(0, Math.min(Math.max(0, this.duration - 0.001), timeSec));
    try {
      const sample = await this.videoSink.getSample(clamped);
      if (!sample) return;
      try {
        const canvas = this.canvas;
        if (this.disposed || token !== this.seekToken || !canvas) {
          return;
        }
        if (canvas.width !== sample.displayWidth || canvas.height !== sample.displayHeight) {
          canvas.width = sample.displayWidth;
          canvas.height = sample.displayHeight;
        }
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.clearRect(0, 0, canvas.width, canvas.height);
          sample.draw(ctx, 0, 0, canvas.width, canvas.height);
        }
      } finally {
        sample.close();
      }
    } catch (err) {
      if (token === this.seekToken && !this.disposed) {
        this.callbacks.onError(err instanceof Error ? err.message : String(err));
      }
    }
  }

  async seek(timeSec: number): Promise<void> {
    if (this.disposed) return;
    const sToken = ++this.seekToken;
    const lToken = this.loadToken;
    const clamped = Math.max(0, Math.min(this.duration, timeSec));
    const wasPlaying = this.playing;
    if (wasPlaying) {
      this.stopActiveAudioAndPumps();
    }
    this.currentTime = clamped;
    this.playStartMediaSec = clamped;
    this.playStartWallMs = performance.now();
    await this.renderFrameAt(clamped, sToken);
    if (sToken !== this.seekToken || lToken !== this.loadToken || this.disposed) {
      return;
    }
    this.callbacks.onTimeUpdate(clamped);
    if (wasPlaying) {
      this.startPumps(clamped);
    }
  }

  play(): void {
    if (this.playing) return;
    this.playing = true;
    const startSec = this.currentTime >= this.duration ? 0 : this.currentTime;
    this.playStartMediaSec = startSec;
    this.playStartWallMs = performance.now();
    this.startPumps(startSec);
  }

  pause(): void {
    if (!this.playing) return;
    this.currentTime = this.time;
    this.playing = false;
    this.stopActiveAudioAndPumps();
  }

  setVolume(volume: number, muted: boolean): void {
    this.volume = Math.max(0, Math.min(1, volume));
    this.muted = muted;
    if (this.gainNode) {
      this.gainNode.gain.value = this.muted ? 0 : this.volume;
    }
  }

  setPlaybackRate(rate: number): void {
    const clamped = Math.max(0.25, Math.min(4, rate));
    if (clamped === this.playbackRate) return;
    if (this.playing) {
      const t = this.time;
      this.playbackRate = clamped;
      this.playStartMediaSec = t;
      this.playStartWallMs = performance.now();
      this.stopActiveAudioAndPumps();
      this.startPumps(t);
    } else {
      this.playbackRate = clamped;
    }
  }

  private ensureAudioContext(): AudioContext {
    if (!this.audioCtx) {
      this.audioCtx = new AudioContext();
      this.gainNode = this.audioCtx.createGain();
      this.gainNode.gain.value = this.muted ? 0 : this.volume;
      this.gainNode.connect(this.audioCtx.destination);
    }
    if (this.audioCtx.state === 'suspended') {
      void this.audioCtx.resume();
    }
    return this.audioCtx;
  }

  private startPumps(startSec: number): void {
    const vToken = ++this.videoPumpToken;
    const aToken = ++this.audioPumpToken;

    void this.pumpVideo(startSec, vToken);
    if (this.audioSink) {
      void this.pumpAudio(startSec, aToken);
    }

    const tick = () => {
      if (!this.playing) return;
      const t = this.time;
      this.currentTime = t;
      this.callbacks.onTimeUpdate(t);
      if (t >= this.duration && this.duration > 0) {
        this.pause();
        this.callbacks.onEnded();
        return;
      }
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  private async pumpVideo(startSec: number, token: number): Promise<void> {
    if (!this.videoSink || !this.canvas) return;
    const iter = this.videoSink.samples(startSec);
    try {
      for await (const sample of iter) {
        if (!this.playing || token !== this.videoPumpToken) {
          sample.close();
          break;
        }
        try {
          // Wait until sample timestamp matches playback clock
          while (this.playing && token === this.videoPumpToken) {
            const mediaNow = this.time;
            const diffMs = ((sample.timestamp - mediaNow) / this.playbackRate) * 1000;
            if (diffMs <= 6) break;
            await new Promise((r) => setTimeout(r, Math.min(diffMs - 4, 30)));
          }
          if (!this.playing || token !== this.videoPumpToken) break;
          // Drop late frame only if way behind
          if (sample.timestamp + 0.12 < this.time) {
            continue;
          }
          if (this.canvas.width !== sample.displayWidth || this.canvas.height !== sample.displayHeight) {
            this.canvas.width = sample.displayWidth;
            this.canvas.height = sample.displayHeight;
          }
          const ctx = this.canvas.getContext('2d');
          if (ctx) {
            sample.draw(ctx, 0, 0, this.canvas.width, this.canvas.height);
          }
        } finally {
          sample.close();
        }
      }
    } catch (err) {
      if (token === this.videoPumpToken) {
        this.callbacks.onError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      await iter.return?.(undefined);
    }
  }

  private async pumpAudio(startSec: number, token: number): Promise<void> {
    if (!this.audioSink) return;
    const ctx = this.ensureAudioContext();
    const baseCtxTime = ctx.currentTime + 0.05;
    const iter = this.audioSink.buffers(startSec);

    try {
      for await (const wrapped of iter) {
        if (!this.playing || token !== this.audioPumpToken) break;

        const mediaOffset = wrapped.timestamp - startSec;
        const scheduleAt = baseCtxTime + mediaOffset / this.playbackRate;
        const now = ctx.currentTime;

        if (scheduleAt + wrapped.duration / this.playbackRate < now) {
          continue;
        }

        // Throttle audio pre-buffering to max 1.5s ahead
        while (
          this.playing &&
          token === this.audioPumpToken &&
          scheduleAt - ctx.currentTime > 1.5
        ) {
          await new Promise((r) => setTimeout(r, 80));
        }
        if (!this.playing || token !== this.audioPumpToken) break;

        const src = ctx.createBufferSource();
        src.buffer = wrapped.buffer;
        src.playbackRate.value = this.playbackRate;
        src.connect(this.gainNode!);

        const actualStart = Math.max(ctx.currentTime, scheduleAt);
        const trimOffset = Math.max(0, (actualStart - scheduleAt) * this.playbackRate);
        src.start(actualStart, trimOffset);
        this.activeSources.add(src);
        src.onended = () => {
          this.activeSources.delete(src);
        };
      }
    } catch (err) {
      if (token === this.audioPumpToken) {
        this.callbacks.onError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      await iter.return?.(undefined);
    }
  }

  private stopActiveAudioAndPumps(): void {
    this.videoPumpToken++;
    this.audioPumpToken++;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    for (const src of this.activeSources) {
      try {
        src.stop();
      } catch {
        // ignore already stopped
      }
    }
    this.activeSources.clear();
  }

  private disposeInputOnly(): void {
    this.stopActiveAudioAndPumps();
    this.videoSink = null;
    this.audioSink = null;
    if (this.input) {
      this.input.dispose();
      this.input = null;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.loadToken++;
    this.seekToken++;
    this.pause();
    this.disposeInputOnly();
    if (this.audioCtx) {
      void this.audioCtx.close();
      this.audioCtx = null;
      this.gainNode = null;
    }
  }
}
