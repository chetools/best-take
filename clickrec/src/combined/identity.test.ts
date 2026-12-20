import { describe, expect, it } from 'vitest';
import {
  TAKE_ID_TAG_PREFIX,
  decodeTakeIdTag,
  encodeTakeIdTag,
  fingerprint,
  fingerprintBlob,
  matchFilesToTakes,
  type ScannedTakeFile,
} from './identity';
import type { ManifestTake } from './project';

function take(partial: Partial<ManifestTake> & { id: string }): ManifestTake {
  return {
    intermediateFile: `${partial.id}.partial.webm`,
    closedFile: `${partial.id}.mp4`,
    durationSec: 30,
    sizeBytes: 1000,
    status: 'closed',
    createdAt: 0,
    markers: [],
    identity: partial.id,
    ...partial,
  };
}

describe('take id metadata tag', () => {
  it('round-trips a take id through the comment tag', () => {
    const tag = encodeTakeIdTag('take-abc');
    expect(tag.startsWith(TAKE_ID_TAG_PREFIX)).toBe(true);
    expect(decodeTakeIdTag({ comment: tag })).toBe('take-abc');
  });

  it('returns null for absent, foreign, or empty tags', () => {
    expect(decodeTakeIdTag({})).toBeNull();
    expect(decodeTakeIdTag({ comment: 'a student comment' })).toBeNull();
    expect(decodeTakeIdTag({ comment: TAKE_ID_TAG_PREFIX })).toBeNull();
  });
});

describe('fingerprint', () => {
  const bytes = new TextEncoder().encode('hello best take');

  it('is deterministic for identical inputs', () => {
    expect(fingerprint(bytes, 30, 1000)).toBe(fingerprint(bytes.slice(), 30, 1000));
  });

  it('changes with content, duration, or size', () => {
    const base = fingerprint(bytes, 30, 1000);
    expect(fingerprint(new TextEncoder().encode('hello best takf'), 30, 1000)).not.toBe(base);
    expect(fingerprint(bytes, 31, 1000)).not.toBe(base);
    expect(fingerprint(bytes, 30, 1001)).not.toBe(base);
  });

  it('samples the head and tail of large buffers', () => {
    const big = new Uint8Array(200 * 1024).fill(7);
    const headChanged = big.slice();
    headChanged[0] = 9;
    const tailChanged = big.slice();
    tailChanged[big.length - 1] = 9;
    const middleChanged = big.slice();
    middleChanged[100 * 1024] = 9; // outside both 64 KiB samples
    const base = fingerprint(big, 10, big.length);
    expect(fingerprint(headChanged, 10, big.length)).not.toBe(base);
    expect(fingerprint(tailChanged, 10, big.length)).not.toBe(base);
    expect(fingerprint(middleChanged, 10, big.length)).toBe(base);
  });

  it('fingerprintBlob matches fingerprint for both small and >128 KiB blobs', async () => {
    expect(await fingerprintBlob(new Blob([bytes]), 30)).toBe(
      fingerprint(bytes, 30, bytes.byteLength),
    );
    const big = new Uint8Array(200 * 1024);
    for (let i = 0; i < big.length; i += 1) big[i] = i & 0xff;
    expect(await fingerprintBlob(new Blob([big]), 12.345)).toBe(
      fingerprint(big, 12.345, big.byteLength),
    );
  });
});

describe('matchFilesToTakes', () => {
  it('matches a file renamed externally by its embedded id, renamed=true', () => {
    const takes = [take({ id: 'take-a' })];
    const files: ScannedTakeFile[] = [
      { name: 'My Homework Final.mp4', sizeBytes: 1000, durationSec: 30, embeddedId: 'take-a' },
    ];
    const [match] = matchFilesToTakes(takes, files);
    expect(match).toEqual({
      takeId: 'take-a',
      status: 'found',
      fileName: 'My Homework Final.mp4',
      renamed: true,
      matchedBy: 'embeddedId',
    });
  });

  it('reports a take whose file is absent as missing', () => {
    const takes = [take({ id: 'take-a' }), take({ id: 'take-b' })];
    const files: ScannedTakeFile[] = [
      { name: 'take-a.mp4', sizeBytes: 1000, durationSec: 30, embeddedId: 'take-a' },
    ];
    const matches = matchFilesToTakes(takes, files);
    expect(matches[0].status).toBe('found');
    expect(matches[0].renamed).toBe(false);
    expect(matches[1]).toEqual({ takeId: 'take-b', status: 'missing', renamed: false });
  });

  it('matches two present files to their two takes', () => {
    const takes = [take({ id: 'take-a' }), take({ id: 'take-b' })];
    const files: ScannedTakeFile[] = [
      { name: 'take-b.mp4', sizeBytes: 1000, durationSec: 30 },
      { name: 'take-a.mp4', sizeBytes: 1000, durationSec: 30 },
    ];
    const matches = matchFilesToTakes(takes, files);
    expect(matches.map((m) => [m.takeId, m.fileName, m.matchedBy])).toEqual([
      ['take-a', 'take-a.mp4', 'filename'],
      ['take-b', 'take-b.mp4', 'filename'],
    ]);
  });

  it('falls back to the fingerprint when no embedded id can be read', () => {
    const fp = fingerprint(new TextEncoder().encode('content'), 30, 1000);
    const takes = [take({ id: 'take-a', fingerprint: fp })];
    const files: ScannedTakeFile[] = [
      { name: 'renamed.mp4', sizeBytes: 1000, durationSec: 30, fingerprint: fp },
    ];
    const [match] = matchFilesToTakes(takes, files);
    expect(match.status).toBe('found');
    expect(match.matchedBy).toBe('fingerprint');
    expect(match.renamed).toBe(true);
  });

  it('gives an embedded-id match priority over a filename match for the same file', () => {
    // The file on disk carries take-b's embedded id but sits at
    // take-a's recorded filename: it belongs to take-b.
    const takes = [take({ id: 'take-a' }), take({ id: 'take-b' })];
    const files: ScannedTakeFile[] = [
      { name: 'take-a.mp4', sizeBytes: 1000, durationSec: 30, embeddedId: 'take-b' },
    ];
    const matches = matchFilesToTakes(takes, files);
    expect(matches[1]).toMatchObject({ status: 'found', fileName: 'take-a.mp4', matchedBy: 'embeddedId', renamed: true });
    expect(matches[0].status).toBe('missing');
  });

  it('never claims one file for two takes', () => {
    const takes = [take({ id: 'take-a' }), take({ id: 'take-b', closedFile: 'take-a.mp4' })];
    const files: ScannedTakeFile[] = [{ name: 'take-a.mp4', sizeBytes: 1, durationSec: 1 }];
    const found = matchFilesToTakes(takes, files).filter((m) => m.status === 'found');
    expect(found).toHaveLength(1);
  });
});
