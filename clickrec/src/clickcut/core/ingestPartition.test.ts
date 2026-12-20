import { describe, expect, it } from 'vitest';
import {
  collectDroppedFiles,
  partitionIngestFiles,
  type DirectoryEntryLike,
  type EntryLike,
  type FileEntryLike,
} from './ingestPartition';

function fakeFile(name: string, type = ''): File {
  return new File(['x'], name, { type });
}

describe('partitionIngestFiles', () => {
  it('partitions a ClickRec folder listing into videos, project files and others', () => {
    const files = [
      fakeFile('clip-001.webm', 'video/webm'),
      fakeFile('clip-001.json'),
      fakeFile('clip-002.mp4'),
      fakeFile('session.clickcut.json'),
      fakeFile('notes.txt'),
    ];
    const partition = partitionIngestFiles(files);
    expect(partition.videos.map((f) => f.name)).toEqual([
      'clip-001.webm',
      'clip-002.mp4',
    ]);
    expect(partition.projectJsons.map((f) => f.name)).toEqual([
      'session.clickcut.json',
    ]);
    expect(partition.others.map((f) => f.name)).toEqual([
      'clip-001.json',
      'notes.txt',
    ]);
  });

  it('matches extensions case-insensitively and recognises videos by MIME type', () => {
    const partition = partitionIngestFiles([
      fakeFile('TAKE.MKV'),
      fakeFile('recording', 'video/mp4'),
      fakeFile('TAKE.JSON'),
      fakeFile('PROJECT.CLICKCUT.JSON'),
    ]);
    expect(partition.videos).toHaveLength(2);
    expect(partition.projectJsons).toHaveLength(1);
    expect(partition.others).toHaveLength(1);
  });

  it('partitions a Best Take project.json manifest out separately', () => {
    const partition = partitionIngestFiles([
      fakeFile('take-1.mp4'),
      fakeFile('take-2.webm'),
      fakeFile('project.json'),
      fakeFile('PROJECT.JSON'),
    ]);
    expect(partition.videos.map((f) => f.name)).toEqual([
      'take-1.mp4',
      'take-2.webm',
    ]);
    expect(partition.bestTakeJsons.map((f) => f.name)).toEqual([
      'project.json',
      'PROJECT.JSON',
    ]);
    expect(partition.projectJsons).toHaveLength(0);
    expect(partition.others).toHaveLength(0);
  });

  it('does not treat a plain .json file as a project file or a video', () => {
    const partition = partitionIngestFiles([
      fakeFile('clip.json', 'application/json'),
      fakeFile('diagram.png', 'image/png'),
      fakeFile('PHOTO.JPEG'),
    ]);
    expect(partition.projectJsons).toHaveLength(0);
    expect(partition.videos).toHaveLength(0);
    expect(partition.images.map((f) => f.name)).toEqual(['diagram.png', 'PHOTO.JPEG']);
    expect(partition.others).toHaveLength(1);
  });
});

function fakeFileEntry(file: File): FileEntryLike {
  return {
    isFile: true,
    isDirectory: false,
    name: file.name,
    file: (success) => success(file),
  };
}

function fakeDirectoryEntry(
  name: string,
  children: EntryLike[],
  batchSize = 2,
): DirectoryEntryLike {
  return {
    isFile: false,
    isDirectory: true,
    name,
    createReader: () => {
      let offset = 0;
      return {
        readEntries: (success) => {
          const batch = children.slice(offset, offset + batchSize);
          offset += batch.length;
          success(batch);
        },
      };
    },
  };
}

describe('collectDroppedFiles', () => {
  it('recurses into dropped directories and collects every file', async () => {
    const a = fakeFile('a.mp4');
    const b = fakeFile('b.txt');
    const c = fakeFile('c.mp4');
    const inner = fakeDirectoryEntry('inner', [fakeFileEntry(c)]);
    const root = fakeDirectoryEntry('recordings', [
      fakeFileEntry(a),
      fakeFileEntry(b),
      inner,
    ]);
    const files = await collectDroppedFiles({
      items: [{ kind: 'file', webkitGetAsEntry: () => root }],
    });
    expect(files?.map((f) => f.name)).toEqual([
      'a.mp4',
      'b.txt',
      'c.mp4',
    ]);
  });

  it('collects plain dropped files alongside directories', async () => {
    const loose = fakeFile('loose.mov');
    const nested = fakeFile('nested.mp4');
    const dir = fakeDirectoryEntry('d', [fakeFileEntry(nested)]);
    const files = await collectDroppedFiles({
      items: [
        { kind: 'file', webkitGetAsEntry: () => fakeFileEntry(loose) },
        { kind: 'file', webkitGetAsEntry: () => dir },
      ],
    });
    expect(files?.map((f) => f.name)).toEqual(['loose.mov', 'nested.mp4']);
  });

  it('returns null when the entries API is unavailable', async () => {
    await expect(
      collectDroppedFiles({ items: [{ kind: 'file' }] }),
    ).resolves.toBeNull();
    await expect(collectDroppedFiles({ items: [] })).resolves.toBeNull();
    await expect(
      collectDroppedFiles({
        items: [{ kind: 'file', webkitGetAsEntry: () => null }],
      }),
    ).resolves.toBeNull();
  });
});
