import type {
  NegotiatedMime,
  RecordingStopResult,
  ResolutionPreset,
  WritableRecordingHandle,
} from '../types/clickrec';
import type { StorageSinkManager } from '../storage/storageSink';
import { negotiateRecorderMime } from './mimeNegotiator';

export interface RecorderStartOptions {
  resolution?: ResolutionPreset;
  mime?: NegotiatedMime;
  timesliceMs?: number;
  /** Skip expensive container duration patching (e.g. for intermediate .partial.webm files). */
  skipDurationPatch?: boolean;
  /**
   * Called once, the moment a chunk write to the storage sink fails.
   * The combined Best Take app uses it to stop recording immediately
   * with a visible error: a recording whose writes are failing is
   * recording to nowhere, and must never continue silently. When the
   * callback is absent the previous behaviour is unchanged (the error
   * surfaces at stop).
   */
  onWriteError?: (error: Error) => void;
  /** Called once if MediaRecorder emits an error event during recording. */
  onRecorderError?: (error: Error) => void;
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

const BITRATE_1080P_BPS = 6_000_000;
const BITRATE_720P_BPS = 3_000_000;
const AUDIO_BITRATE_BPS = 128_000;
const DEFAULT_TIMESLICE_MS = 1000;

function resolveVideoBitrate(
  stream: MediaStream,
  resolution?: ResolutionPreset,
): number {
  if (resolution === '720p30') {
    return BITRATE_720P_BPS;
  }
  if (resolution === '1080p30') {
    return BITRATE_1080P_BPS;
  }

  const videoTrack =
    typeof stream.getVideoTracks === 'function'
      ? stream.getVideoTracks()[0]
      : undefined;
  const height =
    videoTrack && typeof videoTrack.getSettings === 'function'
      ? videoTrack.getSettings().height
      : undefined;

  if (typeof height === 'number' && height > 0 && height <= 720) {
    return BITRATE_720P_BPS;
  }

  return BITRATE_1080P_BPS;
}

function extractRecorderError(ev: Event): Error {
  const errEvent = ev as { error?: unknown; message?: unknown };
  if (errEvent.error instanceof Error) {
    return errEvent.error;
  }
  if (
    typeof errEvent.error === 'object' &&
    errEvent.error !== null &&
    'message' in errEvent.error
  ) {
    return new Error(String((errEvent.error as { message: unknown }).message));
  }
  if (typeof errEvent.message === 'string' && errEvent.message.length > 0) {
    return new Error(errEvent.message);
  }
  return new Error('MediaRecorder encountered an error.');
}

/**
 * Wraps `MediaRecorder` to stream 1-second chunks into a `StorageSinkManager`
 * handle, guaranteeing all queued chunk writes drain before closing on stop.
 */
export class RecorderEngine {
  private recorder: MediaRecorder | null = null;
  private handle: WritableRecordingHandle | null = null;
  private writeChain: Promise<void> = Promise.resolve();
  private writeError: Error | null = null;
  private recorderError: Error | null = null;
  private startedAt = 0;
  private activeMimeType = '';
  private paused = false;
  private pauseStartedAt = 0;
  private totalPausedMs = 0;
  private recording = false;
  private starting = false;
  private stopping = false;
  private stopFired = false;
  private stopResolver: (() => void) | null = null;
  private stopListener: (() => void) | null = null;

  private detachRecorderHandlers(recorder: MediaRecorder | null): void {
    if (!recorder) {
      return;
    }
    recorder.ondataavailable = null;
    recorder.onerror = null;
    recorder.onstop = null;
    if (this.stopListener && typeof recorder.removeEventListener === 'function') {
      recorder.removeEventListener('stop', this.stopListener);
    }
    this.stopListener = null;
  }

  private resetState(): void {
    this.detachRecorderHandlers(this.recorder);
    this.recorder = null;
    this.handle = null;
    this.writeChain = Promise.resolve();
    this.writeError = null;
    this.recorderError = null;
    this.startedAt = 0;
    this.activeMimeType = '';
    this.paused = false;
    this.pauseStartedAt = 0;
    this.totalPausedMs = 0;
    this.recording = false;
    this.starting = false;
    this.stopping = false;
    this.stopFired = false;
    this.stopResolver = null;
  }

  isRecording(): boolean {
    return this.recording;
  }

  isPaused(): boolean {
    return this.paused;
  }

  /**
   * Whether the active recorder (or the MediaRecorder prototype, before a
   * recording starts) supports pause()/resume(). Unsupported browsers get a
   * disabled Pause button in the UI rather than an error mid-recording.
   */
  isPauseSupported(): boolean {
    if (this.recorder) {
      return (
        typeof this.recorder.pause === 'function' &&
        typeof this.recorder.resume === 'function'
      );
    }
    return (
      typeof MediaRecorder !== 'undefined' &&
      typeof MediaRecorder.prototype.pause === 'function' &&
      typeof MediaRecorder.prototype.resume === 'function'
    );
  }

  /**
   * Pauses the underlying MediaRecorder. The file simply contains no media
   * for the paused interval, so all duration accounting in this engine (and
   * every display fed by {@link getActiveElapsedMs}) excludes paused time.
   * Returns false without throwing when pause is unavailable or the
   * recorder is not in the recording state.
   */
  pauseRecording(): boolean {
    if (!this.recording || this.paused || !this.recorder) {
      return false;
    }
    if (typeof this.recorder.pause !== 'function') {
      return false;
    }
    if (this.recorder.state !== 'recording') {
      return false;
    }
    try {
      this.recorder.pause();
    } catch {
      return false;
    }
    this.paused = true;
    this.pauseStartedAt = nowMs();
    return true;
  }

  /** Resumes a paused recording, folding the paused interval into the total. */
  resumeRecording(): boolean {
    if (!this.recording || !this.paused || !this.recorder) {
      return false;
    }
    if (typeof this.recorder.resume !== 'function') {
      return false;
    }
    try {
      this.recorder.resume();
    } catch {
      return false;
    }
    this.totalPausedMs += Math.max(0, nowMs() - this.pauseStartedAt);
    this.paused = false;
    this.pauseStartedAt = 0;
    return true;
  }

  /**
   * The single active-time clock for a recording: monotonic time since start
   * minus all paused intervals (frozen while paused). The REC timer, HUD,
   * marker timestamps, phone status, and the stop result's durationMs all
   * read from here so they can never disagree.
   */
  getActiveElapsedMs(now: number = nowMs()): number {
    if (!this.recording || this.startedAt <= 0) {
      return 0;
    }
    const end = this.paused ? this.pauseStartedAt : now;
    return Math.max(0, end - this.startedAt - this.totalPausedMs);
  }

  async startRecording(
    stream: MediaStream,
    filename: string,
    sink: StorageSinkManager,
    options: RecorderStartOptions = {},
  ): Promise<void> {
    if (this.recording || this.starting || this.stopping) {
      throw new Error('RecorderEngine is already recording.');
    }
    if (typeof MediaRecorder === 'undefined') {
      throw new Error('MediaRecorder API is not supported in this browser.');
    }

    this.starting = true;
    let handle: WritableRecordingHandle | null = null;

    try {
      const mime = options.mime ?? negotiateRecorderMime();
      const videoBitsPerSecond = resolveVideoBitrate(stream, options.resolution);
      const isVideoOnlyStream =
        typeof stream.getAudioTracks === 'function' && stream.getAudioTracks().length === 0;
      const recorderOptions: MediaRecorderOptions = isVideoOnlyStream
        ? {
            videoBitsPerSecond,
          }
        : {
            videoBitsPerSecond,
            audioBitsPerSecond: AUDIO_BITRATE_BPS,
          };

      if (mime.mimeType) {
        recorderOptions.mimeType = mime.mimeType;
      }

      const fallbackMimeType =
        mime.mimeType || (mime.extension === 'mp4' ? 'video/mp4' : 'video/webm');
      handle = await sink.openRecordingFile(filename, fallbackMimeType, {
        skipDurationPatch: options.skipDurationPatch,
      });

      const recorder = new MediaRecorder(stream, recorderOptions);

      this.recorder = recorder;
      this.handle = handle;
      this.writeChain = Promise.resolve();
      this.writeError = null;
      this.recorderError = null;
      this.activeMimeType = recorder.mimeType || fallbackMimeType;
      this.stopFired = false;
      this.stopResolver = null;

      const handleStopSignal = () => {
        if (this.stopFired) {
          return;
        }
        this.stopFired = true;
        const resolve = this.stopResolver;
        this.stopResolver = null;
        resolve?.();
      };

      this.stopListener = handleStopSignal;
      recorder.onstop = handleStopSignal;
      if (typeof recorder.addEventListener === 'function') {
        recorder.addEventListener('stop', handleStopSignal, { once: true });
      }

      recorder.ondataavailable = (ev: BlobEvent) => {
        if (!ev.data || ev.data.size === 0 || !this.handle || this.writeError) {
          return;
        }
        const chunk = ev.data;
        const activeHandle = this.handle;
        this.writeChain = this.writeChain.then(async () => {
          if (this.writeError) {
            return;
          }
          try {
            await activeHandle.write(chunk);
          } catch (err: unknown) {
            const error = err instanceof Error ? err : new Error(String(err));
            if (!this.writeError) {
              this.writeError = error;
              try {
                options.onWriteError?.(error);
              } catch {
                // A failing error callback must not mask the write error.
              }
            }
          }
        });
      };

      recorder.onerror = (ev: Event) => {
        const error = extractRecorderError(ev);
        if (!this.recorderError) {
          this.recorderError = error;
          try {
            options.onRecorderError?.(error);
          } catch {
            // A failing callback must not mask the recorder error.
          }
        }
        handleStopSignal();
      };

      const timesliceMs =
        typeof options.timesliceMs === 'number' &&
        Number.isFinite(options.timesliceMs) &&
        options.timesliceMs > 0
          ? options.timesliceMs
          : DEFAULT_TIMESLICE_MS;

      recorder.start(timesliceMs);
      this.startedAt = nowMs();
      this.paused = false;
      this.pauseStartedAt = 0;
      this.totalPausedMs = 0;
      if (recorder.mimeType) {
        this.activeMimeType = recorder.mimeType;
      }
      this.recording = true;
      this.starting = false;
    } catch (err) {
      this.resetState();
      if (handle) {
        await handle.abort().catch(() => {});
      }
      throw err;
    }
  }

  async stopRecording(): Promise<RecordingStopResult> {
    if (!this.recording || this.stopping || !this.recorder || !this.handle) {
      throw new Error('RecorderEngine is not currently recording.');
    }

    this.stopping = true;
    // Freeze active duration at stop request time before recorder/disk flush adds latency.
    const durationMs = this.getActiveElapsedMs();
    const recorder = this.recorder;
    const handle = this.handle;

    try {
      if (recorder.state !== 'inactive') {
        if (this.recorderError || this.stopFired) {
          try {
            recorder.stop();
          } catch {
            // Ignore stop errors if recorder already failed or transitioned.
          }
        } else {
          await new Promise<void>((resolve) => {
            this.stopResolver = resolve;
            try {
              recorder.stop();
            } catch {
              this.stopResolver = null;
              this.stopFired = true;
              resolve();
            }
          });
        }
      }

      await this.writeChain;

      const fatalError = this.writeError ?? this.recorderError;
      const effectiveMimeType = recorder.mimeType || this.activeMimeType;

      if (fatalError) {
        await handle.abort().catch(() => {});
        throw fatalError;
      }

      // Let the sink repair the container's duration metadata with this true
      // active duration when it finalises the file.
      handle.setDurationHint?.(effectiveMimeType, durationMs);
      const closed = await handle.close();

      return {
        sizeBytes: closed.sizeBytes,
        durationMs,
        downloadUrl: closed.downloadUrl,
        opfsPath: closed.opfsPath,
        mimeType: effectiveMimeType,
      };
    } finally {
      this.resetState();
    }
  }
}
