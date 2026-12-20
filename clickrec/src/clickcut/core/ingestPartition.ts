/**
 * File classification for the ingest paths (file picker, folder picker,
 * drag-and-drop). One partition feeds every path so a folder of ClickRec
 * output behaves exactly like selecting all of its files by hand:
 * videos become takes, and `.clickcut.json` project files are reported
 * separately so the caller can apply at most one of them (markers &
 * order). A `project.json` file — the combined Best Take app's
 * manifest name — is likewise reported separately (`bestTakeJsons`);
 * whether it really is a Best Take manifest is decided when the
 * caller parses it (see core/bestTakeProject.ts). Any other file is
 * reported under `others` and skipped by ingest.
 */

export interface IngestPartition {
  videos: File[];
  images: File[];
  projectJsons: File[];
  bestTakeJsons: File[];
  others: File[];
}

export function isVideoFile(file: File): boolean {
  const lower = file.name.toLowerCase();
  return (
    lower.endsWith('.mp4') ||
    lower.endsWith('.mkv') ||
    lower.endsWith('.mov') ||
    // Best Take intermediates are WebM; a dropped folder's files may
    // carry no MIME type, so the extension must suffice on its own.
    lower.endsWith('.webm') ||
    file.type.startsWith('video/')
  );
}

export function isImageFile(file: File): boolean {
  const lower = file.name.toLowerCase();
  return (
    lower.endsWith('.png') ||
    lower.endsWith('.jpg') ||
    lower.endsWith('.jpeg') ||
    lower.endsWith('.webp') ||
    lower.endsWith('.gif') ||
    lower.endsWith('.bmp') ||
    lower.endsWith('.svg') ||
    file.type.startsWith('image/')
  );
}

export function isProjectJsonFile(file: File): boolean {
  return file.name.toLowerCase().endsWith('.clickcut.json');
}

export function isBestTakeManifestFile(file: File): boolean {
  return file.name.toLowerCase() === 'project.json';
}

export function partitionIngestFiles(
  files: Iterable<File>,
): IngestPartition {
  const partition: IngestPartition = {
    videos: [],
    images: [],
    projectJsons: [],
    bestTakeJsons: [],
    others: [],
  };
  for (const file of files) {
    if (isVideoFile(file)) partition.videos.push(file);
    else if (isImageFile(file)) partition.images.push(file);
    else if (isProjectJsonFile(file)) partition.projectJsons.push(file);
    else if (isBestTakeManifestFile(file)) partition.bestTakeJsons.push(file);
    else partition.others.push(file);
  }
  return partition;
}

/**
 * Drag-and-drop folder support. `DataTransfer.files` flattens a dropped
 * folder to nothing useful, so directories are walked through
 * `webkitGetAsEntry()` instead. The structural types below are the
 * minimal shape of the real FileSystemEntry API, which keeps the walker
 * testable without a browser.
 */

export interface FileEntryLike {
  isFile: true;
  isDirectory: false;
  name: string;
  file: (
    success: (file: File) => void,
    error?: (err: unknown) => void,
  ) => void;
}

export interface DirectoryReaderLike {
  readEntries: (
    success: (entries: EntryLike[]) => void,
    error?: (err: unknown) => void,
  ) => void;
}

export interface DirectoryEntryLike {
  isFile: false;
  isDirectory: true;
  name: string;
  createReader: () => DirectoryReaderLike;
}

export type EntryLike = FileEntryLike | DirectoryEntryLike;

export interface DataTransferItemLike {
  kind: string;
  webkitGetAsEntry?: () => EntryLike | null;
}

export interface DataTransferLike {
  items: ArrayLike<DataTransferItemLike>;
}

function fileFromEntry(entry: FileEntryLike): Promise<File> {
  return new Promise((resolve, reject) => {
    entry.file(resolve, reject);
  });
}

function readAllEntries(reader: DirectoryReaderLike): Promise<EntryLike[]> {
  // readEntries returns entries in batches and must be called until it
  // yields an empty batch.
  return new Promise((resolve, reject) => {
    const all: EntryLike[] = [];
    const next = () => {
      reader.readEntries((batch) => {
        if (batch.length === 0) {
          resolve(all);
        } else {
          all.push(...batch);
          next();
        }
      }, reject);
    };
    next();
  });
}

async function walkEntry(entry: EntryLike, out: File[]): Promise<void> {
  if (entry.isFile) {
    out.push(await fileFromEntry(entry));
    return;
  }
  const children = await readAllEntries(entry.createReader());
  for (const child of children) {
    await walkEntry(child, out);
  }
}

/**
 * Collects every file from a drop, recursing into dropped directories.
 * Returns null when the entries API is unavailable, so the caller can
 * fall back to `DataTransfer.files`. Entries are captured synchronously
 * (the DataTransfer is only valid during the drop event); the walk of
 * the captured entries is then asynchronous.
 */
export async function collectDroppedFiles(
  dataTransfer: DataTransferLike,
): Promise<File[] | null> {
  const items = Array.from(dataTransfer.items ?? []);
  if (items.length === 0) return null;
  if (items.some((item) => typeof item.webkitGetAsEntry !== 'function')) {
    return null;
  }
  const entries: EntryLike[] = [];
  for (const item of items) {
    if (item.kind !== 'file') continue;
    const entry = item.webkitGetAsEntry?.();
    if (entry) entries.push(entry);
  }
  if (entries.length === 0) return null;
  const files: File[] = [];
  for (const entry of entries) {
    await walkEntry(entry, files);
  }
  return files;
}
