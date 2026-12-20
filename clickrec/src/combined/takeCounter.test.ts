import { describe, expect, it } from 'vitest';
import {
  MemoryProjectStore,
  allocateTakeNumber,
  createProjectManifest,
  initialNextTakeNumber,
  parseManifest,
  serializeManifest,
  writeFileAtomic,
  MANIFEST_FILENAME,
  type ProjectFormat,
} from './project';
import { closeTakeInStore, recoverOrphansInStore, registerIntermediateTake, type CloseFn } from './closeTake';
import { closedNameForBase, intermediateNameForBase, recordingBaseName } from './takeNaming';

const format: ProjectFormat = { resolution: '1080p30', width: 1920, height: 1080, fps: 30, layout: 'pip-br' };
const enc = (s: string) => new TextEncoder().encode(s);

const okClose: CloseFn = async (bytes, expected) => ({
  mp4Bytes: enc(`mp4(${bytes.byteLength})`),
  durationSec: expected || 30,
  verified: true,
  problems: [],
});

describe('the recording counter in the project file', () => {
  it('starts at 1 in a new project', () => {
    expect(createProjectManifest('H', format, 'p1', 0).nextTakeNumber).toBe(1);
  });

  it('allocates in sequence and the advance survives a serialize/parse round trip', () => {
    let manifest = createProjectManifest('H', format, 'p1', 0);
    const first = allocateTakeNumber(manifest);
    expect(first.number).toBe(1);
    manifest = parseManifest(serializeManifest(first.manifest));
    const second = allocateTakeNumber(manifest);
    expect(second.number).toBe(2);
    expect(second.manifest.nextTakeNumber).toBe(3);
  });

  it('never reuses a number after a recording is deleted', () => {
    let manifest = createProjectManifest('H', format, 'p1', 0);
    const first = allocateTakeNumber(manifest);
    manifest = registerIntermediateTake(first.manifest, 'take-a', 30, 100, 10);
    // The recording is deleted (its take leaves the project entirely).
    manifest = { ...manifest, takes: manifest.takes.filter((t) => t.id !== 'take-a') };
    const next = allocateTakeNumber(manifest);
    expect(next.number).toBe(2);
  });

  it('initialises a pre-existing project above the counters its file names already carry', () => {
    const manifest = {
      ...createProjectManifest('H', format, 'p1', 0),
      nextTakeNumber: undefined,
      takes: [
        {
          id: 'take-a',
          intermediateFile: 'CHE234Homework2-4.partial.webm',
          closedFile: 'CHE234Homework2-4.mp4',
          durationSec: 30,
          sizeBytes: 100,
          status: 'closed' as const,
          createdAt: 10,
        },
      ],
    };
    const parsed = parseManifest(serializeManifest(manifest as never));
    expect(parsed.nextTakeNumber).toBe(5);
  });

  it('initialises a pre-existing project with old take-id names at take count + 1', () => {
    expect(
      initialNextTakeNumber([
        {
          id: 'take-a',
          intermediateFile: 'take-a.partial.webm',
          closedFile: 'take-a.mp4',
          durationSec: 30,
          sizeBytes: 100,
          status: 'closed',
          createdAt: 10,
        },
        {
          id: 'take-b',
          intermediateFile: 'take-b.partial.webm',
          closedFile: 'take-b.mp4',
          durationSec: 30,
          sizeBytes: 100,
          status: 'closed',
          createdAt: 20,
        },
      ]),
    ).toBe(3);
  });
});

describe('folder-and-counter file names through the lifecycle', () => {
  it('a take registered under its folder-and-counter names closes to the matching MP4 name', async () => {
    const store = new MemoryProjectStore();
    const base = recordingBaseName('CHE 234 - Homework 2', 1);
    let manifest = createProjectManifest('H', format, 'p1', 0);
    manifest = registerIntermediateTake(manifest, 'take-a', 30, 100, 10, {
      intermediateFile: intermediateNameForBase(base),
      closedFile: closedNameForBase(base),
    });
    expect(manifest.takes[0].id).toBe('take-a');
    expect(manifest.takes[0].closedFile).toBe('CHE234Homework2-1.mp4');
    await store.writeFile('CHE234Homework2-1.partial.webm', enc('webm-bytes'));
    await writeFileAtomic(store, MANIFEST_FILENAME, serializeManifest(manifest));

    const { manifest: updated, outcome } = await closeTakeInStore(store, manifest, 'take-a', okClose);
    expect(outcome.closed).toBe(true);
    expect(updated.takes[0].status).toBe('closed');
    const names = await store.listFiles();
    expect(names).toContain('CHE234Homework2-1.mp4');
    expect(names).not.toContain('CHE234Homework2-1.partial.webm');
  });

  it('a recovered orphan under folder-and-counter names keeps the manifest take id and closes to its recorded MP4 name', async () => {
    const store = new MemoryProjectStore();
    const base = recordingBaseName('my homework', 2);
    let manifest = createProjectManifest('H', format, 'p1', 0);
    manifest = registerIntermediateTake(manifest, 'take-b', 30, 100, 10, {
      intermediateFile: intermediateNameForBase(base),
      closedFile: closedNameForBase(base),
    });
    await store.writeFile('MyHomework-2.partial.webm', enc('crashed webm'));
    await writeFileAtomic(store, MANIFEST_FILENAME, serializeManifest(manifest));

    const { manifest: updated, recovered } = await recoverOrphansInStore(store, okClose);
    expect(recovered.map((t) => t.id)).toEqual(['take-b']);
    expect(recovered[0].closedFile).toBe('MyHomework-2.mp4');
    expect(updated?.takes.find((t) => t.id === 'take-b')?.status).toBe('recovered');
    const names = await store.listFiles();
    expect(names).toContain('MyHomework-2.mp4');
    expect(names).not.toContain('MyHomework-2.partial.webm');
  });

  it('skips counters already present in existing disk file names', () => {
    const manifest = createProjectManifest('H', format, 'p1', 0);
    const alloc = allocateTakeNumber(manifest, [
      'CHE234Homework2-1.mp4',
      'CHE234Homework2-4.partial.webm',
      'unrelated.txt',
    ]);
    expect(alloc.number).toBe(5);
    expect(alloc.manifest.nextTakeNumber).toBe(6);
  });
});
