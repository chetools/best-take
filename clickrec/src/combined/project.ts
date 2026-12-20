/**
 * The combined Best Take app's project model: a versioned manifest
 * stored in the project's subfolder of the granted recordings folder.
 *
 * Design rules (see clickrec/FORK.md, "Combined app"):
 * - Takes are identified by stable unique ids, never by filename alone;
 *   filenames are derived from the id.
 * - The recording format is locked at the first take; a later sitting
 *   whose setup differs produces a warning, not a silent mix.
 * - Takes are found through the manifest; a file the manifest lists
 *   but the folder no longer holds is reported missing by name.
 * - Every manifest/project write goes through
 *   `writeFileAtomic` (write to `<name>.tmp`, then rename), so a crash
 *   mid-save leaves the old version or the new one, never a truncated
 *   file.
 */

import { counterFromRecordingFileName } from './takeNaming';

export interface ProjectFormat {
  resolution: '1080p30' | '720p30';
  width: number;
  height: number;
  /** Locked export/record frame rate. */
  fps: 30;
  /** Compositor layout identifier (e.g. 'pip-br', 'side-by-side'). */
  layout: string;
}

export type TakeStatus = 'intermediate' | 'closed' | 'recovered';

export type MarkerSource = 'manual';

/** A point of interest inside one take, addressed by take id + time. */
export interface TakeMarker {
  id: string;
  /** Seconds from the start of the take this marker belongs to. */
  timeSec: number;
  source: MarkerSource;
}

/**
 * One span of the compiled (edited) video. Segments are the timeline:
 * their array order in `ProjectManifest.timeline` is the playback
 * order. A segment references its take by id and by in/out times
 * inside that take — never by filename, so a renamed file does not
 * break the edit.
 */
export interface TimelineSegment {
  id: string;
  takeId: string;
  /** In-point, seconds inside the take. */
  startSec: number;
  /** Out-point, seconds inside the take (exclusive). */
  endSec: number;
  /** Excluded segments stay in the project but are left out of exports. */
  included: boolean;
}

export type CleanMainStatus =
  | 'intermediate'
  | 'closed'
  | 'unavailable'
  | 'same-as-primary';

export interface TakePipSnapshot {
  timeSec: number;
  preset: 'bottom-right' | 'side-by-side' | 'main-only';
  freeformRect: { x: number; y: number; w: number; h: number };
  swapped: boolean;
  hasSecondary: boolean;
}

export interface ManifestTake {
  id: string;
  /** Crash-safe WebM intermediate, present until the take is closed. */
  intermediateFile: string;
  /** Closed MP4 for YouTube, present once the take is closed. */
  closedFile: string;
  durationSec: number;
  sizeBytes: number;
  status: TakeStatus;
  createdAt: number;
  /**
   * Markers inside this take. Optional in the type so take records
   * built by older code still type-check; `parseManifest` and
   * `addTake` always populate it (default: no markers).
   */
  markers?: TakeMarker[];
  /**
   * The take id embedded in the closed MP4's metadata (see
   * `identity.ts`). Optional for the same reason as `markers`;
   * populated by `parseManifest`/`addTake` with the take's own id
   * when absent. Read it through `takeIdentity`.
   */
  identity?: string;
  /**
   * Content fingerprint of the closed file (see `identity.ts`),
   * recorded so a file whose embedded id cannot be read can still be
   * matched after a rename. Absent until computed.
   */
  fingerprint?: string;
  /** Clean primary-only MP4 filename inside `CleanMainSource/`. */
  cleanMainFile?: string;
  /** Crash-safe video-only WebM intermediate inside `CleanMainSource/`. */
  cleanMainIntermediateFile?: string;
  /** Lifecycle status of the companion clean primary-only video. */
  cleanMainStatus?: CleanMainStatus;
  /** Timestamped PiP layout transitions recorded during this take. */
  pipHistory?: TakePipSnapshot[];
}

/** The identity embedded in a take's MP4: its recorded identity, else its id. */
export function takeIdentity(take: ManifestTake): string {
  return take.identity ?? take.id;
}

export interface ProjectManifest {
  version: 1;
  kind: 'besttake-project';
  projectId: string;
  name: string;
  createdAt: number;
  format: ProjectFormat;
  takes: ManifestTake[];
  /** Save counter: 0 at creation, +1 on every `saveProject`. */
  revision: number;
  /** Timestamp (ms) of the last save; equals `createdAt` until then. */
  updatedAt: number;
  /** The compiled video: ordered timeline segments (see above). */
  timeline: TimelineSegment[];
  /**
   * The sequence number the next recording made in this project will
   * carry in its file name. It only ever increases: deleting a
   * recording never frees its number, and because it lives in the
   * project file it survives closing and reopening the project,
   * including on another computer. Optional-with-default, as the other
   * later fields: a manifest written before it existed is initialised
   * by `parseManifest` above the numbers its existing recordings
   * already use (see `initialNextTakeNumber`).
   */
  nextTakeNumber?: number;
  /**
   * The Edit & Export panel's full editor session (markers, segments,
   * per-take settings, take order, project settings), stored
   * opaquely: the type lives with the ported ClickCut code
   * (src/clickcut/types/project.ts, SerializedProjectSession). The
   * panel restores from it on open and autosaves every edit here;
   * the manifest's own `timeline` and per-take `markers` are derived
   * from it on the same save (see src/clickcut/editorBridge.ts), so
   * the compiled-video view and the recovery export keep working for
   * projects the panel has never opened. Absent until the panel's
   * first autosave.
   */
  editor?: unknown;
}

export const MANIFEST_FILENAME = 'project.json';
export const BACKUP_FILENAME = 'project.backup.json';
export const CLEAN_MAIN_FOLDER_NAME = 'CleanMainSource';
export const IMAGES_FOLDER_NAME = 'Images';

let fallbackCounter = 0;

/** Stable unique take/project id (time + counter + random suffix). */
export function newStableId(prefix: string, now = Date.now()): string {
  fallbackCounter += 1;
  const random =
    typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function'
      ? Array.from(crypto.getRandomValues(new Uint8Array(4)))
          .map((b) => b.toString(16).padStart(2, '0'))
          .join('')
      : Math.floor(Math.random() * 0xffffffff)
          .toString(16)
          .padStart(8, '0');
  return `${prefix}-${now.toString(36)}-${fallbackCounter.toString(36)}-${random}`;
}

export function createProjectManifest(
  name: string,
  format: ProjectFormat,
  projectId: string = newStableId('project'),
  createdAt: number = Date.now(),
): ProjectManifest {
  return {
    version: 1,
    kind: 'besttake-project',
    projectId,
    name,
    createdAt,
    format: { ...format },
    takes: [],
    revision: 0,
    updatedAt: createdAt,
    timeline: [],
    nextTakeNumber: 1,
  };
}

/**
 * The first free recording number for a project whose manifest does
 * not record one (a project created before the counter existed): one
 * above the highest counter its existing recordings' file names
 * carry, where a name carries one; otherwise the take count + 1, so
 * the number cannot collide with the count of recordings already
 * made. Existing recordings are never renamed — this only sets where
 * new recordings start numbering.
 */
export function initialNextTakeNumber(takes: readonly ManifestTake[]): number {
  let highest = 0;
  for (const take of takes) {
    for (const name of [take.closedFile, take.intermediateFile]) {
      const counter = counterFromRecordingFileName(name);
      if (counter !== null && counter > highest) highest = counter;
    }
  }
  return Math.max(highest + 1, takes.length + 1);
}

/**
 * Allocates the sequence number for the next recording: returns the
 * number to use and a copy of the manifest with the counter advanced.
 * The caller saves the advanced manifest before recording starts, so
 * a crash cannot hand the same number to a later recording.
 */
export function allocateTakeNumber(
  manifest: ProjectManifest,
  existingFileNames: readonly string[] = [],
): {
  manifest: ProjectManifest;
  number: number;
} {
  let number =
    typeof manifest.nextTakeNumber === 'number' && manifest.nextTakeNumber > 0
      ? Math.floor(manifest.nextTakeNumber)
      : initialNextTakeNumber(manifest.takes);
  for (const name of existingFileNames) {
    const counter = counterFromRecordingFileName(name);
    if (counter !== null && counter >= number) {
      number = counter + 1;
    }
  }
  return { manifest: { ...manifest, nextTakeNumber: number + 1 }, number };
}

/** Fills the optional-with-default edit-state fields of one take. */
function normalizeTake(take: ManifestTake): ManifestTake {
  return {
    ...take,
    // Legacy projects may carry markers recorded with source 'auto'
    // by the removed detection feature; on load they are converted
    // to manual markers (the simpler migration: no marker is lost).
    markers: Array.isArray(take.markers)
      ? take.markers.map((m) => ({ ...m, source: 'manual' as const }))
      : [],
    identity: typeof take.identity === 'string' && take.identity ? take.identity : take.id,
  };
}

/**
 * Returns a copy of `manifest` stamped as the next save: `revision`
 * incremented by one and `updatedAt` set to `now` (ms).
 */
export function touchRevision(manifest: ProjectManifest, now: number = Date.now()): ProjectManifest {
  return { ...manifest, revision: (manifest.revision ?? 0) + 1, updatedAt: now };
}

export function serializeManifest(manifest: ProjectManifest): string {
  return JSON.stringify(manifest, null, 2);
}

/**
 * Parses a manifest. The format stays at version 1: the edit-state
 * fields (`revision`, `updatedAt`, `timeline`, per-take `markers` and
 * `identity`) were added as optional-with-defaults, so a manifest
 * written before they existed parses with revision 0, `updatedAt`
 * equal to `createdAt`, an empty timeline, no markers, and each
 * take's identity defaulting to its own id.
 */
export function parseManifest(text: string): ProjectManifest {
  const parsed = JSON.parse(text) as Partial<ProjectManifest>;
  if (
    !parsed ||
    parsed.version !== 1 ||
    parsed.kind !== 'besttake-project' ||
    typeof parsed.projectId !== 'string' ||
    !parsed.format ||
    !Array.isArray(parsed.takes)
  ) {
    throw new Error('Not a Best Take project manifest (version 1).');
  }
  const createdAt = typeof parsed.createdAt === 'number' ? parsed.createdAt : 0;
  const takes = parsed.takes.map((take) => normalizeTake(take));
  return {
    ...(parsed as ProjectManifest),
    createdAt,
    revision: typeof parsed.revision === 'number' ? parsed.revision : 0,
    updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : createdAt,
    timeline: Array.isArray(parsed.timeline) ? parsed.timeline : [],
    takes,
    nextTakeNumber:
      typeof parsed.nextTakeNumber === 'number' && parsed.nextTakeNumber > 0
        ? Math.floor(parsed.nextTakeNumber)
        : initialNextTakeNumber(takes),
  };
}

/**
 * Compares a later sitting's setup against the format locked at the
 * first take. Returns one human-readable difference per mismatched
 * field; an empty list means the setup matches the lock.
 */
export function checkFormatLock(
  manifest: ProjectManifest,
  current: ProjectFormat,
): string[] {
  const locked = manifest.format;
  const diffs: string[] = [];
  if (current.resolution !== locked.resolution) {
    diffs.push(
      `resolution is ${current.resolution} but this project was locked at ${locked.resolution}`,
    );
  }
  if (current.width !== locked.width || current.height !== locked.height) {
    diffs.push(
      `frame size is ${current.width}x${current.height} but this project was locked at ${locked.width}x${locked.height}`,
    );
  }
  if (current.fps !== locked.fps) {
    diffs.push(`frame rate is ${current.fps} fps but this project was locked at ${locked.fps} fps`);
  }
  if (current.layout !== locked.layout) {
    diffs.push(
      `layout is "${current.layout}" but this project was locked at "${locked.layout}"`,
    );
  }
  return diffs;
}

export function addTake(
  manifest: ProjectManifest,
  take: ManifestTake,
): ProjectManifest {
  return { ...manifest, takes: [...manifest.takes, normalizeTake(take)] };
}

export function updateTake(
  manifest: ProjectManifest,
  takeId: string,
  patch: Partial<ManifestTake>,
): ProjectManifest {
  return {
    ...manifest,
    takes: manifest.takes.map((t) => (t.id === takeId ? { ...t, ...patch } : t)),
  };
}

/**
 * Names of takes the manifest lists whose closed/intermediate file is
 * absent from `presentFiles`. A take counts as present when either its
 * closed file or its intermediate is on disk.
 */
export function findMissingTakes(
  manifest: ProjectManifest,
  presentFiles: readonly string[],
): string[] {
  const present = new Set(presentFiles);
  const missing: string[] = [];
  for (const take of manifest.takes) {
    if (!present.has(take.closedFile) && !present.has(take.intermediateFile)) {
      missing.push(take.closedFile);
    }
  }
  return missing;
}

/** Minimal file-store seam so the atomic write can be unit-tested. */
export interface ProjectStore {
  writeFile(name: string, data: Uint8Array): Promise<void>;
  readFile(name: string): Promise<Uint8Array | null>;
  listFiles(): Promise<string[]>;
  deleteFile(name: string): Promise<void>;
  renameFile(from: string, to: string): Promise<void>;
  /** Optional disk-backed File accessor so callers avoid buffering multi-GB files in RAM. */
  getFile?(name: string): Promise<File | null>;
  /** Optional size lookup without reading file bytes. */
  getFileSize?(name: string): Promise<number | null>;
  /** Optional streaming Blob/File writer without full ArrayBuffer buffering. */
  writeBlob?(name: string, blob: Blob): Promise<void>;
}

let tempWriteSeq = 0;

/** Write-to-temporary-then-rename: the only way project files are saved. */
export async function writeFileAtomic(
  store: ProjectStore,
  name: string,
  data: Uint8Array | string,
): Promise<void> {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  tempWriteSeq += 1;
  const tmp = `${name}.${Date.now().toString(36)}-${tempWriteSeq.toString(36)}.tmp`;
  try {
    await store.writeFile(tmp, bytes);
    await store.renameFile(tmp, name);
  } catch (err) {
    await store.deleteFile(tmp).catch(() => {});
    throw err;
  }
}

/** Write-to-temporary-then-rename for Blobs/Files without buffering in JS heap. */
export async function writeBlobAtomic(
  store: ProjectStore,
  name: string,
  blob: Blob,
): Promise<void> {
  if (typeof store.writeBlob !== 'function') {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    await writeFileAtomic(store, name, bytes);
    return;
  }
  tempWriteSeq += 1;
  const tmp = `${name}.${Date.now().toString(36)}-${tempWriteSeq.toString(36)}.tmp`;
  try {
    await store.writeBlob(tmp, blob);
    await store.renameFile(tmp, name);
  } catch (err) {
    await store.deleteFile(tmp).catch(() => {});
    throw err;
  }
}

export async function readTextFile(
  store: ProjectStore,
  name: string,
): Promise<string | null> {
  const bytes = await store.readFile(name);
  return bytes ? new TextDecoder().decode(bytes) : null;
}

const saveLocks = new WeakMap<ProjectStore, Promise<void>>();

async function saveProjectUnlocked(
  store: ProjectStore,
  manifest: ProjectManifest,
  now: number,
): Promise<ProjectManifest> {
  const existing = await readTextFile(store, MANIFEST_FILENAME);
  if (existing !== null) {
    try {
      parseManifest(existing);
      await writeFileAtomic(store, BACKUP_FILENAME, existing);
    } catch {
      // Existing main does not parse: keep any older backup untouched.
    }
  }
  const saved = touchRevision(manifest, now);
  await writeFileAtomic(store, MANIFEST_FILENAME, serializeManifest(saved));
  return saved;
}

/**
 * Saves a manifest as the project file, crash- and corruption-safe:
 * when the store already holds a valid main manifest, its existing
 * bytes are first written (atomically) to `BACKUP_FILENAME`; then the
 * new manifest — stamped by `touchRevision`, so the returned copy is
 * the one now on disk — is written atomically to `MANIFEST_FILENAME`.
 * Concurrent saves against the same store are serialized FIFO so backup
 * rotation cannot race. A corrupt existing main is not copied over a good backup.
 */
export function saveProject(
  store: ProjectStore,
  manifest: ProjectManifest,
  now: number = Date.now(),
): Promise<ProjectManifest> {
  const prev = saveLocks.get(store) ?? Promise.resolve();
  const run = prev.then(
    () => saveProjectUnlocked(store, manifest, now),
    () => saveProjectUnlocked(store, manifest, now),
  );
  saveLocks.set(
    store,
    run.then(
      () => undefined,
      () => undefined,
    ),
  );
  return run;
}

export interface LoadProjectResult {
  manifest: ProjectManifest;
  /** Which file the manifest was read from. */
  recoveredFrom: 'main' | 'backup';
}

/**
 * Loads the project: parses the main manifest, and on any failure
 * (absent or corrupt) falls back to the backup written by
 * `saveProject`. Returns null when neither file yields a manifest —
 * the caller may then offer `rebuildProjectFromScan`.
 */
export async function loadProject(store: ProjectStore): Promise<LoadProjectResult | null> {
  const main = await readTextFile(store, MANIFEST_FILENAME);
  if (main !== null) {
    try {
      return { manifest: parseManifest(main), recoveredFrom: 'main' };
    } catch {
      // Fall through to the backup.
    }
  }
  const backup = await readTextFile(store, BACKUP_FILENAME);
  if (backup !== null) {
    try {
      return { manifest: parseManifest(backup), recoveredFrom: 'backup' };
    } catch {
      // Both files unusable.
    }
  }
  return null;
}

export interface ScannedFile {
  name: string;
  createdAt?: number;
}

/**
 * Rebuilds a manifest from a folder scan, for when both the main
 * manifest and its backup are lost: every video file in the folder
 * becomes a closed take. Only `.mp4` files count; entries inside an
 * `Exports` or `Deleted` subfolder and temporary/partial names
 * (`.tmp`, `.partial`) are skipped. Takes are ordered by `createdAt`,
 * then by name. Durations and sizes are unknown from a scan alone and
 * are recorded as 0. The rebuilt project starts at revision 0 with an
 * empty timeline.
 */
export function rebuildProjectFromScan(
  name: string,
  format: ProjectFormat,
  files: readonly ScannedFile[],
): ProjectManifest {
  const included = files
    .filter((file) => {
      const lower = file.name.toLowerCase();
      if (!lower.endsWith('.mp4')) return false;
      if (lower.includes('.tmp') || lower.includes('.partial')) return false;
      const parts = lower.split(/[\\/]/);
      if (parts.slice(0, -1).includes('exports')) return false;
      if (parts.slice(0, -1).includes('deleted')) return false;
      if (parts.slice(0, -1).includes('cleanmainsource')) return false;
      if (parts.slice(0, -1).includes('images')) return false;
      return true;
    })
    .slice()
    .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0) || a.name.localeCompare(b.name));
  const createdAt = included.length > 0 ? (included[0].createdAt ?? 0) : 0;
  let manifest = createProjectManifest(name, format, newStableId('project'), createdAt);
  for (const file of included) {
    const base = file.name.split(/[\\/]/).pop() as string;
    const takeId = base.slice(0, -'.mp4'.length);
    manifest = addTake(manifest, {
      id: takeId,
      intermediateFile: `${takeId}.partial.webm`,
      closedFile: file.name,
      durationSec: 0,
      sizeBytes: 0,
      status: 'closed',
      createdAt: file.createdAt ?? 0,
    });
  }
  manifest = { ...manifest, nextTakeNumber: initialNextTakeNumber(manifest.takes) };
  return manifest;
}

/** In-memory ProjectStore for tests and bundle verification. */
export class MemoryProjectStore implements ProjectStore {
  readonly files = new Map<string, Uint8Array>();

  async writeFile(name: string, data: Uint8Array): Promise<void> {
    this.files.set(name, data.slice());
  }

  async readFile(name: string): Promise<Uint8Array | null> {
    const found = this.files.get(name);
    return found ? found.slice() : null;
  }

  async listFiles(): Promise<string[]> {
    return [...this.files.keys()];
  }

  async deleteFile(name: string): Promise<void> {
    this.files.delete(name);
  }

  async renameFile(from: string, to: string): Promise<void> {
    const data = this.files.get(from);
    if (!data) throw new Error(`Cannot rename missing file "${from}".`);
    this.files.set(to, data);
    this.files.delete(from);
  }
}
