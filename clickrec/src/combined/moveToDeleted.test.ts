import { describe, expect, it } from 'vitest';
import { MemoryProjectStore, type ProjectStore } from './project';
import { DELETED_FOLDER_NAME, moveFileToDeleted, nonCollidingName } from './moveToDeleted';
import { rebuildProjectFromScan } from './project';
import type { ProjectFormat } from './project';

const enc = (s: string) => new TextEncoder().encode(s);

describe('nonCollidingName', () => {
  it('keeps the name when it is free', () => {
    expect(nonCollidingName('Recordings-1.mp4', [])).toBe('Recordings-1.mp4');
    expect(nonCollidingName('Recordings-1.mp4', ['Recordings-2.mp4'])).toBe('Recordings-1.mp4');
  });

  it('adds a numbered suffix before the extension on a collision', () => {
    expect(nonCollidingName('Recordings-1.mp4', ['Recordings-1.mp4'])).toBe('Recordings-1 (2).mp4');
    expect(
      nonCollidingName('Recordings-1.mp4', ['Recordings-1.mp4', 'Recordings-1 (2).mp4']),
    ).toBe('Recordings-1 (3).mp4');
  });

  it('puts the suffix before the whole compound intermediate suffix', () => {
    expect(nonCollidingName('Recordings-1.partial.webm', ['Recordings-1.partial.webm'])).toBe(
      'Recordings-1 (2).partial.webm',
    );
  });
});

describe('moveFileToDeleted', () => {
  it('moves the file: bytes intact in Deleted, original gone from the project folder', async () => {
    const source = new MemoryProjectStore();
    const deleted = new MemoryProjectStore();
    await source.writeFile('Recordings-1.mp4', enc('video-bytes'));
    const target = await moveFileToDeleted(source, deleted, 'Recordings-1.mp4');
    expect(target).toBe('Recordings-1.mp4');
    expect(await deleted.readFile('Recordings-1.mp4')).toEqual(enc('video-bytes'));
    expect(await source.readFile('Recordings-1.mp4')).toBeNull();
  });

  it('never overwrites a file already in Deleted', async () => {
    const source = new MemoryProjectStore();
    const deleted = new MemoryProjectStore();
    await deleted.writeFile('Recordings-1.mp4', enc('older'));
    await source.writeFile('Recordings-1.mp4', enc('newer'));
    const target = await moveFileToDeleted(source, deleted, 'Recordings-1.mp4');
    expect(target).toBe('Recordings-1 (2).mp4');
    expect(await deleted.readFile('Recordings-1.mp4')).toEqual(enc('older'));
    expect(await deleted.readFile('Recordings-1 (2).mp4')).toEqual(enc('newer'));
  });

  it('throws and leaves the original in place when the file cannot be read', async () => {
    const source = new MemoryProjectStore();
    const deleted = new MemoryProjectStore();
    await expect(moveFileToDeleted(source, deleted, 'missing.mp4')).rejects.toThrow();
    expect(await deleted.listFiles()).toEqual([]);
  });

  it('throws and leaves the original in place when the copy does not verify', async () => {
    const source = new MemoryProjectStore();
    await source.writeFile('Recordings-1.mp4', enc('video-bytes'));
    const truncating: ProjectStore = {
      writeFile: async (name, data) => {
        void name;
        void data;
      },
      readFile: async () => enc('x'),
      listFiles: async () => [],
      deleteFile: async () => {},
      renameFile: async () => {},
    };
    await expect(moveFileToDeleted(source, truncating, 'Recordings-1.mp4')).rejects.toThrow();
    expect(await source.readFile('Recordings-1.mp4')).toEqual(enc('video-bytes'));
  });

  it('streams via getFile and writeBlob without full readFile when available', async () => {
    const payload = enc('streamed-mp4-data');
    let deletedFiles = new Map<string, Blob>();
    let sourceReadCalled = false;
    const source: ProjectStore = {
      writeFile: async () => {},
      readFile: async () => {
        sourceReadCalled = true;
        return null;
      },
      getFile: async (name) => (name === 'clip.mp4' ? new File([payload], name) : null),
      listFiles: async () => ['clip.mp4'],
      deleteFile: async () => {},
      renameFile: async () => {},
    };
    const deleted: ProjectStore = {
      writeFile: async () => {
        throw new Error('should use writeBlob');
      },
      writeBlob: async (name, blob) => {
        deletedFiles.set(name, blob);
      },
      readFile: async () => null,
      getFileSize: async (name) => deletedFiles.get(name)?.size ?? null,
      listFiles: async () => [...deletedFiles.keys()],
      deleteFile: async (name) => {
        deletedFiles.delete(name);
      },
      renameFile: async () => {},
    };
    const movedName = await moveFileToDeleted(source, deleted, 'clip.mp4');
    expect(movedName).toBe('clip.mp4');
    expect(sourceReadCalled).toBe(false);
    expect(deletedFiles.get('clip.mp4')?.size).toBe(payload.byteLength);
  });

  it('names the folder Deleted', () => {
    expect(DELETED_FOLDER_NAME).toBe('Deleted');
  });
});

describe('Deleted contents are never recordings', () => {
  const format: ProjectFormat = {
    resolution: '1080p30',
    width: 1920,
    height: 1080,
    fps: 30,
    layout: 'pip-br',
  };

  it('a rebuild-from-scan skips files under Deleted (and still skips Exports)', () => {
    const manifest = rebuildProjectFromScan('P', format, [
      { name: 'Deleted/Recordings-1.mp4' },
      { name: 'Exports/Recordings-9.mp4' },
      { name: 'Recordings-2.mp4' },
    ]);
    expect(manifest.takes.map((t) => t.closedFile)).toEqual(['Recordings-2.mp4']);
  });
});
