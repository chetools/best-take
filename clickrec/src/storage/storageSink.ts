import type {
  SmallTextFileResult,
  StorageTier,
  WritableRecordingHandle,
} from '../types/clickrec';
import {
  applyDurationPatchPlan,
  computeDurationPatchPlan,
} from '../recording/containerDuration';

/** How much of a finished file's head is scanned for duration metadata. */
const DURATION_HEAD_BYTES = 1024 * 1024;

/**
 * Reopens a finished recording file so its container duration metadata can
 * be repaired after the recording writable has been closed.
 */
export interface DurationPatchTarget {
  readFile: () => Promise<File>;
  openWritable: (keepExistingData: boolean) => Promise<FileSystemWritableFileStream>;
}

/**
 * Applies the duration patch plan for a finished file: same-length header
 * overwrites are seek-written in place; a plan with an insertion (WebM
 * files that lack a Duration element) rewrites the whole file.
 */
async function applyFileDurationPatch(
  target: DurationPatchTarget,
  mimeType: string,
  durationMs: number,
): Promise<number> {
  const file = await target.readFile();
  const headBuffer = await file.slice(0, DURATION_HEAD_BYTES).arrayBuffer();
  const plan = computeDurationPatchPlan(new Uint8Array(headBuffer), mimeType, durationMs);
  if (plan.overwrites.length === 0 && !plan.insertion) {
    return 0;
  }

  if (plan.insertion) {
    const full = new Uint8Array(await file.arrayBuffer());
    const patched = applyDurationPatchPlan(full, plan);
    const writable = await target.openWritable(false);
    try {
      await writable.write(patched);
      await writable.close();
    } catch (err) {
      await writable.abort().catch(() => {});
      throw err;
    }
    return plan.insertion.data.length;
  }

  const writable = await target.openWritable(true);
  try {
    for (const patch of plan.overwrites) {
      await writable.seek(patch.offset);
      await writable.write(patch.data);
    }
    await writable.close();
  } catch (err) {
    await writable.abort().catch(() => {});
    throw err;
  }
  return 0;
}

interface DirectoryPickerOptions {
  id?: string;
  mode?: 'read' | 'readwrite';
  startIn?:
    | 'desktop'
    | 'documents'
    | 'downloads'
    | 'music'
    | 'pictures'
    | 'videos'
    | FileSystemHandle;
}

type ShowDirectoryPickerFn = (
  options?: DirectoryPickerOptions,
) => Promise<FileSystemDirectoryHandle>;

type WindowWithDirectoryPicker = Window & {
  showDirectoryPicker?: ShowDirectoryPickerFn;
};

export interface StorageSinkEnv {
  showDirectoryPicker?: ShowDirectoryPickerFn;
  getOpfsDirectory?: () => Promise<FileSystemDirectoryHandle>;
  createObjectURL?: (obj: Blob) => string;
}

function isAbortError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'name' in err &&
    (err as { name: unknown }).name === 'AbortError'
  );
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

export interface OpenRecordingOptions {
  skipDurationPatch?: boolean;
}

const PERMANENT_OPFS_ERROR_NAMES = new Set([
  'NotSupportedError',
  'SecurityError',
  'NotAllowedError',
]);

function isPermanentOpfsError(err: unknown): boolean {
  if (err instanceof TypeError) return true;
  return (
    typeof err === 'object' &&
    err !== null &&
    'name' in err &&
    PERMANENT_OPFS_ERROR_NAMES.has(String((err as { name: unknown }).name))
  );
}

function createSerializedStreamHandle(
  tier: Exclude<StorageTier, 'blob'>,
  filename: string,
  writable: FileSystemWritableFileStream,
  onAfterClose?: (
    bytesWritten: number,
  ) => Promise<{ sizeBytes: number; downloadUrl?: string; opfsPath?: string }>,
  patchTarget?: DurationPatchTarget,
  options?: {
    skipDurationPatch?: boolean;
    onAbortCleanup?: () => Promise<void>;
  },
): WritableRecordingHandle {
  let writeChain: Promise<void> = Promise.resolve();
  let writeError: Error | null = null;
  let closing = false;
  let closed = false;
  let aborted = false;
  let streamAborted = false;
  let bytesWritten = 0;
  let durationHint: { mimeType: string; durationMs: number } | null = null;

  const abortWritableOnce = async (): Promise<void> => {
    if (streamAborted) {
      return;
    }
    streamAborted = true;
    await writable.abort().catch(() => {});
  };

  return {
    tier,
    filename,

    setDurationHint(mimeType: string, durationMs: number): void {
      durationHint = { mimeType, durationMs };
    },

    write(chunk: Blob): Promise<void> {
      if (closing || closed || aborted) {
        return Promise.reject(new Error('Recording handle is already closed.'));
      }
      if (writeError) {
        return Promise.reject(writeError);
      }
      if (chunk.size === 0) {
        return writeChain;
      }

      const op = writeChain.then(async () => {
        if (writeError) {
          throw writeError;
        }
        if (aborted) {
          return;
        }
        await writable.write(chunk);
        bytesWritten += chunk.size;
      });

      const guarded = op.catch(async (err: unknown) => {
        const error = toError(err);
        if (!writeError) {
          writeError = error;
        }
        await abortWritableOnce();
        throw error;
      });

      // Keep the internal chain settled so close()/abort() can always drain.
      writeChain = guarded.catch(() => {});
      return guarded;
    },

    async close(): Promise<{
      sizeBytes: number;
      downloadUrl?: string;
      opfsPath?: string;
    }> {
      if (closing || closed || aborted) {
        throw new Error('Recording handle is already closed or aborted.');
      }
      closing = true;
      await writeChain;

      if (aborted) {
        throw new Error('Recording handle was aborted.');
      }

      if (writeError) {
        await abortWritableOnce();
        await options?.onAbortCleanup?.().catch(() => {});
        throw writeError;
      }

      await writable.close();
      closed = true;

      // Repair the container's duration metadata in the finished file
      // (Chrome writes broken MP4 header durations / no WebM Duration).
      // A patch failure must never lose the recording, so it is swallowed:
      // the file stays playable, only its stated duration may be wrong.
      let finalBytes = bytesWritten;
      if (durationHint && patchTarget && !options?.skipDurationPatch) {
        try {
          const inserted = await applyFileDurationPatch(
            patchTarget,
            durationHint.mimeType,
            durationHint.durationMs,
          );
          finalBytes += inserted;
        } catch {
          // Keep the unpatched file.
        }
      }

      if (onAfterClose) {
        return onAfterClose(finalBytes);
      }

      return { sizeBytes: finalBytes };
    },

    async abort(): Promise<void> {
      if (aborted || closed) {
        return;
      }
      aborted = true;
      closing = true;
      await writeChain;
      await abortWritableOnce();
      await options?.onAbortCleanup?.().catch(() => {});
    },
  };
}

/**
 * 3-tier recording storage manager:
 * 1. `fs-access`: Direct-to-disk streaming via `window.showDirectoryPicker`.
 * 2. `opfs`: Origin Private File System (`navigator.storage.getDirectory()`)
 *    with runtime `createWritable` feature detection (Safari safety).
 * 3. `blob`: In-memory Blob accumulation returning an Object URL on close.
 */
type DirectoryPermissionState = 'granted' | 'prompt' | 'denied';

interface HandleWithPermission extends FileSystemDirectoryHandle {
  queryPermission?: (
    descriptor?: { mode?: 'read' | 'readwrite' },
  ) => Promise<DirectoryPermissionState>;
  requestPermission?: (
    descriptor?: { mode?: 'read' | 'readwrite' },
  ) => Promise<DirectoryPermissionState>;
}

export class StorageSinkManager {
  private directoryHandle: FileSystemDirectoryHandle | null = null;
  private pendingDirectoryHandle: FileSystemDirectoryHandle | null = null;
  private opfsWritableAvailable = true;
  private readonly env: StorageSinkEnv;

  constructor(env: StorageSinkEnv = {}) {
    this.env = env;
  }

  private getDirectoryPickerFn(): ShowDirectoryPickerFn | undefined {
    if (this.env.showDirectoryPicker) {
      return this.env.showDirectoryPicker;
    }
    if (typeof window !== 'undefined') {
      const win = window as WindowWithDirectoryPicker;
      if (typeof win.showDirectoryPicker === 'function') {
        return win.showDirectoryPicker.bind(window);
      }
    }
    return undefined;
  }

  private getOpfsDirectoryFn():
    | (() => Promise<FileSystemDirectoryHandle>)
    | undefined {
    if (this.env.getOpfsDirectory) {
      return this.env.getOpfsDirectory;
    }
    if (
      typeof navigator !== 'undefined' &&
      typeof navigator.storage?.getDirectory === 'function'
    ) {
      return navigator.storage.getDirectory.bind(navigator.storage);
    }
    return undefined;
  }

  private createObjectUrl(blob: Blob): string | undefined {
    if (this.env.createObjectURL) {
      return this.env.createObjectURL(blob);
    }
    if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
      return URL.createObjectURL(blob);
    }
    return undefined;
  }

  private createBlobHandle(
    filename: string,
    mimeType: string,
    options?: OpenRecordingOptions,
  ): WritableRecordingHandle {
    const chunks: Blob[] = [];
    let sizeBytes = 0;
    let closed = false;
    let aborted = false;
    let durationHint: { mimeType: string; durationMs: number } | null = null;

    return {
      tier: 'blob',
      filename,

      setDurationHint(hintMimeType: string, durationMs: number): void {
        durationHint = { mimeType: hintMimeType, durationMs };
      },

      write(chunk: Blob): Promise<void> {
        if (closed || aborted) {
          return Promise.reject(new Error('Recording handle is already closed.'));
        }
        if (chunk.size > 0) {
          chunks.push(chunk);
          sizeBytes += chunk.size;
        }
        return Promise.resolve();
      },

      close: async () => {
        if (closed || aborted) {
          throw new Error('Recording handle is already closed or aborted.');
        }
        closed = true;
        let blob = new Blob(chunks, { type: mimeType });
        chunks.length = 0;
        // Repair the container's duration metadata before the download URL
        // is created, so the downloaded file itself carries the true
        // duration (see createSerializedStreamHandle for the disk path).
        if (durationHint && !options?.skipDurationPatch) {
          try {
            const raw = new Uint8Array(await blob.arrayBuffer());
            const plan = computeDurationPatchPlan(
              raw,
              durationHint.mimeType,
              durationHint.durationMs,
            );
            if (plan.overwrites.length > 0 || plan.insertion) {
              const patched = applyDurationPatchPlan(raw, plan);
              blob = new Blob([patched], { type: mimeType });
              sizeBytes = patched.length;
            }
          } catch {
            // Keep the unpatched blob.
          }
        }
        const downloadUrl = this.createObjectUrl(blob);
        return { sizeBytes, downloadUrl };
      },

      abort(): Promise<void> {
        aborted = true;
        closed = true;
        chunks.length = 0;
        return Promise.resolve();
      },
    };
  }

  isDirectoryPickerSupported(): boolean {
    return typeof this.getDirectoryPickerFn() === 'function';
  }

  getDirectoryName(): string | null {
    return this.directoryHandle?.name ?? null;
  }

  getActiveTier(): StorageTier {
    if (this.directoryHandle) {
      return 'fs-access';
    }
    if (
      this.opfsWritableAvailable &&
      typeof this.getOpfsDirectoryFn() === 'function'
    ) {
      return 'opfs';
    }
    return 'blob';
  }

  clearDirectory(): void {
    this.directoryHandle = null;
    this.pendingDirectoryHandle = null;
  }

  /** The active directory handle (tier 1), or null when on a fallback tier. */
  getDirectoryHandle(): FileSystemDirectoryHandle | null {
    return this.directoryHandle;
  }

  /** Name of a restored folder whose permission still needs a user gesture. */
  getPendingDirectoryName(): string | null {
    return this.pendingDirectoryHandle?.name ?? null;
  }

  /**
   * Adopts a directory handle restored from IndexedDB after a page reload.
   * Permission is not persisted with the handle: when `queryPermission`
   * reports 'granted' the handle becomes active immediately; when it reports
   * 'prompt' the handle is held as pending until `requestPermission` is
   * granted (which requires a user gesture, so it only runs when
   * `requestPermission` is true). Returns the resulting permission state.
   */
  async adoptStoredDirectory(
    handle: FileSystemDirectoryHandle,
    requestPermission = false,
  ): Promise<DirectoryPermissionState> {
    const withPerm = handle as HandleWithPermission;
    if (typeof withPerm.queryPermission !== 'function') {
      // No permission API (non-Chromium): adopt optimistically.
      this.directoryHandle = handle;
      this.pendingDirectoryHandle = null;
      return 'granted';
    }

    let state: DirectoryPermissionState;
    try {
      state = await withPerm.queryPermission({ mode: 'readwrite' });
    } catch {
      state = 'prompt';
    }

    if (state === 'prompt' && requestPermission && typeof withPerm.requestPermission === 'function') {
      try {
        state = await withPerm.requestPermission({ mode: 'readwrite' });
      } catch {
        state = 'denied';
      }
    }

    if (state === 'granted') {
      this.directoryHandle = handle;
      this.pendingDirectoryHandle = null;
    } else {
      this.directoryHandle = null;
      this.pendingDirectoryHandle = handle;
    }
    return state;
  }

  /**
   * Re-requests permission for the pending restored folder (call from a user
   * gesture). Returns true when the folder became the active tier-1 folder.
   */
  async requestPendingDirectoryPermission(): Promise<boolean> {
    const pending = this.pendingDirectoryHandle;
    if (!pending) return false;
    const state = await this.adoptStoredDirectory(pending, true);
    return state === 'granted';
  }

  /** Sets a granted directory handle directly (such as a workspace homework subfolder). */
  setActiveDirectory(handle: FileSystemDirectoryHandle): void {
    this.directoryHandle = handle;
    this.pendingDirectoryHandle = null;
  }

  /** Opens Chrome's folder picker and returns the raw handle without adopting it. */
  async browseDirectory(
    startIn?: FileSystemDirectoryHandle | null,
    pickerId?: string,
  ): Promise<FileSystemDirectoryHandle | null> {
    const picker = this.getDirectoryPickerFn();
    if (!picker) {
      return null;
    }

    try {
      return await picker({
        ...(pickerId ? { id: pickerId } : {}),
        mode: 'readwrite',
        startIn: startIn ?? 'documents',
      });
    } catch (err) {
      if (isAbortError(err)) {
        return null;
      }
      throw err;
    }
  }

  /**
   * Opens Chrome's folder picker and adopts the folder the user picks.
   * Returns the picked folder's name, or null when the user cancelled
   * (in which case any previously granted folder is kept, unchanged).
   */
  async pickDirectory(
    startIn?: FileSystemDirectoryHandle | null,
    pickerId?: string,
  ): Promise<string | null> {
    const handle = await this.browseDirectory(startIn, pickerId);
    if (!handle) {
      return null;
    }
    this.setActiveDirectory(handle);
    return handle.name;
  }

  private async removeIfEmpty(
    dir: FileSystemDirectoryHandle,
    fileHandle: FileSystemFileHandle,
    filename: string,
  ): Promise<void> {
    if (typeof dir.removeEntry !== 'function') {
      return;
    }
    try {
      const file = await fileHandle.getFile();
      if (file.size === 0) {
        await dir.removeEntry(filename).catch(() => {});
      }
    } catch {
      // Ignore if file was not readable or already removed.
    }
  }

  async openRecordingFile(
    filename: string,
    mimeType: string,
    options?: OpenRecordingOptions,
  ): Promise<WritableRecordingHandle> {
    // Tier 1: File System Access API
    if (this.directoryHandle) {
      const dir = this.directoryHandle;
      const fileHandle = await dir.getFileHandle(filename, {
        create: true,
      });
      let writable: FileSystemWritableFileStream;
      try {
        writable = await fileHandle.createWritable();
      } catch (err) {
        await this.removeIfEmpty(dir, fileHandle, filename);
        throw err;
      }
      const patchTarget: DurationPatchTarget = {
        readFile: () => fileHandle.getFile(),
        openWritable: (keepExistingData: boolean) =>
          fileHandle.createWritable({ keepExistingData }),
      };
      return createSerializedStreamHandle(
        'fs-access',
        filename,
        writable,
        undefined,
        patchTarget,
        {
          skipDurationPatch: options?.skipDurationPatch,
          onAbortCleanup: () => this.removeIfEmpty(dir, fileHandle, filename),
        },
      );
    }

    // Tier 2: Origin Private File System (OPFS)
    if (this.opfsWritableAvailable) {
      const getOpfsDirectory = this.getOpfsDirectoryFn();
      if (getOpfsDirectory) {
        let opfsRoot: FileSystemDirectoryHandle | null = null;
        let fileHandle: FileSystemFileHandle | null = null;
        try {
          opfsRoot = await getOpfsDirectory();
          fileHandle = await opfsRoot.getFileHandle(filename, {
            create: true,
          });
          if (
            typeof (fileHandle as { createWritable?: unknown }).createWritable !==
            'function'
          ) {
            this.opfsWritableAvailable = false;
            if (typeof opfsRoot.removeEntry === 'function') {
              await opfsRoot.removeEntry(filename).catch(() => {});
            }
            return this.createBlobHandle(filename, mimeType, options);
          }

          const writable = await fileHandle.createWritable();
          const root = opfsRoot;
          const handle = fileHandle;
          const patchTarget: DurationPatchTarget = {
            readFile: () => handle.getFile(),
            openWritable: (keepExistingData: boolean) =>
              handle.createWritable({ keepExistingData }),
          };
          return createSerializedStreamHandle(
            'opfs',
            filename,
            writable,
            async (bytesWritten) => {
              const file = await handle.getFile();
              const downloadUrl = this.createObjectUrl(file);
              return {
                sizeBytes: bytesWritten || file.size,
                downloadUrl,
                opfsPath: filename,
              };
            },
            patchTarget,
            {
              skipDurationPatch: options?.skipDurationPatch,
              onAbortCleanup: () => this.removeIfEmpty(root, handle, filename),
            },
          );
        } catch (err) {
          if (opfsRoot && fileHandle) {
            await this.removeIfEmpty(opfsRoot, fileHandle, filename);
          }
          if (isPermanentOpfsError(err)) {
            this.opfsWritableAvailable = false;
          }
          return this.createBlobHandle(filename, mimeType, options);
        }
      }
    }

    // Tier 3: In-memory Blob fallback
    return this.createBlobHandle(filename, mimeType, options);
  }

  async writeSmallTextFile(
    filename: string,
    content: string,
    mimeType: string,
  ): Promise<SmallTextFileResult> {
    // Tier 1: Direct disk write into selected folder
    if (this.directoryHandle) {
      let writable: FileSystemWritableFileStream | null = null;
      try {
        const fileHandle = await this.directoryHandle.getFileHandle(filename, {
          create: true,
        });
        writable = await fileHandle.createWritable();
        await writable.write(content);
        await writable.close();
        return { savedToDisk: true };
      } catch {
        if (writable) {
          await writable.abort().catch(() => {});
        }
        // Fall back to Blob download URL so the user never loses the file.
        const blob = new Blob([content], { type: mimeType });
        const downloadUrl = this.createObjectUrl(blob);
        return { downloadUrl, savedToDisk: false };
      }
    }

    // Tier 2: Best-effort OPFS persistence (still return downloadUrl since OPFS is private)
    if (this.opfsWritableAvailable) {
      const getOpfsDirectory = this.getOpfsDirectoryFn();
      if (getOpfsDirectory) {
        let writable: FileSystemWritableFileStream | null = null;
        try {
          const opfsRoot = await getOpfsDirectory();
          const fileHandle = await opfsRoot.getFileHandle(filename, {
            create: true,
          });
          if (
            typeof (fileHandle as { createWritable?: unknown }).createWritable ===
            'function'
          ) {
            writable = await fileHandle.createWritable();
            await writable.write(content);
            await writable.close();
          } else {
            this.opfsWritableAvailable = false;
            if (typeof opfsRoot.removeEntry === 'function') {
              await opfsRoot.removeEntry(filename).catch(() => {});
            }
          }
        } catch (err) {
          if (writable) {
            await writable.abort().catch(() => {});
          }
          if (isPermanentOpfsError(err)) {
            this.opfsWritableAvailable = false;
          }
        }
      }
    }

    const blob = new Blob([content], { type: mimeType });
    const downloadUrl = this.createObjectUrl(blob);
    return { downloadUrl, savedToDisk: false };
  }
}
