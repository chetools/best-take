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
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new Error('IndexedDB request failed.'));
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed.'));
  });
}

/** Saves the chosen directory handle. Resolves false when IndexedDB is unavailable. */
export async function saveDirectoryHandle(
  handle: FileSystemDirectoryHandle,
  factory: IdbFactory | null = defaultFactory(),
): Promise<boolean> {
  if (!factory) return false;
  const db = await openDb(factory);
  try {
    await runRequest(db, 'readwrite', (store) => store.put(handle, DIRECTORY_HANDLE_KEY));
    return true;
  } finally {
    db.close();
  }
}

/** Loads the previously chosen directory handle, or null when none was saved. */
export async function loadDirectoryHandle(
  factory: IdbFactory | null = defaultFactory(),
): Promise<FileSystemDirectoryHandle | null> {
  if (!factory) return null;
  const db = await openDb(factory);
  try {
    const result = await runRequest<FileSystemDirectoryHandle | undefined>(
      db,
      'readonly',
      (store) => store.get(DIRECTORY_HANDLE_KEY) as IDBRequest<FileSystemDirectoryHandle | undefined>,
    );
    return result ?? null;
  } finally {
    db.close();
  }
}

/** Removes any saved directory handle. */
export async function clearDirectoryHandle(
  factory: IdbFactory | null = defaultFactory(),
): Promise<boolean> {
  if (!factory) return false;
  const db = await openDb(factory);
  try {
    await runRequest(db, 'readwrite', (store) => store.delete(DIRECTORY_HANDLE_KEY));
    return true;
  } finally {
    db.close();
  }
}
