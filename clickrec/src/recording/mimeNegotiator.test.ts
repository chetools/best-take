import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CLEAN_MAIN_MIME_CANDIDATES,
  MIME_CANDIDATES,
  formatClipFilename,
  negotiateCleanMainWebmMime,
  negotiateRecorderMime,
} from './mimeNegotiator';
import { RecorderEngine } from './recorderEngine';
import { StorageSinkManager } from '../storage/storageSink';
import type { WritableRecordingHandle } from '../types/clickrec';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface FakeMediaRecorderConfig {
  supportedMimeTypes?: Set<string>;
  autoMimeType?: string;
  throwOnConstruct?: Error;
  throwOnStart?: Error;
  throwOnStop?: Error;
  emitFinalChunkOnStop?: Blob | null;
  usePropertyHandlersOnly?: boolean;
}

function installFakeMediaRecorder(config: FakeMediaRecorderConfig = {}) {
  const instances: FakeMediaRecorder[] = [];

  class FakeMediaRecorder extends EventTarget {
    static isTypeSupported = vi.fn((mime: string) =>
      config.supportedMimeTypes ? config.supportedMimeTypes.has(mime) : false,
    );

    readonly stream: MediaStream;
    readonly options?: MediaRecorderOptions;
    state: RecordingState = 'inactive';
    mimeType: string;
    startTimeslice: number | undefined;
    stopCalls = 0;

    ondataavailable: ((ev: BlobEvent) => void) | null = null;
    onerror: ((ev: Event) => void) | null = null;
    onstop: (() => void) | null = null;

    constructor(stream: MediaStream, options?: MediaRecorderOptions) {
      super();
      if (config.throwOnConstruct) {
        throw config.throwOnConstruct;
      }
      this.stream = stream;
      this.options = options;
      this.mimeType = options?.mimeType ?? config.autoMimeType ?? '';
      instances.push(this);
    }

    start(timeslice?: number): void {
      if (config.throwOnStart) {
        throw config.throwOnStart;
      }
      this.startTimeslice = timeslice;
      this.state = 'recording';
    }

    stop(): void {
      this.stopCalls += 1;
      if (config.throwOnStop) {
        throw config.throwOnStop;
      }
      this.state = 'inactive';
      if (config.emitFinalChunkOnStop) {
        this.emitData(config.emitFinalChunkOnStop);
      }
      this.emitStop();
    }

    emitData(blob: Blob): void {
      const ev = { data: blob, timecode: Date.now() } as BlobEvent;
      this.ondataavailable?.(ev);
    }

    emitStop(): void {
      this.state = 'inactive';
      this.onstop?.();
      if (!config.usePropertyHandlersOnly) {
        this.dispatchEvent(new Event('stop'));
      }
    }

    emitError(err: Error | string): void {
      this.state = 'inactive';
      const ev =
        typeof err === 'string'
          ? ({ message: err } as unknown as Event)
          : ({ error: err } as unknown as Event);
      this.onerror?.(ev);
    }
  }

  vi.stubGlobal('MediaRecorder', FakeMediaRecorder);
  return { FakeMediaRecorder, instances };
}

function makeFakeStream(height?: number): MediaStream {
  const track =
    height !== undefined
      ? ({
          getSettings: () => ({ height }),
        } as unknown as MediaStreamTrack)
      : undefined;
  return {
    getVideoTracks: () => (track ? [track] : []),
  } as unknown as MediaStream;
}

describe('mimeNegotiator', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('defines all 9 preferred candidates in exact order with honest container extensions', () => {
    expect(MIME_CANDIDATES).toHaveLength(9);
    expect(MIME_CANDIDATES.map((c) => c.mimeType)).toEqual([
      'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
      'video/mp4;codecs=avc1.4D401F,mp4a.40.2',
      'video/mp4;codecs=avc1',
      'video/mp4',
      'video/webm;codecs=vp9,opus',
      'video/webm;codecs=vp8,opus',
      'video/webm;codecs=h264,opus',
      'video/webm;codecs=h264',
      'video/webm',
    ]);

    for (const candidate of MIME_CANDIDATES) {
      if (candidate.mimeType.startsWith('video/mp4')) {
        expect(candidate.extension).toBe('mp4');
      } else {
        expect(candidate.extension).toBe('webm');
      }
      expect(candidate.codecLabel.length).toBeGreaterThan(0);
    }
  });

  it('selects each fallback tier accurately when earlier candidates are unsupported', () => {
    for (let i = 0; i < MIME_CANDIDATES.length; i++) {
      const target = MIME_CANDIDATES[i];
      const probed: string[] = [];
      const result = negotiateRecorderMime((mime) => {
        probed.push(mime);
        return mime === target.mimeType;
      });

      expect(result).toEqual(target);
      expect(probed).toEqual(
        MIME_CANDIDATES.slice(0, i + 1).map((c) => c.mimeType),
      );
    }
  });

  it('prefers the highest-priority supported MIME when multiple candidates match', () => {
    const supported = new Set([
      'video/mp4;codecs=avc1',
      'video/webm;codecs=h264,opus',
      'video/webm;codecs=vp9,opus',
    ]);
    const result = negotiateRecorderMime((mime) => supported.has(mime));
    expect(result).toEqual({
      mimeType: 'video/mp4;codecs=avc1',
      extension: 'mp4',
      codecLabel: 'H.264 (MP4)',
    });
  });

  it('continues probing when isTypeSupported throws an error', () => {
    const result = negotiateRecorderMime((mime) => {
      if (mime.startsWith('video/mp4')) {
        throw new Error('Unsupported codec query');
      }
      return mime === 'video/webm;codecs=vp9,opus';
    });

    expect(result).toEqual({
      mimeType: 'video/webm;codecs=vp9,opus',
      extension: 'webm',
      codecLabel: 'VP9 / Opus (WebM)',
    });
  });

  it('returns browser default fallback when no candidate is supported', () => {
    const result = negotiateRecorderMime(() => false);
    expect(result).toEqual({
      mimeType: '',
      extension: 'webm',
      codecLabel: 'Browser Default (WebM)',
    });
  });

  it('returns browser default fallback when MediaRecorder is undefined', () => {
    vi.stubGlobal('MediaRecorder', undefined);
    const result = negotiateRecorderMime();
    expect(result).toEqual({
      mimeType: '',
      extension: 'webm',
      codecLabel: 'Browser Default (WebM)',
    });
  });

  it('uses global MediaRecorder.isTypeSupported when no predicate is provided', () => {
    const isTypeSupported = vi.fn(
      (mime: string) => mime === 'video/webm;codecs=h264,opus',
    );
    vi.stubGlobal('MediaRecorder', { isTypeSupported });

    const result = negotiateRecorderMime();
    expect(result).toEqual({
      mimeType: 'video/webm;codecs=h264,opus',
      extension: 'webm',
      codecLabel: 'H.264 / Opus (WebM)',
    });
    expect(isTypeSupported).toHaveBeenCalledTimes(7);
  });

  describe('negotiateCleanMainWebmMime', () => {
    it('prefers lightweight VP8 video-only WebM then falls back in order', () => {
      expect(CLEAN_MAIN_MIME_CANDIDATES.map((c) => c.mimeType)).toEqual([
        'video/webm;codecs=vp8',
        'video/webm;codecs=vp9',
        'video/webm;codecs=h264',
        'video/webm',
      ]);
      expect(
        negotiateCleanMainWebmMime((m) => m === 'video/webm;codecs=vp8' || m === 'video/webm;codecs=vp9'),
      ).toEqual({
        mimeType: 'video/webm;codecs=vp8',
        extension: 'webm',
        codecLabel: 'VP8 (WebM)',
      });
      expect(negotiateCleanMainWebmMime((m) => m === 'video/webm')).toEqual({
        mimeType: 'video/webm',
        extension: 'webm',
        codecLabel: 'WebM',
      });
      expect(negotiateCleanMainWebmMime(() => false)).toEqual({
        mimeType: '',
        extension: 'webm',
        codecLabel: 'Browser Default (WebM)',
      });
    });
  });

  describe('formatClipFilename', () => {
    it('zero-pads indices to 3 digits and supports mp4 and webm extensions', () => {
      expect(formatClipFilename(1, 'mp4')).toBe('clip-001.mp4');
      expect(formatClipFilename(12, 'webm')).toBe('clip-012.webm');
      expect(formatClipFilename(999, 'mp4')).toBe('clip-999.mp4');
      expect(formatClipFilename(1000, 'webm')).toBe('clip-1000.webm');
    });

    it('supports custom prefixes and sanitizes invalid/negative/fractional indices', () => {
      expect(formatClipFilename(1, 'mp4', 'continuous')).toBe(
        'continuous-001.mp4',
      );
      expect(formatClipFilename(0, 'mp4')).toBe('clip-001.mp4');
      expect(formatClipFilename(-5, 'webm')).toBe('clip-001.webm');
      expect(formatClipFilename(Number.NaN, 'mp4')).toBe('clip-001.mp4');
      expect(formatClipFilename(Number.POSITIVE_INFINITY, 'webm')).toBe(
        'clip-001.webm',
      );
      expect(formatClipFilename(Number.NEGATIVE_INFINITY, 'mp4')).toBe(
        'clip-001.mp4',
      );
      expect(formatClipFilename(7.9, 'mp4')).toBe('clip-007.mp4');
      expect(formatClipFilename(3, 'mp4', '   ')).toBe('clip-003.mp4');
    });
  });
});

describe('RecorderEngine', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('uses 1000 ms default timeslice and selects bitrates for 1080p30 vs 720p30', async () => {
    const { instances } = installFakeMediaRecorder({
      supportedMimeTypes: new Set(['video/mp4;codecs=avc1.42E01E,mp4a.40.2']),
    });
    const sink = new StorageSinkManager({
      createObjectURL: () => 'blob:mock-1',
    });
    const engine = new RecorderEngine();

    await engine.startRecording(makeFakeStream(1080), 'clip-001.mp4', sink, {
      resolution: '1080p30',
    });
    expect(engine.isRecording()).toBe(true);
    expect(instances[0].startTimeslice).toBe(1000);
    expect(instances[0].options).toEqual({
      mimeType: 'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
      videoBitsPerSecond: 6_000_000,
      audioBitsPerSecond: 128_000,
    });
    await engine.stopRecording();

    await engine.startRecording(makeFakeStream(1080), 'clip-002.mp4', sink, {
      resolution: '720p30',
      timesliceMs: 500,
    });
    expect(instances[1].startTimeslice).toBe(500);
    expect(instances[1].options?.videoBitsPerSecond).toBe(3_000_000);
    expect(instances[1].options?.audioBitsPerSecond).toBe(128_000);
    await engine.stopRecording();
  });

  it('infers bitrate from video track height when resolution is omitted and sanitizes invalid timeslice', async () => {
    const { instances } = installFakeMediaRecorder({
      supportedMimeTypes: new Set(['video/webm;codecs=vp9,opus']),
    });
    const sink = new StorageSinkManager({
      createObjectURL: () => 'blob:mock-inferred',
    });
    const engine = new RecorderEngine();

    await engine.startRecording(makeFakeStream(720), 'clip-001.webm', sink, {
      timesliceMs: 0,
    });
    expect(instances[0].options?.videoBitsPerSecond).toBe(3_000_000);
    expect(instances[0].startTimeslice).toBe(1000);
    await engine.stopRecording();

    await engine.startRecording(makeFakeStream(1080), 'clip-002.webm', sink, {
      timesliceMs: Number.NaN,
    });
    expect(instances[1].options?.videoBitsPerSecond).toBe(6_000_000);
    expect(instances[1].startTimeslice).toBe(1000);
    await engine.stopRecording();
  });

  it('omits mimeType from MediaRecorderOptions when negotiated mimeType is empty', async () => {
    const { instances } = installFakeMediaRecorder({
      supportedMimeTypes: new Set(),
      autoMimeType: 'video/webm;codecs=vp8',
    });
    const sink = new StorageSinkManager({
      createObjectURL: () => 'blob:default-mime',
    });
    const engine = new RecorderEngine();

    await engine.startRecording(makeFakeStream(1080), 'clip-001.webm', sink);
    expect('mimeType' in (instances[0].options ?? {})).toBe(false);

    instances[0].emitData(new Blob(['hello']));
    const result = await engine.stopRecording();
    expect(result.mimeType).toBe('video/webm;codecs=vp8');
    expect(result.sizeBytes).toBe(5);
    expect(result.downloadUrl).toBe('blob:default-mime');
  });

  it('drains all async ondataavailable writes (including final chunk on stop) before handle.close() and skips 0-byte chunks', async () => {
    const events: string[] = [];
    const finalBlob = new Blob(['final-tail']);
    const { instances } = installFakeMediaRecorder({
      supportedMimeTypes: new Set(['video/mp4']),
      emitFinalChunkOnStop: finalBlob,
    });

    let totalBytes = 0;
    const handle: WritableRecordingHandle = {
      tier: 'fs-access',
      filename: 'clip-001.mp4',
      write: vi.fn(async (chunk: Blob) => {
        const text = await chunk.text();
        events.push(`write-start:${text}`);
        await delay(text === 'final-tail' ? 25 : 10);
        totalBytes += chunk.size;
        events.push(`write-end:${text}`);
      }),
      close: vi.fn(async () => {
        events.push('close');
        return { sizeBytes: totalBytes };
      }),
      abort: vi.fn(async () => {
        events.push('abort');
      }),
    };

    const sink = {
      openRecordingFile: vi.fn(async () => handle),
    } as unknown as StorageSinkManager;

    const engine = new RecorderEngine();
    await engine.startRecording(makeFakeStream(1080), 'clip-001.mp4', sink);

    const recorder = instances[0];
    recorder.emitData(new Blob([])); // 0-byte chunk must be skipped
    recorder.emitData(new Blob(['chunk-1']));
    recorder.emitData(new Blob(['chunk-2']));

    const result = await engine.stopRecording();

    expect(handle.write).toHaveBeenCalledTimes(3);
    expect(handle.close).toHaveBeenCalledTimes(1);
    expect(handle.abort).not.toHaveBeenCalled();
    expect(events[events.length - 1]).toBe('close');
    expect(events).toContain('write-end:chunk-1');
    expect(events).toContain('write-end:chunk-2');
    expect(events).toContain('write-end:final-tail');
    expect(result.sizeBytes).toBe(
      'chunk-1'.length + 'chunk-2'.length + 'final-tail'.length,
    );
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
    expect(result.mimeType).toBe('video/mp4');
    expect(engine.isRecording()).toBe(false);
  });

  it('aborts handle and rejects stopRecording on chunk write error, then resets cleanly', async () => {
    const { instances } = installFakeMediaRecorder({
      supportedMimeTypes: new Set(['video/mp4']),
    });

    const handle: WritableRecordingHandle = {
      tier: 'fs-access',
      filename: 'clip-001.mp4',
      write: vi.fn(async () => {
        await delay(5);
        throw new Error('Disk full');
      }),
      close: vi.fn(async () => ({ sizeBytes: 0 })),
      abort: vi.fn(async () => {}),
    };

    const sink = {
      openRecordingFile: vi.fn(async () => handle),
    } as unknown as StorageSinkManager;

    const engine = new RecorderEngine();
    await engine.startRecording(makeFakeStream(1080), 'clip-001.mp4', sink);
    instances[0].emitData(new Blob(['data-1']));
    await delay(15);
    instances[0].emitData(new Blob(['data-2'])); // skipped after writeError latched

    await expect(engine.stopRecording()).rejects.toThrow('Disk full');
    expect(handle.abort).toHaveBeenCalledTimes(1);
    expect(handle.close).not.toHaveBeenCalled();
    expect(handle.write).toHaveBeenCalledTimes(1);
    expect(engine.isRecording()).toBe(false);
  });

  it('aborts handle and rejects stopRecording on recorder.onerror (both before and during stop)', async () => {
    const { instances } = installFakeMediaRecorder({
      supportedMimeTypes: new Set(['video/webm']),
    });

    const makeHandle = (): WritableRecordingHandle => ({
      tier: 'blob',
      filename: 'clip-err.webm',
      write: vi.fn(async () => {}),
      close: vi.fn(async () => ({ sizeBytes: 0 })),
      abort: vi.fn(async () => {}),
    });

    // Case 1: error fires before stopRecording()
    const h1 = makeHandle();
    const sink1 = {
      openRecordingFile: vi.fn(async () => h1),
    } as unknown as StorageSinkManager;

    const engine = new RecorderEngine();
    await engine.startRecording(makeFakeStream(1080), 'clip-err.webm', sink1);
    instances[0].emitError(new Error('Encoder crashed'));

    await expect(engine.stopRecording()).rejects.toThrow('Encoder crashed');
    expect(h1.abort).toHaveBeenCalledTimes(1);
    expect(h1.close).not.toHaveBeenCalled();
    expect(engine.isRecording()).toBe(false);

    // Case 2: error fires while waiting for stop (recorder never emits 'stop')
    const h2 = makeHandle();
    const sink2 = {
      openRecordingFile: vi.fn(async () => h2),
    } as unknown as StorageSinkManager;

    await engine.startRecording(makeFakeStream(1080), 'clip-err2.webm', sink2);
    const rec2 = instances[1];
    rec2.stop = () => {
      setTimeout(() => rec2.emitError('Stream terminated unexpectedly'), 10);
    };

    await expect(engine.stopRecording()).rejects.toThrow(
      'Stream terminated unexpectedly',
    );
    expect(h2.abort).toHaveBeenCalledTimes(1);
    expect(h2.close).not.toHaveBeenCalled();
    expect(engine.isRecording()).toBe(false);
  });

  it('handles recorder.state === inactive safely on stopRecording without calling recorder.stop()', async () => {
    const { instances } = installFakeMediaRecorder({
      supportedMimeTypes: new Set(['video/mp4']),
    });
    const sink = new StorageSinkManager({
      createObjectURL: () => 'blob:inactive-ok',
    });

    const engine = new RecorderEngine();
    await engine.startRecording(makeFakeStream(1080), 'clip-001.mp4', sink);
    const recorder = instances[0];
    recorder.emitData(new Blob(['saved-bytes']));
    recorder.state = 'inactive'; // e.g., tracks ended unexpectedly

    const result = await engine.stopRecording();
    expect(recorder.stopCalls).toBe(0);
    expect(result.sizeBytes).toBe('saved-bytes'.length);
    expect(result.downloadUrl).toBe('blob:inactive-ok');
    expect(engine.isRecording()).toBe(false);
  });

  it('rejects double-start, concurrent start, stop-when-idle, missing MediaRecorder, and aborts handle if start throws', async () => {
    const sink = new StorageSinkManager({
      createObjectURL: () => 'blob:test',
    });
    const engine = new RecorderEngine();

    // Stop when idle
    await expect(engine.stopRecording()).rejects.toThrow(
      /not currently recording/i,
    );

    // Missing MediaRecorder
    vi.stubGlobal('MediaRecorder', undefined);
    await expect(
      engine.startRecording(makeFakeStream(1080), 'clip-001.mp4', sink),
    ).rejects.toThrow(/MediaRecorder/i);

    // Concurrent double-start while openRecordingFile is pending
    installFakeMediaRecorder({ supportedMimeTypes: new Set(['video/mp4']) });
    const slowHandle: WritableRecordingHandle = {
      tier: 'blob',
      filename: 'clip-001.mp4',
      write: vi.fn(async () => {}),
      close: vi.fn(async () => ({ sizeBytes: 0 })),
      abort: vi.fn(async () => {}),
    };
    const slowSink = {
      openRecordingFile: vi.fn(async () => {
        await delay(20);
        return slowHandle;
      }),
    } as unknown as StorageSinkManager;

    const firstStart = engine.startRecording(
      makeFakeStream(1080),
      'clip-001.mp4',
      slowSink,
    );
    await expect(
      engine.startRecording(makeFakeStream(1080), 'clip-002.mp4', slowSink),
    ).rejects.toThrow(/already recording/i);
    await firstStart;

    // Second start while actively recording
    await expect(
      engine.startRecording(makeFakeStream(1080), 'clip-002.mp4', slowSink),
    ).rejects.toThrow(/already recording/i);
    await engine.stopRecording();

    // recorder.start() throws -> aborts opened handle and leaves engine idle
    installFakeMediaRecorder({
      supportedMimeTypes: new Set(['video/mp4']),
      throwOnStart: new Error('Codec init failed'),
    });
    const abortableHandle: WritableRecordingHandle = {
      tier: 'fs-access',
      filename: 'clip-003.mp4',
      write: vi.fn(async () => {}),
      close: vi.fn(async () => ({ sizeBytes: 0 })),
      abort: vi.fn(async () => {}),
    };
    const failStartSink = {
      openRecordingFile: vi.fn(async () => abortableHandle),
    } as unknown as StorageSinkManager;

    await expect(
      engine.startRecording(
        makeFakeStream(1080),
        'clip-003.mp4',
        failStartSink,
      ),
    ).rejects.toThrow('Codec init failed');
    expect(abortableHandle.abort).toHaveBeenCalledTimes(1);
    expect(engine.isRecording()).toBe(false);
  });
});
