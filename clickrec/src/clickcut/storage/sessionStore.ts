import { ProjectState, SerializedProjectSession } from '../types/project';

const DB_NAME = 'clickcut-db';
const DB_VERSION = 1;
const STORE_NAME = 'sessions';
const LATEST_KEY = 'latest-project';

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Failed to open IndexedDB'));
  });
}

export function serializeProjectSession(state: ProjectState): SerializedProjectSession {
  return {
    version: 1,
    savedAt: Date.now(),
    sortMode: state.sortMode,
    trimApplied: state.trimApplied,
    settings: state.settings,
    takes: state.takes.map((t) => ({
      filename: t.filename,
      fileSize: t.fileSize,
      selectedAudioTrackIndex: t.selectedAudioTrackIndex,
      markers: t.markers,
      segments: t.segments,
      ...(t.kind === 'image'
        ? {
            kind: 'image' as const,
            duration: t.duration,
            imageFilename: t.imageFilename ?? t.filename,
            imageTransform: t.imageTransform,
            naturalWidth: t.naturalWidth,
            naturalHeight: t.naturalHeight,
          }
        : {}),
      ...(t.overlays && t.overlays.length > 0
        ? {
            overlays: t.overlays.map(({ imageFile: _ignored, ...rest }) => rest),
          }
        : {}),
    })),
  };
}

export async function saveSessionToIndexedDb(state: ProjectState): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  const payload = serializeProjectSession(state);
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.put(payload, LATEST_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('Failed to save session'));
    });
  } finally {
    db.close();
  }
}

export async function loadSessionFromIndexedDb(): Promise<SerializedProjectSession | null> {
  if (typeof indexedDB === 'undefined') return null;
  const db = await openDb();
  try {
    return await new Promise<SerializedProjectSession | null>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.get(LATEST_KEY);
      req.onsuccess = () => {
        const val = req.result as SerializedProjectSession | undefined;
        resolve(val && val.version === 1 ? val : null);
      };
      req.onerror = () => reject(req.error ?? new Error('Failed to load session'));
    });
  } finally {
    db.close();
  }
}

export async function clearSessionInIndexedDb(): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(LATEST_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('Failed to clear session'));
    });
  } finally {
    db.close();
  }
}

export function parseProjectJson(raw: string): SerializedProjectSession {
  const parsed = JSON.parse(raw) as Partial<SerializedProjectSession>;
  if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.takes) || !parsed.settings) {
    throw new Error('Invalid .clickcut.json project file format.');
  }
  return parsed as SerializedProjectSession;
}
