import { describe, expect, it } from 'vitest';
import {
  clearDirectoryHandle,
  loadDirectoryHandle,
  saveDirectoryHandle,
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
  });

  it('round-trips a directory handle through the fake IndexedDB', async () => {
    const { factory } = createFakeIndexedDb();
    const handle = fakeHandle('Lectures');
    await expect(saveDirectoryHandle(handle, factory)).resolves.toBe(true);
    await expect(loadDirectoryHandle(factory)).resolves.toBe(handle);
    await expect(clearDirectoryHandle(factory)).resolves.toBe(true);
    await expect(loadDirectoryHandle(factory)).resolves.toBeNull();
  });
});
