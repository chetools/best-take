/**
 * A `ProjectStore` over a File System Access directory handle — the
 * project subfolder inside the granted recordings folder.
 *
 * Rename uses `FileSystemHandle.move()` where the browser provides it
 * (Chromium). Where it does not, rename falls back to copy-then-delete;
 * the atomic-write protocol (temporary file first, final name only
 * once complete) holds either way, so a crash can leave a stray `.tmp`
 * file but never a truncated file under its final name.
 */

import type { ProjectStore } from './project';

interface MovableFileHandle extends FileSystemFileHandle {
  move?: (newName: string) => Promise<void>;
}

export class FsProjectStore implements ProjectStore {
  constructor(private readonly directory: FileSystemDirectoryHandle) {}

  private async fileHandle(name: string, create = false): Promise<FileSystemFileHandle> {
    return this.directory.getFileHandle(name, { create });
  }

  /**
   * Creates (or opens) a file in this directory and returns its raw
   * handle — for the editor's export worker, which streams the
   * finished video straight to disk through a writable.
   */
  async createFileHandle(name: string): Promise<FileSystemFileHandle> {
    return this.fileHandle(name, true);
  }

  async getFile(name: string): Promise<File | null> {
    try {
      const handle = await this.fileHandle(name);
      return await handle.getFile();
    } catch {
      return null;
    }
  }

  async getFileSize(name: string): Promise<number | null> {
    const file = await this.getFile(name);
    return file ? file.size : null;
  }

  async writeBlob(name: string, blob: Blob): Promise<void> {
    const handle = await this.fileHandle(name, true);
    const writable = await handle.createWritable();
    try {
      await writable.write(blob);
      await writable.close();
    } catch (err) {
      await writable.abort().catch(() => {});
      throw err;
    }
  }

  async writeFile(name: string, data: Uint8Array): Promise<void> {
    const handle = await this.fileHandle(name, true);
    const writable = await handle.createWritable();
    try {
      await writable.write(data as BufferSource);
      await writable.close();
    } catch (err) {
      await writable.abort().catch(() => {});
      throw err;
    }
  }

  async readFile(name: string): Promise<Uint8Array | null> {
    const file = await this.getFile(name);
    if (!file) return null;
    try {
      return new Uint8Array(await file.arrayBuffer());
    } catch {
      return null;
    }
  }

  async listFiles(): Promise<string[]> {
    const names: string[] = [];
    const dir = this.directory as FileSystemDirectoryHandle & {
      values?: () => AsyncIterable<FileSystemHandle>;
    };
    if (typeof dir.values !== 'function') return names;
    for await (const handle of dir.values()) {
      if (handle.kind === 'file') names.push(handle.name);
    }
    return names;
  }

  async deleteFile(name: string): Promise<void> {
    await this.directory.removeEntry(name).catch(() => {});
  }

  /** Opens (creating if needed) a subfolder of this store's folder as its own store. */
  async openSubfolder(name: string): Promise<FsProjectStore> {
    const dir = await this.directory.getDirectoryHandle(name, { create: true });
    return new FsProjectStore(dir);
  }

  async renameFile(from: string, to: string): Promise<void> {
    const handle = (await this.fileHandle(from)) as MovableFileHandle;
    if (typeof handle.move === 'function') {
      try {
        await handle.move(to);
        return;
      } catch {
        // Fall through to copy-then-delete fallback if move() throws.
      }
    }
    // Fallback: copy the completed temporary file to its final name,
    // then remove the temporary. The final name only ever receives
    // complete content.
    const file = await this.getFile(from);
    if (!file) throw new Error(`Cannot rename missing file "${from}".`);
    await this.writeBlob(to, file);
    await this.deleteFile(from);
  }
}

/** Creates (or opens) a named subfolder — one project per subfolder. */
export async function openProjectSubfolder(
  recordingsFolder: FileSystemDirectoryHandle,
  projectName: string,
): Promise<FileSystemDirectoryHandle> {
  const safe = projectName.replace(/[\\/:*?"<>|]/g, '-').trim() || 'Best Take Project';
  return recordingsFolder.getDirectoryHandle(safe, { create: true });
}
