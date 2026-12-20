/**
 * Take identity that survives filenames, for the combined Best Take
 * app. A take is matched back to its file on disk by, in priority
 * order:
 *
 * 1. the take id embedded in the MP4's metadata comment tag
 *    (`encodeTakeIdTag` / `decodeTakeIdTag`),
 * 2. a content fingerprint recorded in the manifest (`fingerprint`),
 * 3. the filename recorded in the manifest.
 *
 * So a student (or a file manager) renaming a take's MP4 outside the
 * app does not lose the take: it is found again, and reported as
 * renamed. All functions here are pure.
 */

import { takeIdentity, type ManifestTake } from './project';

/**
 * Prefix of the string written into the MP4 `comment` metadata tag
 * (mediabunny `MetadataTags.comment`) to embed a take's identity.
 */
export const TAKE_ID_TAG_PREFIX = 'besttake-take-id:';

/** The comment-tag value that embeds `takeId` in a closed MP4. */
export function encodeTakeIdTag(takeId: string): string {
  return `${TAKE_ID_TAG_PREFIX}${takeId}`;
}

/**
 * Reads a take id back out of a file's metadata tags. Returns null
 * when the comment tag is absent, is not a Best Take tag, or carries
 * an empty id.
 */
export function decodeTakeIdTag(tags: { comment?: string }): string | null {
  const comment = tags?.comment;
  if (typeof comment !== 'string' || !comment.startsWith(TAKE_ID_TAG_PREFIX)) {
    return null;
  }
  const id = comment.slice(TAKE_ID_TAG_PREFIX.length).trim();
  return id ? id : null;
}

const FNV_OFFSET_BASIS = 0x811c9dc5;
const FNV_PRIME = 0x01000193;
const SAMPLE_BYTES = 64 * 1024;

function fnv1aStep(hash: number, byte: number): number {
  return Math.imul(hash ^ byte, FNV_PRIME) >>> 0;
}

function fnv1aText(hash: number, text: string): number {
  let h = hash;
  for (let i = 0; i < text.length; i += 1) {
    h = fnv1aStep(h, text.charCodeAt(i) & 0xff);
  }
  return h;
}

/**
 * A deterministic content fingerprint of a closed file: FNV-1a
 * (32-bit) over the file's size, its duration (rounded to
 * milliseconds), and a byte sample — the first 64 KiB and the last
 * 64 KiB of `bytes`. When `bytes` is at most 128 KiB the whole buffer
 * is hashed once instead of sampling it twice. `bytes` is the file's
 * content (or a buffer holding at least its first and last 64 KiB);
 * `sizeBytes` and `durationSec` are the file's recorded size and
 * duration, mixed in so two files with identical sampled bytes but
 * different lengths or durations still differ.
 *
 * The result is a fallback identifier, not a cryptographic hash:
 * stable across runs and machines, cheap to compute, and good enough
 * to recognise a renamed file.
 */
export function fingerprint(bytes: Uint8Array, durationSec: number, sizeBytes: number): string {
  let hash = FNV_OFFSET_BASIS;
  hash = fnv1aText(hash, `besttake-fp|${sizeBytes}|${Math.round(durationSec * 1000)}|`);
  if (bytes.length <= SAMPLE_BYTES * 2) {
    for (let i = 0; i < bytes.length; i += 1) hash = fnv1aStep(hash, bytes[i]);
  } else {
    for (let i = 0; i < SAMPLE_BYTES; i += 1) hash = fnv1aStep(hash, bytes[i]);
    for (let i = bytes.length - SAMPLE_BYTES; i < bytes.length; i += 1) {
      hash = fnv1aStep(hash, bytes[i]);
    }
  }
  return `fnv1a-${hash.toString(16).padStart(8, '0')}`;
}

/**
 * Computes the same fingerprint as {@link fingerprint} directly from a
 * `Blob` / `File`, reading only the first and last 64 KiB instead of
 * buffering the whole file in RAM.
 */
export async function fingerprintBlob(blob: Blob, durationSec: number): Promise<string> {
  if (blob.size <= SAMPLE_BYTES * 2) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    return fingerprint(bytes, durationSec, blob.size);
  }
  const [headBuf, tailBuf] = await Promise.all([
    blob.slice(0, SAMPLE_BYTES).arrayBuffer(),
    blob.slice(blob.size - SAMPLE_BYTES).arrayBuffer(),
  ]);
  const sample = new Uint8Array(SAMPLE_BYTES * 2);
  sample.set(new Uint8Array(headBuf), 0);
  sample.set(new Uint8Array(tailBuf), SAMPLE_BYTES);
  return fingerprint(sample, durationSec, blob.size);
}

/** A file found in a project folder, with whatever identity could be read from it. */
export interface ScannedTakeFile {
  name: string;
  sizeBytes: number;
  durationSec: number;
  /** Take id decoded from the file's embedded tag, when readable. */
  embeddedId?: string;
  /** Content fingerprint computed from the file, when computed. */
  fingerprint?: string;
}

export type TakeMatchMethod = 'embeddedId' | 'fingerprint' | 'filename';

export interface TakeFileMatch {
  takeId: string;
  status: 'found' | 'missing';
  /** The file's current name on disk, when found. */
  fileName?: string;
  /** True when the found file's name differs from the recorded closed file. */
  renamed: boolean;
  /** How the file was matched, when found. */
  matchedBy?: TakeMatchMethod;
}

/**
 * Matches each take to at most one file, and each file to at most one
 * take. Matching runs in priority passes across all takes — every
 * embedded-id match is claimed before any fingerprint match, and
 * every fingerprint match before any filename match — so a strong
 * match is never stolen by a weaker one. A found file whose name
 * differs from the take's recorded `closedFile` is `renamed: true`.
 */
export function matchFilesToTakes(
  takes: readonly ManifestTake[],
  files: readonly ScannedTakeFile[],
): TakeFileMatch[] {
  const claimed = new Set<number>();
  const byTake = new Map<string, { file: ScannedTakeFile; matchedBy: TakeMatchMethod }>();

  const claim = (take: ManifestTake, fileIndex: number, matchedBy: TakeMatchMethod) => {
    claimed.add(fileIndex);
    byTake.set(take.id, { file: files[fileIndex], matchedBy });
  };

  const passes: Array<{
    matchedBy: TakeMatchMethod;
    matches: (take: ManifestTake, file: ScannedTakeFile) => boolean;
  }> = [
    {
      matchedBy: 'embeddedId',
      matches: (take, file) => file.embeddedId !== undefined && file.embeddedId === takeIdentity(take),
    },
    {
      matchedBy: 'fingerprint',
      matches: (take, file) =>
        take.fingerprint !== undefined && file.fingerprint !== undefined && file.fingerprint === take.fingerprint,
    },
    {
      matchedBy: 'filename',
      matches: (take, file) => file.name === take.closedFile,
    },
  ];

  for (const pass of passes) {
    for (const take of takes) {
      if (byTake.has(take.id)) continue;
      const fileIndex = files.findIndex((file, i) => !claimed.has(i) && pass.matches(take, file));
      if (fileIndex >= 0) claim(take, fileIndex, pass.matchedBy);
    }
  }

  return takes.map((take) => {
    const hit = byTake.get(take.id);
    if (!hit) return { takeId: take.id, status: 'missing' as const, renamed: false };
    return {
      takeId: take.id,
      status: 'found' as const,
      fileName: hit.file.name,
      renamed: hit.file.name !== take.closedFile,
      matchedBy: hit.matchedBy,
    };
  });
}
