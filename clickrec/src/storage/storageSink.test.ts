import { afterEach, describe, expect, it, vi } from 'vitest';
import { StorageSinkManager } from './storageSink';
import { WakeLockManager } from '../utils/wakeLock';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface MockWritableControl {
  writable: FileSystemWritableFileStream;
  writtenChunks: (Blob | string)[];
  writeMock: ReturnType<typeof vi.fn>;
  closeMock: ReturnType<typeof vi.fn>;
  abortMock: ReturnType<typeof vi.fn>;
}

function createMockWritable(options?: {
  onWrite?: (chunk: Blob | string, index: number) => Promise<void>;
  onClose?: () => Promise<void>;
}): MockWritableControl {
  const writtenChunks: (Blob | string)[] = [];
  let callIndex = 0;

  const writeMock = vi.fn(async (data: Blob | string) => {
    const idx = callIndex++;
    if (options?.onWrite) {
      await options.onWrite(data, idx);
    }
    writtenChunks.push(data);
  });

  const closeMock = vi.fn(async () => {
    if (options?.onClose) {
      await options.onClose();
    }
  });

  const abortMock = vi.fn(async () => {});

  const writable = {
    write: writeMock,
    close: closeMock,
    abort: abortMock,
  } as unknown as FileSystemWritableFileStream;

  return { writable, writtenChunks, writeMock, closeMock, abortMock };
}

function createMockDirectoryHandle(
  name: string,
  fileHandleFactory: (filename: string) => FileSystemFileHandle,
  removeEntry?: (filename: string) => Promise<void>,
): FileSystemDirectoryHandle {
  return {
    kind: 'directory',
    name,
    getFileHandle: vi.fn(async (filename: string) => fileHandleFactory(filename)),
    removeEntry: removeEntry ?? vi.fn(async () => {}),
  } as unknown as FileSystemDirectoryHandle;
}

describe('StorageSinkManager', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('Tier 1 (fs-access)', () => {
    it('picks directory via window.showDirectoryPicker, updates tier/name, and preserves previous dir on AbortError', async () => {
      const dirA = createMockDirectoryHandle('LecturesA', () => {
        const { writable } = createMockWritable();
        return {
          kind: 'file',
          name: 'clip.mp4',
          createWritable: vi.fn(async () => writable),
        } as unknown as FileSystemFileHandle;
      });

      const showDirectoryPicker = vi
        .fn()
        .mockResolvedValueOnce(dirA)
        .mockRejectedValueOnce(
          Object.assign(new Error('User cancelled'), { name: 'AbortError' }),
        );

      vi.stubGlobal('window', { showDirectoryPicker });
      vi.stubGlobal('navigator', {});

      const sink = new StorageSinkManager();
      expect(sink.isDirectoryPickerSupported()).toBe(true);
      expect(sink.getActiveTier()).toBe('blob');
      expect(sink.getDirectoryName()).toBeNull();

      const picked = await sink.pickDirectory();
      expect(picked).toBe('LecturesA');
      expect(showDirectoryPicker).toHaveBeenCalledWith({
        mode: 'readwrite',
        startIn: 'documents',
      });
      expect(sink.getActiveTier()).toBe('fs-access');
      expect(sink.getDirectoryName()).toBe('LecturesA');

      // Cancel second picker dialog -> returns null and keeps previous handle
      const cancelled = await sink.pickDirectory();
      expect(cancelled).toBeNull();
      expect(sink.getActiveTier()).toBe('fs-access');
      expect(sink.getDirectoryName()).toBe('LecturesA');

      sink.clearDirectory();
      expect(sink.getDirectoryName()).toBeNull();
      expect(sink.getActiveTier()).toBe('blob');
    });

    it('opens the picker at the currently granted folder when it is passed as startIn', async () => {
      const noFile = () => {
        throw new Error('no file access in this test');
      };
      const dirA = createMockDirectoryHandle('LecturesA', noFile);
      const dirB = createMockDirectoryHandle('LecturesB', noFile);
      const showDirectoryPicker = vi.fn().mockResolvedValue(dirB);
      vi.stubGlobal('window', { showDirectoryPicker });
      vi.stubGlobal('navigator', {});

      const sink = new StorageSinkManager();
      const picked = await sink.pickDirectory(dirA);
      expect(showDirectoryPicker).toHaveBeenCalledWith({
        mode: 'readwrite',
        startIn: dirA,
      });
      expect(picked).toBe('LecturesB');
      expect(sink.getDirectoryName()).toBe('LecturesB');
    });

    it('a cancelled pick after a folder was granted keeps that folder and reports no pick', async () => {
      // The App selects a folder for the session only when pickDirectory
      // returns a name; a cancel must therefore return null while the
      // previously granted folder stays active and unchanged, so the
      // caller can tell "nothing was chosen" apart from a pick.
      const dirA = createMockDirectoryHandle('LecturesA', () => {
        throw new Error('no file access in this test');
      });
      const showDirectoryPicker = vi
        .fn()
        .mockResolvedValueOnce(dirA)
        .mockRejectedValueOnce(
          Object.assign(new Error('User cancelled'), { name: 'AbortError' }),
        );
      vi.stubGlobal('window', { showDirectoryPicker });
      vi.stubGlobal('navigator', {});

      const sink = new StorageSinkManager();
      await expect(sink.pickDirectory()).resolves.toBe('LecturesA');
      await expect(sink.pickDirectory(dirA)).resolves.toBeNull();
      expect(sink.getDirectoryHandle()).toBe(dirA);
      expect(sink.getDirectoryName()).toBe('LecturesA');
    });

    it('returns null cleanly when showDirectoryPicker is unsupported and rethrows non-AbortError failures', async () => {
      vi.stubGlobal('window', {});
      const unsupportedSink = new StorageSinkManager();
      expect(unsupportedSink.isDirectoryPickerSupported()).toBe(false);
      await expect(unsupportedSink.pickDirectory()).resolves.toBeNull();

      const failingSink = new StorageSinkManager({
        showDirectoryPicker: async () => {
          throw new Error('Permission denied');
        },
      });
      await expect(failingSink.pickDirectory()).rejects.toThrow(
        'Permission denied',
      );
    });

    it('supports browseDirectory with pickerId and setActiveDirectory for subfolders', async () => {
      const noFile = () => {
        throw new Error('no file access');
      };
      const workspace = createMockDirectoryHandle('BestTake', noFile);
      const subfolder = createMockDirectoryHandle('CHE234-HW2', noFile);
      const showDirectoryPicker = vi.fn().mockResolvedValue(workspace);

      const sink = new StorageSinkManager({ showDirectoryPicker });
      const browsed = await sink.browseDirectory(null, 'besttake-homework');
      expect(browsed).toBe(workspace);
      expect(showDirectoryPicker).toHaveBeenCalledWith({
        id: 'besttake-homework',
        mode: 'readwrite',
        startIn: 'documents',
      });
      // browseDirectory alone does not adopt the root handle
      expect(sink.getDirectoryHandle()).toBeNull();

      sink.setActiveDirectory(subfolder);
      expect(sink.getDirectoryHandle()).toBe(subfolder);
      expect(sink.getDirectoryName()).toBe('CHE234-HW2');
      expect(sink.getActiveTier()).toBe('fs-access');
    });

    it('serializes concurrent writes strictly in order and drains queue before writable.close()', async () => {
      const timeline: string[] = [];
      const delays = [30, 10, 5];

      const { writable, closeMock, writeMock } = createMockWritable({
        onWrite: async (data, idx) => {
          const text = data instanceof Blob ? await data.text() : data;
          timeline.push(`start:${text}`);
          await delay(delays[idx] ?? 0);
          timeline.push(`end:${text}`);
        },
        onClose: async () => {
          timeline.push('close');
        },
      });

      const dir = createMockDirectoryHandle('Recordings', () => {
        return {
          kind: 'file',
          name: 'clip-001.mp4',
          createWritable: vi.fn(async () => writable),
        } as unknown as FileSystemFileHandle;
      });

      const sink = new StorageSinkManager({
        showDirectoryPicker: async () => dir,
      });
      await sink.pickDirectory();

      const handle = await sink.openRecordingFile('clip-001.mp4', 'video/mp4');
      expect(handle.tier).toBe('fs-access');

      // Fire 3 writes + 1 empty chunk without awaiting between them
      const w1 = handle.write(new Blob(['first']));
      const wEmpty = handle.write(new Blob([]));
      const w2 = handle.write(new Blob(['second']));
      const w3 = handle.write(new Blob(['third']));
      const closePromise = handle.close();

      await Promise.all([w1, wEmpty, w2, w3]);
      const result = await closePromise;

      expect(writeMock).toHaveBeenCalledTimes(3);
      expect(closeMock).toHaveBeenCalledTimes(1);
      expect(timeline).toEqual([
        'start:first',
        'end:first',
        'start:second',
        'end:second',
        'start:third',
        'end:third',
        'close',
      ]);
      expect(result).toEqual({
        sizeBytes: 'first'.length + 'second'.length + 'third'.length,
      });
    });

    it('latches write errors, aborts stream once to release OS lock, and rejects queued writes and close()', async () => {
      const { writable, writeMock, closeMock, abortMock } = createMockWritable({
        onWrite: async (_chunk, idx) => {
          await delay(10);
          if (idx === 0) {
            throw new Error('ENOSPC: no space left on device');
          }
        },
      });

      const dir = createMockDirectoryHandle('Recordings', () => {
        return {
          kind: 'file',
          name: 'clip-001.mp4',
          createWritable: vi.fn(async () => writable),
        } as unknown as FileSystemFileHandle;
      });

      const sink = new StorageSinkManager({
        showDirectoryPicker: async () => dir,
      });
      await sink.pickDirectory();

      const handle = await sink.openRecordingFile('clip-001.mp4', 'video/mp4');
      const p1 = handle.write(new Blob(['chunk-1']));
      const p2 = handle.write(new Blob(['chunk-2']));

      await expect(p1).rejects.toThrow('ENOSPC');
      await expect(p2).rejects.toThrow('ENOSPC');
      await expect(handle.write(new Blob(['chunk-3']))).rejects.toThrow(
        'ENOSPC',
      );
      await expect(handle.close()).rejects.toThrow('ENOSPC');

      expect(writeMock).toHaveBeenCalledTimes(1);
      expect(abortMock).toHaveBeenCalledTimes(1);
      expect(closeMock).not.toHaveBeenCalled();
    });

    it('writes small text files directly to Tier 1 folder and falls back to Blob URL on write error', async () => {
      const okControl = createMockWritable();
      const okDir = createMockDirectoryHandle('Lectures', () => {
        return {
          kind: 'file',
          name: 'session.clickcut.json',
          createWritable: vi.fn(async () => okControl.writable),
        } as unknown as FileSystemFileHandle;
      });

      const sink = new StorageSinkManager({
        showDirectoryPicker: async () => okDir,
        createObjectURL: () => 'blob:fallback-json',
      });
      await sink.pickDirectory();

      const okRes = await sink.writeSmallTextFile(
        'session.clickcut.json',
        '{"version":1}',
        'application/json',
      );
      expect(okRes).toEqual({ savedToDisk: true });
      expect(okControl.writtenChunks).toEqual(['{"version":1}']);
      expect(okControl.closeMock).toHaveBeenCalledTimes(1);

      // Now simulate Tier 1 disk failure -> aborts writable and returns Blob fallback
      const failControl = createMockWritable({
        onWrite: async () => {
          throw new Error('Read-only volume');
        },
      });
      const failDir = createMockDirectoryHandle('ReadOnlyLectures', () => {
        return {
          kind: 'file',
          name: 'session.clickcut.json',
          createWritable: vi.fn(async () => failControl.writable),
        } as unknown as FileSystemFileHandle;
      });

      const failSink = new StorageSinkManager({
        showDirectoryPicker: async () => failDir,
        createObjectURL: () => 'blob:recovered-json',
      });
      await failSink.pickDirectory();

      const fallbackRes = await failSink.writeSmallTextFile(
        'session.clickcut.json',
        '{"version":1}',
        'application/json',
      );
      expect(failControl.abortMock).toHaveBeenCalledTimes(1);
      expect(fallbackRes).toEqual({
        downloadUrl: 'blob:recovered-json',
        savedToDisk: false,
      });
    });
  });

  describe('Tier 2 (opfs)', () => {
    it('streams chunks to OPFS via navigator.storage.getDirectory() and returns opfsPath + downloadUrl', async () => {
      const chunks: Blob[] = [];
      const { writable, closeMock } = createMockWritable({
        onWrite: async (data) => {
          if (data instanceof Blob) {
            chunks.push(data);
          }
        },
      });

      const opfsFileHandle = {
        kind: 'file',
        name: 'clip-001.mp4',
        createWritable: vi.fn(async () => writable),
        getFile: vi.fn(async () => new Blob(chunks, { type: 'video/mp4' })),
      } as unknown as FileSystemFileHandle;

      const opfsRoot = createMockDirectoryHandle('opfs-root', () => opfsFileHandle);
      vi.stubGlobal('navigator', {
        storage: {
          getDirectory: vi.fn(async () => opfsRoot),
        },
      });

      const createdBlobs: Blob[] = [];
      const sink = new StorageSinkManager({
        createObjectURL: (blob) => {
          createdBlobs.push(blob);
          return 'blob:opfs-download';
        },
      });

      expect(sink.getActiveTier()).toBe('opfs');
      const handle = await sink.openRecordingFile('clip-001.mp4', 'video/mp4');
      expect(handle.tier).toBe('opfs');

      await handle.write(new Blob(['part-a']));
      await handle.write(new Blob(['part-b']));
      const result = await handle.close();

      expect(closeMock).toHaveBeenCalledTimes(1);
      expect(result).toEqual({
        sizeBytes: 'part-a'.length + 'part-b'.length,
        downloadUrl: 'blob:opfs-download',
        opfsPath: 'clip-001.mp4',
      });
      expect(await createdBlobs[0].text()).toBe('part-apart-b');

      // writeSmallTextFile in OPFS returns downloadUrl with savedToDisk: false
      const jsonControl = createMockWritable();
      const opfsRootForJson = createMockDirectoryHandle('opfs-root', () => ({
        kind: 'file',
        name: 'clip-001.clickcut.json',
        createWritable: vi.fn(async () => jsonControl.writable),
      }) as unknown as FileSystemFileHandle);
      const jsonSink = new StorageSinkManager({
        getOpfsDirectory: async () => opfsRootForJson,
        createObjectURL: () => 'blob:opfs-json',
      });
      const jsonRes = await jsonSink.writeSmallTextFile(
        'clip-001.clickcut.json',
        '{"version":1}',
        'application/json',
      );
      expect(jsonControl.writtenChunks).toEqual(['{"version":1}']);
      expect(jsonRes).toEqual({
        downloadUrl: 'blob:opfs-json',
        savedToDisk: false,
      });
    });

    it('detects Safari missing createWritable on OPFS handle, updates getActiveTier() to blob, and falls back cleanly', async () => {
      const removeEntry = vi.fn(async () => {});
      const safariFileHandle = {
        kind: 'file',
        name: 'clip-001.mp4',
        // createWritable intentionally missing (Safari WebKit behavior)
        getFile: vi.fn(async () => new Blob()),
      } as unknown as FileSystemFileHandle;

      const opfsRoot = createMockDirectoryHandle(
        'safari-opfs',
        () => safariFileHandle,
        removeEntry,
      );

      const sink = new StorageSinkManager({
        getOpfsDirectory: async () => opfsRoot,
        createObjectURL: () => 'blob:safari-fallback',
      });

      expect(sink.getActiveTier()).toBe('opfs');

      const handle = await sink.openRecordingFile('clip-001.mp4', 'video/mp4');
      expect(handle.tier).toBe('blob');
      expect(sink.getActiveTier()).toBe('blob');
      expect(removeEntry).toHaveBeenCalledWith('clip-001.mp4');

      await handle.write(new Blob(['safari-video']));
      const closed = await handle.close();
      expect(closed).toEqual({
        sizeBytes: 'safari-video'.length,
        downloadUrl: 'blob:safari-fallback',
      });
    });

    it('falls back to Tier 3 blob and updates active tier when OPFS throws SecurityError', async () => {
      const sink = new StorageSinkManager({
        getOpfsDirectory: async () => {
          throw Object.assign(new Error('Private browsing OPFS blocked'), {
            name: 'SecurityError',
          });
        },
        createObjectURL: () => 'blob:private-mode',
      });

      expect(sink.getActiveTier()).toBe('opfs');
      const handle = await sink.openRecordingFile('clip-001.webm', 'video/webm');
      expect(handle.tier).toBe('blob');
      expect(sink.getActiveTier()).toBe('blob');

      await handle.write(new Blob(['bytes']));
      const res = await handle.close();
      expect(res).toEqual({
        sizeBytes: 5,
        downloadUrl: 'blob:private-mode',
      });
    });
  });

  describe('Tier 3 (blob)', () => {
    it('accumulates chunks, skips empty chunks, builds Blob URL on close, and handles abort & small text files', async () => {
      vi.stubGlobal('window', {});
      vi.stubGlobal('navigator', {});

      const createdBlobs: Blob[] = [];
      const sink = new StorageSinkManager({
        createObjectURL: (blob) => {
          createdBlobs.push(blob);
          return `blob:mem-${createdBlobs.length}`;
        },
      });

      expect(sink.getActiveTier()).toBe('blob');

      const handle = await sink.openRecordingFile('clip-001.webm', 'video/webm');
      expect(handle.tier).toBe('blob');

      await handle.write(new Blob([]));
      await handle.write(new Blob(['hello ']));
      await handle.write(new Blob(['world']));
      const res = await handle.close();

      expect(res).toEqual({
        sizeBytes: 11,
        downloadUrl: 'blob:mem-1',
      });
      expect(createdBlobs[0].type).toBe('video/webm');
      expect(await createdBlobs[0].text()).toBe('hello world');

      // Writing/closing after close rejects
      await expect(handle.write(new Blob(['late']))).rejects.toThrow(/closed/i);
      await expect(handle.close()).rejects.toThrow(/closed/i);

      // Abort clears chunks and rejects subsequent operations
      const abortedHandle = await sink.openRecordingFile(
        'clip-002.webm',
        'video/webm',
      );
      await abortedHandle.write(new Blob(['discard']));
      await abortedHandle.abort();
      await expect(abortedHandle.write(new Blob(['more']))).rejects.toThrow(
        /closed/i,
      );
      await expect(abortedHandle.close()).rejects.toThrow(/closed|aborted/i);

      // writeSmallTextFile produces Blob URL with savedToDisk: false
      const textRes = await sink.writeSmallTextFile(
        'clip-001.clickcut.json',
        '{"hello":"world"}',
        'application/json',
      );
      expect(textRes).toEqual({
        downloadUrl: 'blob:mem-2',
        savedToDisk: false,
      });
      expect(createdBlobs[1].type).toBe('application/json');
      expect(await createdBlobs[1].text()).toBe('{"hello":"world"}');
    });
  });
});

interface MockSentinel {
  sentinel: WakeLockSentinel;
  releaseMock: ReturnType<typeof vi.fn>;
  triggerBrowserRelease: () => void;
}

function createMockSentinel(options?: {
  throwOnRelease?: boolean;
}): MockSentinel {
  const target = new EventTarget();
  let released = false;

  const releaseMock = vi.fn(async () => {
    if (options?.throwOnRelease) {
      throw new Error('Already released');
    }
    released = true;
    target.dispatchEvent(new Event('release'));
  });

  const sentinel = {
    type: 'screen' as WakeLockType,
    get released() {
      return released;
    },
    release: releaseMock,
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    dispatchEvent: target.dispatchEvent.bind(target),
  } as unknown as WakeLockSentinel;

  return {
    sentinel,
    releaseMock,
    triggerBrowserRelease: () => {
      released = true;
      target.dispatchEvent(new Event('release'));
    },
  };
}

function createMockDocument(initialState: DocumentVisibilityState = 'visible') {
  const target = new EventTarget();
  let visibilityState: DocumentVisibilityState = initialState;
  const addSpy = vi.fn(
    (type: string, listener: EventListenerOrEventListenerObject) => {
      target.addEventListener(type, listener);
    },
  );
  const removeSpy = vi.fn(
    (type: string, listener: EventListenerOrEventListenerObject) => {
      target.removeEventListener(type, listener);
    },
  );

  const doc = {
    get visibilityState() {
      return visibilityState;
    },
    addEventListener: addSpy,
    removeEventListener: removeSpy,
    setVisibility(next: DocumentVisibilityState) {
      visibilityState = next;
      target.dispatchEvent(new Event('visibilitychange'));
    },
  };

  return { doc, addSpy, removeSpy };
}

describe('WakeLockManager', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('acts as a graceful no-op when navigator.wakeLock is unsupported', async () => {
    vi.stubGlobal('navigator', {});
    const { doc, addSpy } = createMockDocument('visible');
    vi.stubGlobal('document', doc);

    const manager = new WakeLockManager();
    expect(manager.isSupported()).toBe(false);
    expect(manager.isActive()).toBe(false);
    await expect(manager.acquire()).resolves.toBe(false);
    expect(manager.isActive()).toBe(false);
    expect(addSpy).not.toHaveBeenCalled();
    await expect(manager.release()).resolves.toBeUndefined();
  });

  it('acquires, re-acquires on visibilitychange, ignores hidden transitions, and cleans up listener on release', async () => {
    const first = createMockSentinel();
    const second = createMockSentinel();
    const requestMock = vi
      .fn()
      .mockResolvedValueOnce(first.sentinel)
      .mockResolvedValueOnce(second.sentinel);

    vi.stubGlobal('navigator', {
      wakeLock: { request: requestMock },
    });
    const { doc, addSpy, removeSpy } = createMockDocument('visible');
    vi.stubGlobal('document', doc);

    const manager = new WakeLockManager();
    expect(manager.isSupported()).toBe(true);

    // Acquire once; second acquire while active does not request duplicate sentinel
    await expect(manager.acquire()).resolves.toBe(true);
    await expect(manager.acquire()).resolves.toBe(true);
    expect(requestMock).toHaveBeenCalledTimes(1);
    expect(requestMock).toHaveBeenCalledWith('screen');
    expect(addSpy).toHaveBeenCalledTimes(1);
    expect(manager.isActive()).toBe(true);

    // Tab hidden -> browser releases sentinel
    doc.setVisibility('hidden');
    first.triggerBrowserRelease();
    expect(manager.isActive()).toBe(false);
    expect(requestMock).toHaveBeenCalledTimes(1);

    // Tab visible again -> auto re-acquires
    doc.setVisibility('visible');
    await delay(10);
    expect(requestMock).toHaveBeenCalledTimes(2);
    expect(manager.isActive()).toBe(true);

    // Release -> releases sentinel and detaches visibilitychange listener
    await manager.release();
    expect(second.releaseMock).toHaveBeenCalledTimes(1);
    expect(removeSpy).toHaveBeenCalledTimes(1);
    expect(manager.isActive()).toBe(false);

    // Subsequent visibility changes do not re-acquire after release()
    doc.setVisibility('hidden');
    doc.setVisibility('visible');
    await delay(10);
    expect(requestMock).toHaveBeenCalledTimes(2);
    expect(manager.isActive()).toBe(false);
  });

  it('guards against stale sentinel release events clearing a freshly re-acquired sentinel', async () => {
    const listenersA: (() => void)[] = [];
    let releasedA = false;
    const sentinelA = {
      type: 'screen' as WakeLockType,
      get released() {
        return releasedA;
      },
      release: vi.fn(async () => {
        releasedA = true;
      }),
      addEventListener: (_type: string, cb: () => void) => {
        listenersA.push(cb);
      },
    } as unknown as WakeLockSentinel;

    const sentinelB = createMockSentinel();
    const requestMock = vi
      .fn()
      .mockResolvedValueOnce(sentinelA)
      .mockResolvedValueOnce(sentinelB.sentinel);

    vi.stubGlobal('navigator', {
      wakeLock: { request: requestMock },
    });
    const { doc } = createMockDocument('visible');
    vi.stubGlobal('document', doc);

    const manager = new WakeLockManager();
    await manager.acquire();
    expect(manager.isActive()).toBe(true);

    // Simulate sentinelA marked released before its 'release' callback fires
    releasedA = true;
    doc.setVisibility('visible');
    await delay(10);
    expect(requestMock).toHaveBeenCalledTimes(2);
    expect(manager.isActive()).toBe(true);

    // Now sentinelA's delayed 'release' event finally fires -> must NOT clear sentinelB!
    for (const cb of listenersA) {
      cb();
    }
    expect(manager.isActive()).toBe(true);

    await manager.release();
    expect(sentinelB.releaseMock).toHaveBeenCalledTimes(1);
  });

  it('releases late-resolving sentinel if release() is called mid-acquire and swallows sentinel.release errors', async () => {
    const late = createMockSentinel();
    let resolveRequest!: (s: WakeLockSentinel) => void;
    const requestMock = vi.fn(
      () =>
        new Promise<WakeLockSentinel>((resolve) => {
          resolveRequest = resolve;
        }),
    );

    vi.stubGlobal('navigator', {
      wakeLock: { request: requestMock },
    });
    const { doc } = createMockDocument('visible');
    vi.stubGlobal('document', doc);

    const manager = new WakeLockManager();
    const acquirePromise = manager.acquire();
    await manager.release();

    resolveRequest(late.sentinel);
    await expect(acquirePromise).resolves.toBe(false);
    expect(late.releaseMock).toHaveBeenCalledTimes(1);
    expect(manager.isActive()).toBe(false);

    // Re-acquire with a sentinel whose release() throws -> release() still resolves cleanly
    const throwingSentinel = createMockSentinel({ throwOnRelease: true });
    requestMock.mockResolvedValueOnce(throwingSentinel.sentinel);
    await expect(manager.acquire()).resolves.toBe(true);
    await expect(manager.release()).resolves.toBeUndefined();
    expect(manager.isActive()).toBe(false);
  });
});

describe('StorageSinkManager directory restore (IndexedDB-persisted handle)', () => {
  function handleWithPermission(
    name: string,
    queryResult: 'granted' | 'prompt' | 'denied',
    requestResult: 'granted' | 'prompt' | 'denied',
  ): FileSystemDirectoryHandle {
    return {
      kind: 'directory',
      name,
      queryPermission: vi.fn(async () => queryResult),
      requestPermission: vi.fn(async () => requestResult),
    } as unknown as FileSystemDirectoryHandle;
  }

  it('adopts a restored handle immediately when permission is granted', async () => {
    const sink = new StorageSinkManager({});
    const handle = handleWithPermission('Lectures', 'granted', 'granted');
    await expect(sink.adoptStoredDirectory(handle)).resolves.toBe('granted');
    expect(sink.getDirectoryHandle()).toBe(handle);
    expect(sink.getActiveTier()).toBe('fs-access');
    expect(sink.getPendingDirectoryName()).toBeNull();
  });

  it('holds a restored handle as pending on prompt, then activates on request', async () => {
    const sink = new StorageSinkManager({});
    const handle = handleWithPermission('Lectures', 'prompt', 'granted');
    await expect(sink.adoptStoredDirectory(handle)).resolves.toBe('prompt');
    expect(sink.getDirectoryHandle()).toBeNull();
    expect(sink.getPendingDirectoryName()).toBe('Lectures');
    await expect(sink.requestPendingDirectoryPermission()).resolves.toBe(true);
    expect(sink.getDirectoryHandle()).toBe(handle);
    expect(sink.getPendingDirectoryName()).toBeNull();
  });

  it('keeps the handle pending when permission is denied', async () => {
    const sink = new StorageSinkManager({});
    const handle = handleWithPermission('Lectures', 'prompt', 'denied');
    await expect(sink.adoptStoredDirectory(handle, true)).resolves.toBe('denied');
    expect(sink.getDirectoryHandle()).toBeNull();
    expect(sink.getPendingDirectoryName()).toBe('Lectures');
  });

  describe('duration repair on close (fs-access)', () => {
    function mp4HeaderWithZeroDuration(): Uint8Array {
      // ftyp + moov{mvhd v1, timescale 1000, duration 0} + mdat stub.
      const content = new Uint8Array(112);
      const cview = new DataView(content.buffer);
      content[0] = 1;
      cview.setUint32(20, 1000, false);
      cview.setBigUint64(24, 0n, false);
      const mvhd = new Uint8Array(8 + content.length);
      new DataView(mvhd.buffer).setUint32(0, mvhd.length, false);
      mvhd.set([0x6d, 0x76, 0x68, 0x64], 4); // 'mvhd'
      mvhd.set(content, 8);
      const moov = new Uint8Array(8 + mvhd.length);
      new DataView(moov.buffer).setUint32(0, moov.length, false);
      moov.set([0x6d, 0x6f, 0x6f, 0x76], 4); // 'moov'
      moov.set(mvhd, 8);
      const ftyp = new Uint8Array(24);
      new DataView(ftyp.buffer).setUint32(0, ftyp.length, false);
      ftyp.set([0x66, 0x74, 0x79, 0x70], 4); // 'ftyp'
      const out = new Uint8Array(ftyp.length + moov.length + 16);
      out.set(ftyp, 0);
      out.set(moov, ftyp.length);
      return out;
    }

    it('seek-writes the true duration into the finished MP4 header', async () => {
      const header = mp4HeaderWithZeroDuration();
      let store = new Uint8Array(0);

      const makeWritable = (keepExistingData: boolean) => {
        if (!keepExistingData) store = new Uint8Array(0);
        let position = keepExistingData ? store.length : 0;
        if (!keepExistingData) position = 0;
        return {
          write: vi.fn(async (data: Blob | Uint8Array) => {
            const bytes =
              data instanceof Blob
                ? new Uint8Array(await data.arrayBuffer())
                : data;
            const needed = position + bytes.length;
            if (needed > store.length) {
              const grown = new Uint8Array(needed);
              grown.set(store, 0);
              store = grown;
            }
            store.set(bytes, position);
            position = needed;
          }),
          seek: vi.fn(async (offset: number) => {
            position = offset;
          }),
          close: vi.fn(async () => {}),
          abort: vi.fn(async () => {}),
        } as unknown as FileSystemWritableFileStream;
      };

      const fileHandle = {
        kind: 'file',
        name: 'clip-001.mp4',
        createWritable: vi.fn(
          async (options?: { keepExistingData?: boolean }) =>
            makeWritable(options?.keepExistingData === true),
        ),
        getFile: vi.fn(
          async () => new File([store.slice().buffer as ArrayBuffer], 'clip-001.mp4'),
        ),
      } as unknown as FileSystemFileHandle;

      const dirHandle = createMockDirectoryHandle('Lectures', () => fileHandle);
      vi.stubGlobal('window', {
        showDirectoryPicker: vi.fn(async () => dirHandle),
      });
      vi.stubGlobal('navigator', {});

      const sink = new StorageSinkManager();
      await sink.pickDirectory();
      const handle = await sink.openRecordingFile('clip-001.mp4', 'video/mp4');
      await handle.write(new Blob([header.slice().buffer as ArrayBuffer]));
      handle.setDurationHint?.('video/mp4;codecs=avc1', 3612);
      const closed = await handle.close();

      expect(closed.sizeBytes).toBe(header.length);
      // mvhd content starts after ftyp(24) + moov header(8) + mvhd header(8);
      // v1 duration (u64) is at content offset 24.
      const durationOffset = 24 + 8 + 8 + 24;
      const view = new DataView(store.buffer, store.byteOffset, store.byteLength);
      expect(Number(view.getBigUint64(durationOffset, false))).toBe(3612);
    });

    it('skips container duration repair when skipDurationPatch is set', async () => {
      const header = mp4HeaderWithZeroDuration();
      let store = new Uint8Array(0);
      const openWritable = vi.fn(async (keepExistingData?: boolean) => {
        if (!keepExistingData) store = new Uint8Array(0);
        let position = 0;
        return {
          write: vi.fn(async (data: Blob | Uint8Array) => {
            const bytes =
              data instanceof Blob ? new Uint8Array(await data.arrayBuffer()) : data;
            const grown = new Uint8Array(Math.max(store.length, position + bytes.length));
            grown.set(store, 0);
            grown.set(bytes, position);
            store = grown;
            position += bytes.length;
          }),
          seek: vi.fn(),
          close: vi.fn(async () => {}),
          abort: vi.fn(async () => {}),
        } as unknown as FileSystemWritableFileStream;
      });
      const fileHandle = {
        kind: 'file',
        name: 'partial.webm',
        createWritable: vi.fn(async (opts?: { keepExistingData?: boolean }) =>
          openWritable(opts?.keepExistingData),
        ),
        getFile: vi.fn(async () => new File([store.slice().buffer as ArrayBuffer], 'partial.webm')),
      } as unknown as FileSystemFileHandle;
      const dirHandle = createMockDirectoryHandle('Lectures', () => fileHandle);
      const sink = new StorageSinkManager({
        showDirectoryPicker: vi.fn(async () => dirHandle),
      });
      await sink.pickDirectory();
      const handle = await sink.openRecordingFile('partial.webm', 'video/webm', {
        skipDurationPatch: true,
      });
      await handle.write(new Blob([header.slice().buffer as ArrayBuffer]));
      handle.setDurationHint?.('video/mp4;codecs=avc1', 3612);
      await handle.close();
      expect(openWritable).toHaveBeenCalledTimes(1);
    });

    it('clears prior directoryHandle on non-granted adoption, removes 0-byte aborted files, and keeps OPFS across transient quota errors', async () => {
      const granted = handleWithPermission('OldDir', 'granted', 'granted');
      const denied = handleWithPermission('OldDir', 'prompt', 'denied');
      const removeEntry = vi.fn(async () => {});
      const emptyFileHandle = {
        kind: 'file',
        name: 'empty.mp4',
        createWritable: vi.fn(async () => ({
          write: vi.fn(async () => {}),
          close: vi.fn(async () => {}),
          abort: vi.fn(async () => {}),
        })),
        getFile: vi.fn(async () => new File([], 'empty.mp4')),
      } as unknown as FileSystemFileHandle;
      const dirWithRemove = {
        ...createMockDirectoryHandle('Dir', () => emptyFileHandle),
        removeEntry,
      } as unknown as FileSystemDirectoryHandle;

      const sink = new StorageSinkManager({
        showDirectoryPicker: vi.fn(async () => dirWithRemove),
      });
      await sink.pickDirectory();
      const rec = await sink.openRecordingFile('empty.mp4', 'video/mp4');
      await rec.abort();
      expect(removeEntry).toHaveBeenCalledWith('empty.mp4');

      await sink.adoptStoredDirectory(granted);
      expect(sink.getDirectoryHandle()).toBe(granted);
      await sink.adoptStoredDirectory(denied, true);
      expect(sink.getDirectoryHandle()).toBeNull();

      const quotaErr = Object.assign(new Error('Disk full'), { name: 'QuotaExceededError' });
      const opfsRoot = createMockDirectoryHandle('opfs', () => ({
        kind: 'file',
        name: 'take.mp4',
        createWritable: vi.fn(async () => {
          throw quotaErr;
        }),
        getFile: vi.fn(async () => new File([], 'take.mp4')),
      }) as unknown as FileSystemFileHandle);
      (opfsRoot as unknown as { removeEntry: ReturnType<typeof vi.fn> }).removeEntry = vi.fn(
        async () => {},
      );
      const opfsSink = new StorageSinkManager({
        getOpfsDirectory: async () => opfsRoot,
      });
      const fallback = await opfsSink.openRecordingFile('take.mp4', 'video/mp4');
      expect(fallback.tier).toBe('blob');
      expect(opfsSink.getActiveTier()).toBe('opfs');
    });
  });
});
