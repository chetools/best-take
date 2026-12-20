import { describe, expect, it } from 'vitest';
import {
  isStandaloneHomeworkFolder,
  listHomeworkSubfolders,
  queryDirPermission,
  sanitizeHomeworkFolderName,
} from './workspaceFolders';

function mockDir(
  name: string,
  entries: Array<{ kind: 'file' | 'directory'; name: string }>,
  perms?: {
    queryPermission?: () => Promise<'granted' | 'prompt' | 'denied'>;
    requestPermission?: () => Promise<'granted' | 'prompt' | 'denied'>;
  },
): FileSystemDirectoryHandle {
  return {
    kind: 'directory',
    name,
    async *values() {
      for (const e of entries) {
        yield e as FileSystemHandle;
      }
    },
    ...(perms ?? {}),
  } as unknown as FileSystemDirectoryHandle;
}

describe('sanitizeHomeworkFolderName', () => {
  it('keeps clean names and normalizes internal spaces', () => {
    expect(sanitizeHomeworkFolderName('  CHE 234   HW 2  ')).toBe('CHE 234 HW 2');
    expect(sanitizeHomeworkFolderName('Lab_03-Run')).toBe('Lab_03-Run');
  });

  it('strips OS-forbidden characters and leading/trailing dots', () => {
    expect(sanitizeHomeworkFolderName('..HW/2: *test? "clip" <1> |..')).toBe('HW2 test clip 1');
    expect(sanitizeHomeworkFolderName('...')).toBe('');
    expect(sanitizeHomeworkFolderName('   ')).toBe('');
  });

  it('rejects Windows reserved device names case-insensitively', () => {
    expect(sanitizeHomeworkFolderName('CON')).toBe('');
    expect(sanitizeHomeworkFolderName('nul')).toBe('');
    expect(sanitizeHomeworkFolderName('COM1')).toBe('');
    expect(sanitizeHomeworkFolderName('lpt9')).toBe('');
    expect(sanitizeHomeworkFolderName('con2')).toBe('con2');
  });
});

describe('isStandaloneHomeworkFolder', () => {
  it('returns true when project.json, project.backup.json, .mp4, or .partial.webm exists', async () => {
    await expect(
      isStandaloneHomeworkFolder(mockDir('HW1', [{ kind: 'file', name: 'project.json' }])),
    ).resolves.toBe(true);
    await expect(
      isStandaloneHomeworkFolder(mockDir('HW2', [{ kind: 'file', name: 'TAKE-1.MP4' }])),
    ).resolves.toBe(true);
    await expect(
      isStandaloneHomeworkFolder(mockDir('HW3', [{ kind: 'file', name: 't1.partial.webm' }])),
    ).resolves.toBe(true);
  });

  it('returns false for empty workspace folders or folders holding only subfolders/notes', async () => {
    await expect(
      isStandaloneHomeworkFolder(
        mockDir('BestTake', [
          { kind: 'directory', name: 'CHE234-HW1' },
          { kind: 'file', name: 'README.txt' },
        ]),
      ),
    ).resolves.toBe(false);
    await expect(isStandaloneHomeworkFolder(mockDir('Empty', []))).resolves.toBe(false);
  });
});

describe('listHomeworkSubfolders', () => {
  it('excludes files, dot-folders, Deleted, and Exports and sorts naturally', async () => {
    const dir = mockDir('BestTake', [
      { kind: 'directory', name: 'HW10' },
      { kind: 'directory', name: 'HW2' },
      { kind: 'directory', name: '.git' },
      { kind: 'directory', name: 'Deleted' },
      { kind: 'directory', name: 'Exports' },
      { kind: 'file', name: 'notes.txt' },
      { kind: 'directory', name: 'HW1' },
    ]);
    await expect(listHomeworkSubfolders(dir)).resolves.toEqual(['HW1', 'HW2', 'HW10']);
  });
});

describe('queryDirPermission', () => {
  it('returns granted without API and requests permission only when request=true on prompt', async () => {
    await expect(queryDirPermission(mockDir('Plain', []), false)).resolves.toBe('granted');

    const promptDir = mockDir('Restored', [], {
      queryPermission: async () => 'prompt',
      requestPermission: async () => 'granted',
    });
    await expect(queryDirPermission(promptDir, false)).resolves.toBe('prompt');
    await expect(queryDirPermission(promptDir, true)).resolves.toBe('granted');
  });
});
