import { describe, expect, it } from 'vitest';
import {
  MemoryProjectStore,
  parseManifest,
  readTextFile,
  serializeManifest,
  writeFileAtomic,
  createProjectManifest,
  MANIFEST_FILENAME,
  type ProjectFormat,
  type ProjectManifest,
} from './project';
import {
  closeCleanMainTakeInStore,
  closeTakeInStore,
  reconcileAndRecoverCleanMain,
  reconcileStuckIntermediates,
  recoverOrphansInStore,
  registerIntermediateTake,
  type CloseBlobFn,
  type CloseFn,
} from './closeTake';
import { closedFileFor, intermediateFileFor } from './lifecycle';

const format: ProjectFormat = {
  resolution: '1080p30',
  width: 1920,
  height: 1080,
  fps: 30,
  layout: 'pip-br',
};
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

    const { manifest: updated, outcome } = await closeTakeInStore(
      store,
      manifest,
      'take-a',
      okClose,
    );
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
    const { manifest: updated, outcome } = await closeTakeInStore(
      store,
      manifest,
      'take-a',
      unverifiedClose,
    );
    expect(outcome.closed).toBe(false);
    expect(outcome.problems).toContain('duration mismatch');
    expect(updated.takes[0].status).toBe('intermediate');
    expect(await store.listFiles()).toContain(intermediateFileFor('take-a'));
  });

  it('preserves concurrently registered takes when closing Take 4 via commitManifest', async () => {
    const store = new MemoryProjectStore();
    let latestManifest: ProjectManifest = createProjectManifest('H', format, 'p1', 0);
    latestManifest = registerIntermediateTake(latestManifest, 'take-4', 10, 100, 40, {
      intermediateFile: 'CHE3022HW1-4.partial.webm',
      closedFile: 'CHE3022HW1-4.mp4',
    });
    const staleManifest = latestManifest;
    await store.writeFile('CHE3022HW1-4.partial.webm', enc('take-4-webm'));
    await writeFileAtomic(store, MANIFEST_FILENAME, serializeManifest(latestManifest));

    let resolveTranscode!: () => void;
    const delayedClose: CloseFn = async () => {
      await new Promise<void>((res) => {
        resolveTranscode = res;
      });
      return {
        mp4Bytes: enc('take-4-mp4'),
        durationSec: 10.2,
        verified: true,
        problems: [],
      };
    };

    const closePromise = closeTakeInStore(store, staleManifest, 'take-4', delayedClose, 100, {
      commitManifest: async (apply) => {
        latestManifest = apply(latestManifest);
        await writeFileAtomic(store, MANIFEST_FILENAME, serializeManifest(latestManifest));
        return latestManifest;
      },
    });

    // Wait a tick for transcode to start, then simulate user starting Take 5 while Take 4 transcodes.
    await new Promise((r) => setTimeout(r, 10));
    latestManifest = registerIntermediateTake(latestManifest, 'take-5', 6, 80, 50, {
      intermediateFile: 'CHE3022HW1-5.partial.webm',
      closedFile: 'CHE3022HW1-5.mp4',
    });
    await writeFileAtomic(store, MANIFEST_FILENAME, serializeManifest(latestManifest));

    resolveTranscode();
    const { manifest: merged, outcome } = await closePromise;

    expect(outcome.closed).toBe(true);
    expect(merged.takes).toHaveLength(2);
    expect(merged.takes.find((t) => t.id === 'take-4')?.status).toBe('closed');
    expect(merged.takes.find((t) => t.id === 'take-5')?.id).toBe('take-5');
    const saved = parseManifest((await readTextFile(store, MANIFEST_FILENAME)) as string);
    expect(saved.takes).toHaveLength(2);
    expect(saved.takes.find((t) => t.id === 'take-4')?.status).toBe('closed');
    expect(saved.takes.find((t) => t.id === 'take-5')).toBeDefined();
  });
});

describe('reconcileStuckIntermediates', () => {
  it('promotes a stuck intermediate with a valid MP4 and removes its leftover .partial.webm', async () => {
    const store = new MemoryProjectStore();
    let manifest = createProjectManifest('CHE3022HW1', format, 'p1', 0);
    manifest = registerIntermediateTake(manifest, 'take-4', 10, 100, 40, {
      intermediateFile: 'CHE3022HW1-4.partial.webm',
      closedFile: 'CHE3022HW1-4.mp4',
    });
    await store.writeFile('CHE3022HW1-4.mp4', enc('valid-mp4-bytes'));
    await store.writeFile('CHE3022HW1-4.partial.webm', enc('leftover-webm'));
    await writeFileAtomic(store, MANIFEST_FILENAME, serializeManifest(manifest));

    const outcome = await reconcileStuckIntermediates(
      store,
      manifest,
      async (_s, name) =>
        name === 'CHE3022HW1-4.mp4'
          ? { sizeBytes: 15, durationSec: 10.1, fingerprint: 'fp-4' }
          : null,
      200,
    );

    expect(outcome.healedTakeIds).toEqual(['take-4']);
    expect(outcome.cleanedIntermediates).toEqual(['CHE3022HW1-4.partial.webm']);
    expect(outcome.manifest.takes[0].status).toBe('closed');
    expect(outcome.manifest.takes[0].fingerprint).toBe('fp-4');
    const names = await store.listFiles();
    expect(names).toContain('CHE3022HW1-4.mp4');
    expect(names).not.toContain('CHE3022HW1-4.partial.webm');
    const saved = parseManifest((await readTextFile(store, MANIFEST_FILENAME)) as string);
    expect(saved.takes[0].status).toBe('closed');
  });

  it('removes a corrupt or empty MP4 so orphan recovery can re-close its .partial.webm', async () => {
    const store = new MemoryProjectStore();
    let manifest = createProjectManifest('CHE3022HW1', format, 'p1', 0);
    manifest = registerIntermediateTake(manifest, 'take-4', 10, 100, 40, {
      intermediateFile: 'CHE3022HW1-4.partial.webm',
      closedFile: 'CHE3022HW1-4.mp4',
    });
    await store.writeFile('CHE3022HW1-4.mp4', new Uint8Array(0));
    await store.writeFile('CHE3022HW1-4.partial.webm', enc('valid-webm'));
    await writeFileAtomic(store, MANIFEST_FILENAME, serializeManifest(manifest));

    const outcome = await reconcileStuckIntermediates(
      store,
      manifest,
      async () => ({ sizeBytes: 0, durationSec: null }),
      200,
    );

    expect(outcome.healedTakeIds).toEqual([]);
    const names = await store.listFiles();
    expect(names).not.toContain('CHE3022HW1-4.mp4');
    expect(names).toContain('CHE3022HW1-4.partial.webm');
  });

  it('cleans up leftover .partial.webm files for already-closed takes', async () => {
    const store = new MemoryProjectStore();
    let manifest = createProjectManifest('CHE3022HW1', format, 'p1', 0);
    manifest = registerIntermediateTake(manifest, 'take-4', 10, 100, 40, {
      intermediateFile: 'CHE3022HW1-4.partial.webm',
      closedFile: 'CHE3022HW1-4.mp4',
    });
    manifest = {
      ...manifest,
      takes: [{ ...manifest.takes[0], status: 'closed', sizeBytes: 500 }],
    };
    await store.writeFile('CHE3022HW1-4.mp4', enc('valid-mp4-bytes'));
    await store.writeFile('CHE3022HW1-4.partial.webm', enc('stale-partial'));
    await writeFileAtomic(store, MANIFEST_FILENAME, serializeManifest(manifest));

    const outcome = await reconcileStuckIntermediates(store, manifest, async () => null, 200);
    expect(outcome.cleanedIntermediates).toEqual(['CHE3022HW1-4.partial.webm']);
    expect(await store.listFiles()).not.toContain('CHE3022HW1-4.partial.webm');
  });
});

describe('recoverOrphansInStore', () => {
  it('closes an orphan the manifest never recorded and registers it as recovered', async () => {
    const store = new MemoryProjectStore();
    const manifest = createProjectManifest('H', format, 'p1', 0);
    await writeFileAtomic(store, MANIFEST_FILENAME, serializeManifest(manifest));
    await store.writeFile(intermediateFileFor('take-lost'), enc('crashed webm'));

    const { manifest: updated, recovered, problems } = await recoverOrphansInStore(
      store,
      okClose,
      99,
    );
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

describe('closeCleanMainTakeInStore & reconcileAndRecoverCleanMain', () => {
  const okBlobClose: CloseBlobFn = async (blob, expected) => ({
    mp4Bytes: enc(`mp4(${blob.size})`),
    durationSec: expected || 15,
    verified: true,
    problems: [],
  });
  const failBlobClose: CloseBlobFn = async () => ({
    mp4Bytes: enc('bad'),
    durationSec: 1,
    verified: false,
    problems: ['clean-main duration mismatch'],
  });

  it('closes clean-main MP4 in cleanStore, sets cleanMainStatus=closed in root manifest, and removes intermediate', async () => {
    const rootStore = new MemoryProjectStore();
    const cleanStore = new MemoryProjectStore();
    let manifest = createProjectManifest('H', format, 'p1', 0);
    manifest = registerIntermediateTake(manifest, 'take-1', 15, 200, 10, {
      intermediateFile: 'HW-1.partial.webm',
      closedFile: 'HW-1.mp4',
      cleanMainFile: 'HW-1.mp4',
      cleanMainIntermediateFile: 'HW-1.partial.webm',
      cleanMainStatus: 'intermediate',
    });
    await cleanStore.writeFile('HW-1.partial.webm', enc('clean-webm-bytes'));
    await writeFileAtomic(rootStore, MANIFEST_FILENAME, serializeManifest(manifest));

    const { manifest: updated, outcome } = await closeCleanMainTakeInStore(
      cleanStore,
      rootStore,
      manifest,
      'take-1',
      okBlobClose,
      100,
    );
    expect(outcome.closed).toBe(true);
    expect(updated.takes[0].cleanMainStatus).toBe('closed');
    expect(await cleanStore.listFiles()).toEqual(['HW-1.mp4']);
  });

  it('marks cleanMainStatus=unavailable without touching primary take if clean-main conversion fails', async () => {
    const rootStore = new MemoryProjectStore();
    const cleanStore = new MemoryProjectStore();
    let manifest = createProjectManifest('H', format, 'p1', 0);
    manifest = registerIntermediateTake(manifest, 'take-1', 15, 200, 10, {
      intermediateFile: 'HW-1.partial.webm',
      closedFile: 'HW-1.mp4',
      cleanMainFile: 'HW-1.mp4',
      cleanMainIntermediateFile: 'HW-1.partial.webm',
      cleanMainStatus: 'intermediate',
    });
    manifest = {
      ...manifest,
      takes: [{ ...manifest.takes[0], status: 'closed' }],
    };
    await cleanStore.writeFile('HW-1.partial.webm', enc('bad-clean-webm'));
    await writeFileAtomic(rootStore, MANIFEST_FILENAME, serializeManifest(manifest));

    const { manifest: updated, outcome } = await closeCleanMainTakeInStore(
      cleanStore,
      rootStore,
      manifest,
      'take-1',
      failBlobClose,
      100,
    );
    expect(outcome.closed).toBe(false);
    expect(updated.takes[0].status).toBe('closed');
    expect(updated.takes[0].cleanMainStatus).toBe('unavailable');
  });

  it('heals stuck valid MP4 and recovers orphan intermediate in CleanMainSource', async () => {
    const rootStore = new MemoryProjectStore();
    const cleanStore = new MemoryProjectStore();
    let manifest = createProjectManifest('H', format, 'p1', 0);
    manifest = registerIntermediateTake(manifest, 'take-1', 15, 200, 10, {
      intermediateFile: 'HW-1.partial.webm',
      closedFile: 'HW-1.mp4',
      cleanMainFile: 'HW-1.mp4',
      cleanMainIntermediateFile: 'HW-1.partial.webm',
      cleanMainStatus: 'intermediate',
    });
    manifest = registerIntermediateTake(manifest, 'take-2', 20, 300, 20, {
      intermediateFile: 'HW-2.partial.webm',
      closedFile: 'HW-2.mp4',
      cleanMainFile: 'HW-2.mp4',
      cleanMainIntermediateFile: 'HW-2.partial.webm',
      cleanMainStatus: 'intermediate',
    });
    await cleanStore.writeFile('HW-1.mp4', enc('valid-clean-mp4'));
    await cleanStore.writeFile('HW-1.partial.webm', enc('leftover'));
    await cleanStore.writeFile('HW-2.partial.webm', enc('orphan-clean-webm'));
    await writeFileAtomic(rootStore, MANIFEST_FILENAME, serializeManifest(manifest));

    const outcome = await reconcileAndRecoverCleanMain(
      cleanStore,
      rootStore,
      manifest,
      async (_s, name) =>
        name === 'HW-1.mp4' ? { sizeBytes: 15, durationSec: 15 } : null,
      okBlobClose,
      500,
    );
    expect(outcome.healedTakeIds).toEqual(['take-1']);
    expect(outcome.recoveredTakeIds).toEqual(['take-2']);
    expect(outcome.problems).toEqual([]);
    expect(outcome.manifest.takes.map((t) => t.cleanMainStatus)).toEqual(['closed', 'closed']);
    const files = await cleanStore.listFiles();
    expect(files.sort()).toEqual(['HW-1.mp4', 'HW-2.mp4']);
  });
});
