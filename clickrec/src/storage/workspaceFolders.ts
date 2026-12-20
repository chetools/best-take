/**
 * Workspace folder helpers for Option 1 workflow:
 * one persistent parent folder holds per-assignment homework subfolders,
 * while also detecting standalone homework folders opened directly.
 */

const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const FORBIDDEN_FILENAME_CHARS_RE = /[/\\:*?"<>|\x00-\x1f]/g;
const STANDALONE_NAMES = new Set(['project.json', 'project.backup.json']);

interface IterableDirectoryHandle extends FileSystemDirectoryHandle {
  values?: () => AsyncIterable<FileSystemHandle>;
}

interface PermissionDirectoryHandle extends FileSystemDirectoryHandle {
  queryPermission?: (desc: { mode: 'read' | 'readwrite' }) => Promise<'granted' | 'prompt' | 'denied'>;
  requestPermission?: (desc: { mode: 'read' | 'readwrite' }) => Promise<'granted' | 'prompt' | 'denied'>;
}

/**
 * Normalizes a student-typed assignment name into a safe cross-platform
 * folder name, returning an empty string when no valid name remains.
 */
export function sanitizeHomeworkFolderName(input: string): string {
  const cleaned = input
    .replace(FORBIDDEN_FILENAME_CHARS_RE, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+|\.+$/g, '')
    .trim()
    .slice(0, 80)
    .trim();

  if (!cleaned || WINDOWS_RESERVED_NAME_RE.test(cleaned)) {
    return '';
  }
  return cleaned;
}

/**
 * Returns true when `dirHandle` already contains homework files
 * (`project.json`, `project.backup.json`, `.mp4`, or `.partial.webm`)
 * so choosing an existing copied homework opens it directly instead of
 * treating it as a multi-homework workspace root.
 */
export async function isStandaloneHomeworkFolder(
  dirHandle: FileSystemDirectoryHandle,
): Promise<boolean> {
  const dir = dirHandle as IterableDirectoryHandle;
  if (typeof dir.values !== 'function') return false;
  try {
    for await (const entry of dir.values()) {
      if (entry.kind !== 'file') continue;
      const lower = entry.name.toLowerCase();
      if (
        STANDALONE_NAMES.has(lower) ||
        lower.endsWith('.mp4') ||
        lower.endsWith('.partial.webm')
      ) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * Lists assignment subfolders inside `workspaceHandle`, excluding
 * hidden dot-folders, `Deleted`, and `Exports`, sorted naturally.
 */
export async function listHomeworkSubfolders(
  workspaceHandle: FileSystemDirectoryHandle,
): Promise<string[]> {
  const dir = workspaceHandle as IterableDirectoryHandle;
  if (typeof dir.values !== 'function') return [];
  const names: string[] = [];
  try {
    for await (const entry of dir.values()) {
      if (entry.kind !== 'directory') continue;
      if (
        entry.name.startsWith('.') ||
        entry.name === 'Deleted' ||
        entry.name === 'Exports'
      ) {
        continue;
      }
      names.push(entry.name);
    }
  } catch {
    return [];
  }
  names.sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
  return names;
}

/**
 * Checks (and optionally requests on a user gesture) readwrite permission
 * for a directory handle.
 */
export async function queryDirPermission(
  handle: FileSystemDirectoryHandle,
  request = false,
): Promise<'granted' | 'prompt' | 'denied'> {
  const perm = handle as PermissionDirectoryHandle;
  if (typeof perm.queryPermission !== 'function') {
    return 'granted';
  }
  let state: 'granted' | 'prompt' | 'denied' = 'prompt';
  try {
    state = await perm.queryPermission({ mode: 'readwrite' });
  } catch {
    state = 'prompt';
  }
  if (state === 'prompt' && request && typeof perm.requestPermission === 'function') {
    try {
      state = await perm.requestPermission({ mode: 'readwrite' });
    } catch {
      state = 'denied';
    }
  }
  return state;
}
