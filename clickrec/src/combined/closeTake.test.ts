import { describe, expect, it } from 'vitest';
import { MemoryProjectStore, parseManifest, readTextFile, serializeManifest, writeFileAtomic, createProjectManifest, MANIFEST_FILENAME, type ProjectFormat } from './project';
import { closeTakeInStore, recoverOrphansInStore, registerIntermediateTake, type CloseFn } from './closeTake';
import { closedFileFor, intermediateFileFor } from './lifecycle';

const format: ProjectFormat = { resolution: '1080p30', width: 1920, height: 1080, fps: 30, layout: 'pip-br' };
const enc = (s: string) => new TextEncoder().encode(s);

const okClose: CloseFn = async (bytes, expected) => ({
  mp4Bytes: enc(`mp4(${bytes.byteLength})`),
  durationSec: expected || 30,
  verified: true,
  problems: [],
});
const unverifiedClose: CloseFn = async () => ({
  mp4Bytes: enc('mp4'),
  durationSec: 3,
  verified: false,
  problems: ['duration mismatch'],
});

describe('closeTakeInStore', () => {
  it('writes the MP4, marks the take closed in the manifest, and removes the intermediate', async () => {
    const store = new MemoryProjectStore();
    let manifest = createProjectManifest('H', format, 'p1', 0);
    manifest = registerIntermediateTake(manifest, 'take-a', 30, 100, 10);
    await store.writeFile(intermediateFileFor('take-a'), enc('webm-bytes'));
    await writeFileAtomic(store, MANIFEST_FILENAME, serializeManifest(manifest));

    const { manifest: updated, outcome } = await closeTakeInStore(store, manifest, 'take-a', okClose);
    expect(outcome.closed).toBe(true);
    expect(updated.takes[0].status).toBe('closed');
    const names = await store.listFiles();
    expect(names).toContain(closedFileFor('take-a'));
    expect(names).not.toContain(intermediateFileFor('take-a'));
    const saved = parseManifest((await readTextFile(store, MANIFEST_FILENAME)) as string);
    expect(saved.takes[0].status).toBe('closed');
  });

  it('keeps the intermediate and the manifest entry when the close does not verify', async () => {
    const store = new MemoryProjectStore();
    let manifest = createProjectManifest('H', format, 'p1', 0);
    manifest = registerIntermediateTake(manifest, 'take-a', 30, 100, 10);
    await store.writeFile(intermediateFileFor('take-a'), enc('webm-bytes'));
    const { manifest: updated, outcome } = await closeTakeInStore(store, manifest, 'take-a', unverifiedClose);
    expect(outcome.closed).toBe(false);
    expect(outcome.problems).toContain('duration mismatch');
    expect(updated.takes[0].status).toBe('intermediate');
    expect(await store.listFiles()).toContain(intermediateFileFor('take-a'));
  });
});

describe('recoverOrphansInStore', () => {
  it('closes an orphan the manifest never recorded and registers it as recovered', async () => {
    const store = new MemoryProjectStore();
    const manifest = createProjectManifest('H', format, 'p1', 0);
    await writeFileAtomic(store, MANIFEST_FILENAME, serializeManifest(manifest));
    await store.writeFile(intermediateFileFor('take-lost'), enc('crashed webm'));

    const { manifest: updated, recovered, problems } = await recoverOrphansInStore(store, okClose, 99);
    expect(problems).toEqual([]);
    expect(recovered).toHaveLength(1);
    expect(recovered[0].id).toBe('take-lost');
    expect(recovered[0].status).toBe('recovered');
    expect(updated?.takes.map((t) => t.id)).toContain('take-lost');
    const names = await store.listFiles();
    expect(names).toContain(closedFileFor('take-lost'));
    expect(names).not.toContain(intermediateFileFor('take-lost'));
  });

  it('leaves an orphan in place and reports it when closing fails', async () => {
    const store = new MemoryProjectStore();
    await store.writeFile(intermediateFileFor('take-lost'), enc('crashed webm'));
    const { recovered, problems } = await recoverOrphansInStore(store, unverifiedClose, 99);
    expect(recovered).toEqual([]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('take-lost');
    expect(await store.listFiles()).toContain(intermediateFileFor('take-lost'));
  });
});
