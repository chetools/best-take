/**
 * Persists the user's chosen recordings folder (a FileSystemDirectoryHandle)
 * in IndexedDB so the choice survives page reloads.
 *
 * File System Access handles are structured-cloneable and can be stored in
 * IndexedDB. Permission is NOT persisted with the handle: after a reload the
 * caller must check `queryPermission` and, when it reports `prompt`,
 * re-request it from a user gesture via `requestPermission`.
 */

export const DIRECTORY_DB_NAME = 'clickrec-storage';
export const DIRECTORY_STORE_NAME = 'settings';
export const DIRECTORY_HANDLE_KEY = 'recordings-directory';
export const WORKSPACE_HANDLE_KEY = 'workspace-directory';

type IdbFactory = Pick<IDBFactory, 'open'>;

function defaultFactory(): IdbFactory | null {
  if (typeof indexedDB !== 'undefined') return indexedDB;
  return null;
}

function openDb(factory: IdbFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = factory.open(DIRECTORY_DB_NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(DIRECTORY_STORE_NAME)) {
        db.createObjectStore(DIRECTORY_STORE_NAME);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB open failed.'));
  });
}

function runRequest<T>(
  db: IDBDatabase,
  mode: IDBTransactionMode,
  action: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DIRECTORY_STORE_NAME, mode);
    const request = action(tx.objectStore(DIRECTORY_STORE_NAME));
    const waitForCommit = mode === 'readwrite' && 'oncomplete' in tx;
    let result!: T;
    let settled = false;
    const fail = (fallback: string, err?: DOMException | null) => {
      if (settled) return;
      settled = true;
      reject(err ?? new Error(fallback));
    };
    request.onsuccess = () => {
      result = request.result;
      if (!waitForCommit && !settled) {
        settled = true;
        resolve(result);
      }
    };
    request.onerror = () => fail('IndexedDB request failed.', request.error);
    if (waitForCommit) {
      tx.oncomplete = () => {
        if (settled) return;
        settled = true;
        resolve(result);
      };
    }
    tx.onabort = () => fail('IndexedDB transaction aborted.', tx.error);
    tx.onerror = () => fail('IndexedDB transaction failed.', tx.error);
  });
}

async function saveHandleByKey(
  key: string,
  handle: FileSystemDirectoryHandle,
  factory: IdbFactory | null = defaultFactory(),
): Promise<boolean> {
  if (!factory) return false;
  const db = await openDb(factory);
  try {
    await runRequest(db, 'readwrite', (store) => store.put(handle, key));
    return true;
  } finally {
    db.close();
  }
}

async function loadHandleByKey(
  key: string,
  factory: IdbFactory | null = defaultFactory(),
): Promise<FileSystemDirectoryHandle | null> {
  if (!factory) return null;
  const db = await openDb(factory);
  try {
    const result = await runRequest<FileSystemDirectoryHandle | undefined>(
      db,
      'readonly',
      (store) => store.get(key) as IDBRequest<FileSystemDirectoryHandle | undefined>,
    );
    return result ?? null;
  } finally {
    db.close();
  }
}

async function clearHandleByKey(
  key: string,
  factory: IdbFactory | null = defaultFactory(),
): Promise<boolean> {
  if (!factory) return false;
  const db = await openDb(factory);
  try {
    await runRequest(db, 'readwrite', (store) => store.delete(key));
    return true;
  } finally {
    db.close();
  }
}

/** Saves the chosen directory handle. Resolves false when IndexedDB is unavailable. */
export function saveDirectoryHandle(
  handle: FileSystemDirectoryHandle,
  factory: IdbFactory | null = defaultFactory(),
): Promise<boolean> {
  return saveHandleByKey(DIRECTORY_HANDLE_KEY, handle, factory);
}

/** Loads the previously chosen directory handle, or null when none was saved. */
export function loadDirectoryHandle(
  factory: IdbFactory | null = defaultFactory(),
): Promise<FileSystemDirectoryHandle | null> {
  return loadHandleByKey(DIRECTORY_HANDLE_KEY, factory);
}

/** Removes any saved directory handle. */
export function clearDirectoryHandle(
  factory: IdbFactory | null = defaultFactory(),
): Promise<boolean> {
  return clearHandleByKey(DIRECTORY_HANDLE_KEY, factory);
}

/** Saves the chosen parent workspace handle. Resolves false when IndexedDB is unavailable. */
export function saveWorkspaceHandle(
  handle: FileSystemDirectoryHandle,
  factory: IdbFactory | null = defaultFactory(),
): Promise<boolean> {
  return saveHandleByKey(WORKSPACE_HANDLE_KEY, handle, factory);
}

/** Loads the previously chosen parent workspace handle, or null when none was saved. */
export function loadWorkspaceHandle(
  factory: IdbFactory | null = defaultFactory(),
): Promise<FileSystemDirectoryHandle | null> {
  return loadHandleByKey(WORKSPACE_HANDLE_KEY, factory);
}

/** Removes any saved parent workspace handle. */
export function clearWorkspaceHandle(
  factory: IdbFactory | null = defaultFactory(),
): Promise<boolean> {
  return clearHandleByKey(WORKSPACE_HANDLE_KEY, factory);
}
