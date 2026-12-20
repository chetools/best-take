import { describe, expect, it } from 'vitest';
import {
  BACKUP_FILENAME,
  MANIFEST_FILENAME,
  MemoryProjectStore,
  addTake,
  checkFormatLock,
  createProjectManifest,
  findMissingTakes,
  loadProject,
  parseManifest,
  readTextFile,
  rebuildProjectFromScan,
  saveProject,
  serializeManifest,
  touchRevision,
  writeFileAtomic,
  type ProjectFormat,
  type ProjectStore,
} from './project';
import { closedFileFor, intermediateFileFor } from './lifecycle';

const format: ProjectFormat = {
  resolution: '1080p30',
  width: 1920,
  height: 1080,
  fps: 30,
  layout: 'pip-br',
};

describe('project manifest', () => {
  it('round-trips across sittings: serialize, store atomically, reload, parse', async () => {
    const store = new MemoryProjectStore();
    const manifest = addTake(
      createProjectManifest('Homework 3', format, 'project-test-1', 1000),
      {
        id: 'take-a',
        intermediateFile: intermediateFileFor('take-a'),
        closedFile: closedFileFor('take-a'),
        durationSec: 95,
        sizeBytes: 12345,
        status: 'closed',
        createdAt: 2000,
      },
    );
    await writeFileAtomic(store, 'project.json', serializeManifest(manifest));
    // The temporary file is gone after the rename; only the final name remains.
    expect(await store.listFiles()).toEqual(['project.json']);
    const reloaded = parseManifest((await readTextFile(store, 'project.json')) as string);
    expect(reloaded).toEqual(manifest);
    expect(reloaded.takes[0].id).toBe('take-a');
  });

  it('rejects a manifest of the wrong kind or version', () => {
    expect(() => parseManifest('{"version":2,"kind":"besttake-project"}')).toThrow();
    expect(() => parseManifest('{"version":1,"kind":"other"}')).toThrow();
  });

  it('warns when a later sitting’s setup differs from the locked format', () => {
    const manifest = createProjectManifest('Homework 3', format, 'p1', 0);
    expect(checkFormatLock(manifest, format)).toEqual([]);
    const diffs = checkFormatLock(manifest, {
      resolution: '720p30',
      width: 1280,
      height: 720,
      fps: 30,
      layout: 'side-by-side',
    });
    expect(diffs.length).toBe(3);
    expect(diffs.join(' ')).toContain('locked at 1080p30');
    expect(diffs.join(' ')).toContain('layout');
  });

  it('reports takes whose files are missing from the folder, by name', () => {
    const manifest = addTake(
      addTake(createProjectManifest('H', format, 'p1', 0), {
        id: 'take-a',
        intermediateFile: intermediateFileFor('take-a'),
        closedFile: closedFileFor('take-a'),
        durationSec: 10,
        sizeBytes: 1,
        status: 'closed',
        createdAt: 0,
      }),
      {
        id: 'take-b',
        intermediateFile: intermediateFileFor('take-b'),
        closedFile: closedFileFor('take-b'),
        durationSec: 10,
        sizeBytes: 1,
        status: 'intermediate',
        createdAt: 0,
      },
    );
    // take-a present as closed MP4; take-b present only as intermediate: neither missing.
    expect(
      findMissingTakes(manifest, [closedFileFor('take-a'), intermediateFileFor('take-b')]),
    ).toEqual([]);
    // take-b's files deleted outside the app: reported by its closed filename.
    expect(findMissingTakes(manifest, [closedFileFor('take-a')])).toEqual([
      closedFileFor('take-b'),
    ]);
  });

  it('atomic write never leaves a truncated final file when the rename fails', async () => {
    const inner = new MemoryProjectStore();
    await writeFileAtomic(inner, 'project.json', 'original');
    const failingRename: ProjectStore = {
      writeFile: (n, d) => inner.writeFile(n, d),
      readFile: (n) => inner.readFile(n),
      listFiles: () => inner.listFiles(),
      deleteFile: (n) => inner.deleteFile(n),
      renameFile: async () => {
        throw new Error('simulated crash before rename');
      },
    };
    await expect(writeFileAtomic(failingRename, 'project.json', 'new')).rejects.toThrow();
    // The final name still holds the complete old version.
    expect(await readTextFile(inner, 'project.json')).toBe('original');
  });
});

describe('edit-state fields and v1 compatibility', () => {
  it('createProjectManifest initialises revision, updatedAt and an empty timeline', () => {
    const manifest = createProjectManifest('H', format, 'p1', 1234);
    expect(manifest.revision).toBe(0);
    expect(manifest.updatedAt).toBe(1234);
    expect(manifest.timeline).toEqual([]);
  });

  it('parses a pre-edit-state v1 manifest with safe defaults', () => {
    const old = JSON.stringify({
      version: 1,
      kind: 'besttake-project',
      projectId: 'p-old',
      name: 'Old',
      createdAt: 500,
      format,
      takes: [
        {
          id: 'take-a',
          intermediateFile: 'take-a.partial.webm',
          closedFile: 'take-a.mp4',
          durationSec: 10,
          sizeBytes: 1,
          status: 'closed',
          createdAt: 600,
        },
      ],
    });
    const parsed = parseManifest(old);
    expect(parsed.revision).toBe(0);
    expect(parsed.updatedAt).toBe(500);
    expect(parsed.timeline).toEqual([]);
    expect(parsed.takes[0].markers).toEqual([]);
    expect(parsed.takes[0].identity).toBe('take-a');
  });

  it('keeps markers, identity and timeline through a serialize/parse round-trip', () => {
    const base = addTake(createProjectManifest('H', format, 'p1', 0), {
      id: 'take-a',
      intermediateFile: 'take-a.partial.webm',
      closedFile: 'take-a.mp4',
      durationSec: 10,
      sizeBytes: 1,
      status: 'closed',
      createdAt: 0,
      markers: [{ id: 'm1', timeSec: 3.5, source: 'manual' }],
      identity: 'take-a',
      fingerprint: 'fnv1a-deadbeef',
    });
    const manifest = {
      ...base,
      timeline: [{ id: 's1', takeId: 'take-a', startSec: 0, endSec: 10, included: true }],
    };
    expect(parseManifest(serializeManifest(manifest))).toEqual(manifest);
  });

  it('touchRevision increments revision and stamps updatedAt without mutating', () => {
    const manifest = createProjectManifest('H', format, 'p1', 100);
    const touched = touchRevision(manifest, 999);
    expect(touched.revision).toBe(1);
    expect(touched.updatedAt).toBe(999);
    expect(manifest.revision).toBe(0);
    expect(manifest.updatedAt).toBe(100);
  });
});

describe('saveProject / loadProject', () => {
  it('saves with revision+1 and updatedAt, and loads back from main', async () => {
    const store = new MemoryProjectStore();
    const manifest = createProjectManifest('H', format, 'p1', 100);
    const saved = await saveProject(store, manifest, 2000);
    expect(saved.revision).toBe(1);
    expect(saved.updatedAt).toBe(2000);
    // No backup yet: there was no previous main to preserve.
    expect(await readTextFile(store, BACKUP_FILENAME)).toBeNull();
    const loaded = await loadProject(store);
    expect(loaded?.recoveredFrom).toBe('main');
    expect(loaded?.manifest).toEqual(saved);
  });

  it('backs up the previous main before overwriting it', async () => {
    const store = new MemoryProjectStore();
    const first = await saveProject(store, createProjectManifest('H', format, 'p1', 100), 1000);
    const second = await saveProject(store, { ...first, name: 'Renamed' }, 2000);
    expect(second.revision).toBe(2);
    const backup = parseManifest((await readTextFile(store, BACKUP_FILENAME)) as string);
    expect(backup.revision).toBe(1);
    expect(backup.name).toBe('H');
    const loaded = await loadProject(store);
    expect(loaded?.manifest.name).toBe('Renamed');
    expect(loaded?.manifest.revision).toBe(2);
  });

  it('does not overwrite a good backup with a corrupt main', async () => {
    const store = new MemoryProjectStore();
    const first = await saveProject(store, createProjectManifest('H', format, 'p1', 100), 1000);
    await saveProject(store, first, 2000); // backup now holds revision 1
    await store.writeFile(MANIFEST_FILENAME, new TextEncoder().encode('{corrupt'));
    const third = await saveProject(store, first, 3000);
    expect(third.revision).toBe(2);
    const backup = parseManifest((await readTextFile(store, BACKUP_FILENAME)) as string);
    expect(backup.revision).toBe(1);
  });

  it('recovers from the backup when the main manifest is corrupt', async () => {
    const store = new MemoryProjectStore();
    const first = await saveProject(store, createProjectManifest('H', format, 'p1', 100), 1000);
    await saveProject(store, first, 2000);
    await store.writeFile(MANIFEST_FILENAME, new TextEncoder().encode('not json'));
    const loaded = await loadProject(store);
    expect(loaded?.recoveredFrom).toBe('backup');
    expect(loaded?.manifest.revision).toBe(1);
  });

  it('returns null when both main and backup are corrupt or absent', async () => {
    const empty = new MemoryProjectStore();
    expect(await loadProject(empty)).toBeNull();
    const store = new MemoryProjectStore();
    await store.writeFile(MANIFEST_FILENAME, new TextEncoder().encode('nope'));
    await store.writeFile(BACKUP_FILENAME, new TextEncoder().encode('also nope'));
    expect(await loadProject(store)).toBeNull();
  });
});

describe('rebuildProjectFromScan', () => {
  it('rebuilds closed takes from .mp4 files, ordered by createdAt then name', () => {
    const manifest = rebuildProjectFromScan('Recovered', format, [
      { name: 'take-b.mp4', createdAt: 200 },
      { name: 'take-a.mp4', createdAt: 100 },
      { name: 'take-c.mp4', createdAt: 200 },
    ]);
    expect(manifest.takes.map((t) => t.id)).toEqual(['take-a', 'take-b', 'take-c']);
    expect(manifest.takes.every((t) => t.status === 'closed')).toBe(true);
    expect(manifest.takes[0].closedFile).toBe('take-a.mp4');
    expect(manifest.takes[0].identity).toBe('take-a');
    expect(manifest.revision).toBe(0);
    expect(manifest.timeline).toEqual([]);
  });

  it('excludes Exports, CleanMainSource, Images entries, non-MP4 files, and temporary/partial names', () => {
    const manifest = rebuildProjectFromScan('Recovered', format, [
      { name: 'Exports/final.mp4', createdAt: 1 },
      { name: 'exports/lower.mp4', createdAt: 2 },
      { name: 'CleanMainSource/clean.mp4', createdAt: 2 },
      { name: 'Images/slide.png', createdAt: 2 },
      { name: 'notes.txt', createdAt: 3 },
      { name: 'take-x.partial.webm', createdAt: 4 },
      { name: 'take-y.mp4.tmp', createdAt: 5 },
      { name: 'take-z.partial.mp4', createdAt: 6 },
      { name: 'keep.mp4', createdAt: 7 },
    ]);
    expect(manifest.takes.map((t) => t.id)).toEqual(['keep']);
  });

  it('rebuilds an empty project from an empty folder', () => {
    const manifest = rebuildProjectFromScan('Empty', format, []);
    expect(manifest.takes).toEqual([]);
    expect(manifest.name).toBe('Empty');
  });
});
