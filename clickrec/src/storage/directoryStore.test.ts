import { describe, expect, it } from 'vitest';
import {
  clearDirectoryHandle,
  clearWorkspaceHandle,
  loadDirectoryHandle,
  loadWorkspaceHandle,
  saveDirectoryHandle,
  saveWorkspaceHandle,
} from './directoryStore';

/** Minimal in-memory IndexedDB fake covering only what directoryStore uses. */
function createFakeIndexedDb() {
  const data = new Map<string, unknown>();
  const storeNames = new Set<string>();

  class FakeRequest<T> {
    result!: T;
    error: DOMException | null = null;
    onsuccess: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onupgradeneeded: (() => void) | null = null;

    succeed(value: T): void {
      this.result = value;
      queueMicrotask(() => this.onsuccess?.());
    }
  }

  const fakeStore = {
    put(value: unknown, key: string) {
      const req = new FakeRequest<undefined>();
      data.set(key, value);
      req.succeed(undefined);
      return req;
    },
    get(key: string) {
      const req = new FakeRequest<unknown>();
      req.succeed(data.get(key));
      return req;
    },
    delete(key: string) {
      const req = new FakeRequest<undefined>();
      data.delete(key);
      req.succeed(undefined);
      return req;
    },
  };

  const fakeDb = {
    objectStoreNames: { contains: (name: string) => storeNames.has(name) },
    createObjectStore(name: string) {
      storeNames.add(name);
      return fakeStore;
    },
    transaction() {
      return {
        objectStore: () => fakeStore,
        error: null,
        onerror: null,
      };
    },
    close() {},
  };

  const factory = {
    open() {
      const req = new FakeRequest<unknown>();
      queueMicrotask(() => {
        if (!storeNames.has('settings')) {
          req.result = fakeDb;
          req.onupgradeneeded?.();
        }
        req.succeed(fakeDb as unknown as undefined);
      });
      // openDb sets handlers synchronously after open() returns; our microtask
      // above was queued first, so defer once more to let handlers attach.
      return req;
    },
  };

  return { factory: factory as unknown as IDBFactory, data };
}

function fakeHandle(name: string): FileSystemDirectoryHandle {
  return { kind: 'directory', name } as unknown as FileSystemDirectoryHandle;
}

describe('directoryStore', () => {
  it('returns false/null when IndexedDB is unavailable', async () => {
    await expect(saveDirectoryHandle(fakeHandle('X'), null)).resolves.toBe(false);
    await expect(loadDirectoryHandle(null)).resolves.toBeNull();
    await expect(clearDirectoryHandle(null)).resolves.toBe(false);
    await expect(saveWorkspaceHandle(fakeHandle('W'), null)).resolves.toBe(false);
    await expect(loadWorkspaceHandle(null)).resolves.toBeNull();
    await expect(clearWorkspaceHandle(null)).resolves.toBe(false);
  });

  it('round-trips a directory handle through the fake IndexedDB', async () => {
    const { factory } = createFakeIndexedDb();
    const handle = fakeHandle('Lectures');
    await expect(saveDirectoryHandle(handle, factory)).resolves.toBe(true);
    await expect(loadDirectoryHandle(factory)).resolves.toBe(handle);
    await expect(clearDirectoryHandle(factory)).resolves.toBe(true);
    await expect(loadDirectoryHandle(factory)).resolves.toBeNull();
  });

  it('round-trips the workspace handle independently from the directory handle', async () => {
    const { factory } = createFakeIndexedDb();
    const workspace = fakeHandle('BestTake');
    const hw = fakeHandle('HW1');
    await expect(saveWorkspaceHandle(workspace, factory)).resolves.toBe(true);
    await expect(saveDirectoryHandle(hw, factory)).resolves.toBe(true);
    await expect(loadWorkspaceHandle(factory)).resolves.toBe(workspace);
    await expect(loadDirectoryHandle(factory)).resolves.toBe(hw);
    await expect(clearWorkspaceHandle(factory)).resolves.toBe(true);
    await expect(loadWorkspaceHandle(factory)).resolves.toBeNull();
    await expect(loadDirectoryHandle(factory)).resolves.toBe(hw);
  });

  it('waits for tx.oncomplete on readwrite and rejects on tx.onabort', async () => {
    let committed = false;
    let triggerAbort = false;
    const factory = {
      open() {
        const req = {
          result: {
            objectStoreNames: { contains: () => true },
            close() {},
            transaction() {
              const tx: {
                objectStore: () => unknown;
                error: DOMException | null;
                onerror: (() => void) | null;
                oncomplete: (() => void) | null;
                onabort: (() => void) | null;
              } = {
                error: new DOMException('Transaction aborted', 'AbortError'),
                onerror: null,
                oncomplete: null,
                onabort: null,
                objectStore: () => ({
                  put() {
                    const putReq = {
                      result: undefined,
                      error: null,
                      onsuccess: null as (() => void) | null,
                      onerror: null as (() => void) | null,
                    };
                    queueMicrotask(() => {
                      putReq.onsuccess?.();
                      setTimeout(() => {
                        if (triggerAbort) {
                          tx.onabort?.();
                        } else {
                          committed = true;
                          tx.oncomplete?.();
                        }
                      }, 0);
                    });
                    return putReq;
                  },
                }),
              };
              return tx;
            },
          },
          onsuccess: null as (() => void) | null,
          onerror: null,
          onupgradeneeded: null,
        };
        queueMicrotask(() => req.onsuccess?.());
        return req;
      },
    } as unknown as IDBFactory;

    await expect(saveDirectoryHandle(fakeHandle('Homework'), factory)).resolves.toBe(true);
    expect(committed).toBe(true);

    triggerAbort = true;
    await expect(saveDirectoryHandle(fakeHandle('Homework'), factory)).rejects.toThrow(/abort/i);
  });
});
