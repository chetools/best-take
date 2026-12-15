import { describe, expect, it, vi } from 'vitest';
import { RecorderEngine } from './recorderEngine';
import type { StorageSinkManager } from '../storage/storageSink';
import type { WritableRecordingHandle } from '../types/clickrec';

/**
 * The combined app's write-failure rule: the first failed chunk write
 * must surface immediately through `onWriteError`, so the app can stop
 * recording with a visible error instead of recording to nowhere until
 * the student presses Stop.
 */

class FakeMediaRecorder extends EventTarget {
  static isTypeSupported = vi.fn(() => true);
  state: RecordingState = 'inactive';
  mimeType = 'video/webm';
  ondataavailable: ((ev: BlobEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onstop: (() => void) | null = null;

  constructor(
    readonly stream: MediaStream,
    options?: MediaRecorderOptions,
  ) {
    super();
    if (options?.mimeType) this.mimeType = options.mimeType;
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

const instances: FakeMediaRecorder[] = [];

function makeFailingSink(error: Error) {
  const handle: WritableRecordingHandle = {
    tier: 'fs-access',
    filename: 'take.partial.webm',
    write: vi.fn(async () => {
      throw error;
    }),
    close: vi.fn(async () => ({ sizeBytes: 0 })),
    abort: vi.fn(async () => {}),
  };
  return {
    openRecordingFile: vi.fn(async () => handle),
  } as unknown as StorageSinkManager;
}

describe('RecorderEngine write failure', () => {
  it('invokes onWriteError exactly once, with the write error, as soon as a chunk write fails', async () => {
    vi.stubGlobal('MediaRecorder', FakeMediaRecorder);
    instances.length = 0;
    const diskFull = new Error('No space left on device');
    const onWriteError = vi.fn();
    const engine = new RecorderEngine();
    const stream = { getVideoTracks: () => [] } as unknown as MediaStream;

    await engine.startRecording(stream, 'take.partial.webm', makeFailingSink(diskFull), {
      mime: { mimeType: 'video/webm', extension: 'webm', codecLabel: 'WebM' },
      onWriteError,
    });

    const recorder = instances[0];
    const chunk = { data: new Blob(['x']) } as BlobEvent;
    recorder.ondataavailable?.(chunk);
    recorder.ondataavailable?.(chunk);
    // Let the rejected write promises settle.
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(onWriteError).toHaveBeenCalledTimes(1);
    expect(onWriteError).toHaveBeenCalledWith(diskFull);
    vi.unstubAllGlobals();
  });
});
