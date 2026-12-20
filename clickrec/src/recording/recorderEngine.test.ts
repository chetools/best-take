import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RecorderEngine } from './recorderEngine';
import type { StorageSinkManager } from '../storage/storageSink';
import type { WritableRecordingHandle } from '../types/clickrec';

interface FakeRecorderConfig {
  withPause?: boolean;
}

function installFakeMediaRecorder(config: FakeRecorderConfig = {}) {
  const instances: FakeMediaRecorder[] = [];

  class FakeMediaRecorder extends EventTarget {
    static isTypeSupported = vi.fn((mime: string) => mime === 'video/mp4');

    readonly stream: MediaStream;
    state: RecordingState = 'inactive';
    mimeType: string;
    ondataavailable: ((ev: BlobEvent) => void) | null = null;
    onerror: ((ev: Event) => void) | null = null;
    onstop: (() => void) | null = null;
    pause: (() => void) | undefined;
    resume: (() => void) | undefined;

    constructor(stream: MediaStream, options?: MediaRecorderOptions) {
      super();
      this.stream = stream;
      this.mimeType = options?.mimeType ?? 'video/mp4';
      if (config.withPause !== false) {
        this.pause = () => {
          if (this.state === 'recording') this.state = 'paused';
        };
        this.resume = () => {
          if (this.state === 'paused') this.state = 'recording';
        };
      }
      instances.push(this);
    }

    start(): void {
      this.state = 'recording';
    }

    stop(): void {
      this.state = 'inactive';
      this.onstop?.();
      this.dispatchEvent(new Event('stop'));
    }
  }

  vi.stubGlobal('MediaRecorder', FakeMediaRecorder);
  return { instances };
}

function makeSink() {
  const hint = { mimeType: '', durationMs: -1 };
  const handle: WritableRecordingHandle = {
    tier: 'blob',
    filename: 'clip-001.mp4',
    write: vi.fn(async () => {}),
    close: vi.fn(async () => ({ sizeBytes: 10 })),
    abort: vi.fn(async () => {}),
    setDurationHint: (mimeType: string, durationMs: number) => {
      hint.mimeType = mimeType;
      hint.durationMs = durationMs;
    },
  };
  const sink = {
    openRecordingFile: vi.fn(async () => handle),
  } as unknown as StorageSinkManager;
  return { sink, handle, hint };
}

function makeStream(): MediaStream {
  return { getVideoTracks: () => [] } as unknown as MediaStream;
}

describe('RecorderEngine pause/resume', () => {
  let now = 0;

  beforeEach(() => {
    now = 1_000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('excludes paused intervals from the active elapsed clock and the stop duration', async () => {
    installFakeMediaRecorder();
    const { sink, hint } = makeSink();
    const engine = new RecorderEngine();

    await engine.startRecording(makeStream(), 'clip-001.mp4', sink);
    expect(engine.isPauseSupported()).toBe(true);
    expect(engine.getActiveElapsedMs()).toBe(0);

    now = 3_000; // 2 s of recording
    expect(engine.getActiveElapsedMs()).toBe(2_000);
    expect(engine.pauseRecording()).toBe(true);
    expect(engine.isPaused()).toBe(true);

    now = 8_000; // 5 s pass while paused: the clock must stay frozen
    expect(engine.getActiveElapsedMs()).toBe(2_000);
    expect(engine.pauseRecording()).toBe(false); // already paused

    expect(engine.resumeRecording()).toBe(true);
    expect(engine.isPaused()).toBe(false);

    now = 9_500; // 1.5 s more of active recording
    expect(engine.getActiveElapsedMs()).toBe(3_500);

    const result = await engine.stopRecording();
    expect(result.durationMs).toBe(3_500);
    // The sink receives the same active duration for the container repair.
    expect(hint).toEqual({ mimeType: 'video/mp4', durationMs: 3_500 });
    expect(engine.isPaused()).toBe(false);
    expect(engine.getActiveElapsedMs()).toBe(0);
  });

  it('stopping while paused does not count the open paused interval', async () => {
    installFakeMediaRecorder();
    const { sink } = makeSink();
    const engine = new RecorderEngine();

    await engine.startRecording(makeStream(), 'clip-001.mp4', sink);
    now = 2_000; // 1 s active
    expect(engine.pauseRecording()).toBe(true);
    now = 9_000; // 7 s paused, then stop from the paused state
    const result = await engine.stopRecording();
    expect(result.durationMs).toBe(1_000);
  });

  it('reports pause as unsupported (without throwing) when MediaRecorder lacks pause/resume', async () => {
    installFakeMediaRecorder({ withPause: false });
    const { sink } = makeSink();
    const engine = new RecorderEngine();

    await engine.startRecording(makeStream(), 'clip-001.mp4', sink);
    expect(engine.isPauseSupported()).toBe(false);
    expect(engine.pauseRecording()).toBe(false);
    expect(engine.isPaused()).toBe(false);
    expect(engine.resumeRecording()).toBe(false);

    now = 4_000;
    const result = await engine.stopRecording();
    expect(result.durationMs).toBe(3_000); // plain wall time, nothing paused
  });

  it('pause/resume on an idle engine are safe no-ops', () => {
    installFakeMediaRecorder();
    const engine = new RecorderEngine();
    expect(engine.pauseRecording()).toBe(false);
    expect(engine.resumeRecording()).toBe(false);
    expect(engine.isPaused()).toBe(false);
  });

  it('forwards skipDurationPatch to sink, invokes onRecorderError, and stays locked until close settles', async () => {
    const { instances } = installFakeMediaRecorder();
    let resolveClose!: () => void;
    const handle: WritableRecordingHandle = {
      tier: 'blob',
      filename: 'clip.webm',
      write: vi.fn(async () => {}),
      close: vi.fn(
        () =>
          new Promise<{ sizeBytes: number }>((resolve) => {
            resolveClose = () => resolve({ sizeBytes: 42 });
          }),
      ),
      abort: vi.fn(async () => {}),
    };
    const sink = {
      openRecordingFile: vi.fn(async () => handle),
    } as unknown as StorageSinkManager;

    const onRecorderError = vi.fn();
    const engine = new RecorderEngine();
    await engine.startRecording(makeStream(), 'clip.webm', sink, {
      skipDurationPatch: true,
      onRecorderError,
    });
    expect(sink.openRecordingFile).toHaveBeenCalledWith('clip.webm', 'video/mp4', {
      skipDurationPatch: true,
    });

    now = 2_500;
    const stopPromise = engine.stopRecording();
    // Recorder is still finalizing handle.close(), so overlapping start must reject.
    await expect(engine.startRecording(makeStream(), 'clip2.webm', sink)).rejects.toThrow(
      /already recording/i,
    );
    resolveClose();
    const stopRes = await stopPromise;
    expect(stopRes.durationMs).toBe(1_500);
    expect(stopRes.sizeBytes).toBe(42);
    expect(engine.isRecording()).toBe(false);

    await engine.startRecording(makeStream(), 'clip3.webm', sink, { onRecorderError });
    instances[1].onerror?.({ message: 'Encoder failure' } as unknown as Event);
    expect(onRecorderError).toHaveBeenCalledTimes(1);
    await expect(engine.stopRecording()).rejects.toThrow('Encoder failure');
  });

  it('omits audioBitsPerSecond for video-only streams and includes it when audio tracks exist', async () => {
    const capturedOptions: Array<MediaRecorderOptions | undefined> = [];
    class OptionSpyMediaRecorder extends EventTarget {
      static isTypeSupported = vi.fn(() => true);
      state: RecordingState = 'inactive';
      mimeType: string;
      ondataavailable: ((ev: BlobEvent) => void) | null = null;
      onerror: ((ev: Event) => void) | null = null;
      onstop: (() => void) | null = null;
      constructor(_stream: MediaStream, options?: MediaRecorderOptions) {
        super();
        capturedOptions.push(options);
        this.mimeType = options?.mimeType ?? 'video/webm';
      }
      start(): void {
        this.state = 'recording';
      }
      stop(): void {
        this.state = 'inactive';
        this.onstop?.();
        this.dispatchEvent(new Event('stop'));
      }
    }
    vi.stubGlobal('MediaRecorder', OptionSpyMediaRecorder);
    const { sink } = makeSink();
    const engine = new RecorderEngine();

    const videoOnlyStream = {
      getVideoTracks: () => [{} as MediaStreamTrack],
      getAudioTracks: () => [],
    } as unknown as MediaStream;
    await engine.startRecording(videoOnlyStream, 'clean.partial.webm', sink);
    expect(capturedOptions[0]?.audioBitsPerSecond).toBeUndefined();
    expect(capturedOptions[0]?.videoBitsPerSecond).toBe(6_000_000);
    await engine.stopRecording();

    const audioVideoStream = {
      getVideoTracks: () => [{} as MediaStreamTrack],
      getAudioTracks: () => [{} as MediaStreamTrack],
    } as unknown as MediaStream;
    await engine.startRecording(audioVideoStream, 'pip.partial.webm', sink);
    expect(capturedOptions[1]?.audioBitsPerSecond).toBe(128_000);
    await engine.stopRecording();
  });
});
