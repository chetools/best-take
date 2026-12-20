/**
 * The crash-safe recording lifecycle (the OBS pattern), for the
 * combined Best Take app:
 *
 * - A take is recorded to a WebM intermediate only — never directly to
 *   MP4, whose index is written at the end and is lost in a crash.
 *   WebM (Matroska family) is written in self-contained clusters, so a
 *   crashed take is playable up to the last complete cluster.
 * - On Stop the intermediate is closed automatically: converted to a
 *   verified MP4 at the export preset (1080p, constant 30 fps). Only a
 *   verified close marks the take closed in the manifest.
 * - On launch, intermediates with no matching closed MP4 are orphans
 *   from a crash or a closed tab. They are closed automatically and
 *   surfaced as recovered takes; the student's choice is only whether
 *   to keep or delete each recovered take, never whether to close it.
 */

import type { ManifestTake, ProjectManifest } from './project';

export const EXPORT_PRESET = {
  width: 1920,
  height: 1080,
  fps: 30,
  container: 'mp4',
} as const;

export const INTERMEDIATE_SUFFIX = '.partial.webm';
export const CLOSED_SUFFIX = '.mp4';

export const HOMEWORK_EXPORT_SUFFIX = ' — SUBMIT FOR HOMEWORK (with PiP)';
export const MAIN_ONLY_EXPORT_SUFFIX = ' — Main Screen Only (NO PiP - do not submit)';

const FORBIDDEN_EXPORT_CHARS_RE = /[/\\:*?"<>|\x00-\x1f]/g;

/**
 * Strips `.mp4`, accidental suffix/counter copies, and illegal filename
 * characters from a student-entered export base name.
 */
export function sanitizeExportBaseName(raw: string, fallback = 'Homework'): string {
  const cleanFallback =
    fallback.replace(FORBIDDEN_EXPORT_CHARS_RE, ' ').replace(/\s+/g, ' ').trim() || 'Homework';
  let stem = raw.replace(/\.mp4$/i, '').trim();
  const suffixPatterns = [
    /\s*—\s*SUBMIT FOR HOMEWORK\s*\(with PiP\)(?:\s+\d+)?$/i,
    /\s*—\s*Main Screen Only\s*\(NO PiP - do not submit\)(?:\s+\d+)?$/i,
  ];
  for (const re of suffixPatterns) {
    stem = stem.replace(re, '').trim();
  }
  stem = stem
    .replace(FORBIDDEN_EXPORT_CHARS_RE, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^\.+|\.+$/g, '')
    .trim();
  return stem || cleanFallback;
}

export function formatHomeworkExportName(base: string, n: number): string {
  const safeN = Number.isFinite(n) ? Math.max(1, Math.floor(n)) : 1;
  return `${sanitizeExportBaseName(base)}${HOMEWORK_EXPORT_SUFFIX} ${safeN}.mp4`;
}

export function formatMainOnlyExportName(base: string, n: number): string {
  const safeN = Number.isFinite(n) ? Math.max(1, Math.floor(n)) : 1;
  return `${sanitizeExportBaseName(base)}${MAIN_ONLY_EXPORT_SUFFIX} ${safeN}.mp4`;
}

/**
 * Returns the lowest positive export counter `n >= 1` for which neither the
 * homework PiP export filename nor the main-only export filename collides
 * with an existing file in `existingNames`.
 */
export function nextExportNumber(existingNames: readonly string[], base: string): number {
  const taken = new Set(existingNames.map((name) => name.toLowerCase()));
  for (let n = 1; ; n += 1) {
    const hw = formatHomeworkExportName(base, n).toLowerCase();
    const main = formatMainOnlyExportName(base, n).toLowerCase();
    if (!taken.has(hw) && !taken.has(main)) {
      return n;
    }
  }
}

/**
 * The next export file name for `base` (with or without a trailing
 * ".mp4") that does not overwrite an existing export. Every export
 * is numbered, starting at 1, so "the highest number is the newest"
 * holds for the first export too: "Homework 1.mp4", "Homework
 * 2.mp4", and so on. (Moved here from the retired cutexport panel
 * model; the rule is unchanged.)
 */
export function nextExportName(existingNames: readonly string[], base: string): string {
  const stem = (base.trim() || 'Homework').replace(/\.mp4$/i, '');
  const taken = new Set(existingNames.map((n) => n.toLowerCase()));
  for (let n = 1; ; n += 1) {
    const candidate = `${stem} ${n}.mp4`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

export function intermediateFileFor(takeId: string): string {
  return `${takeId}${INTERMEDIATE_SUFFIX}`;
}

export function closedFileFor(takeId: string): string {
  return `${takeId}${CLOSED_SUFFIX}`;
}

export function isIntermediateFile(name: string): boolean {
  return name.endsWith(INTERMEDIATE_SUFFIX);
}

/** The take id an intermediate filename belongs to, or null. */
export function takeIdFromIntermediate(name: string): string | null {
  if (!isIntermediateFile(name)) return null;
  return name.slice(0, -INTERMEDIATE_SUFFIX.length);
}

/**
 * Intermediates on disk whose closed MP4 is absent — the recovery set.
 * Detection is by filename pairing alone (an intermediate and its
 * closed MP4 share one base name; closing changes only the
 * extension), so it also finds intermediates the manifest never
 * recorded (crash before autosave).
 */
export function findOrphanIntermediates(fileNames: readonly string[]): string[] {
  const present = new Set(fileNames);
  return fileNames.filter((name) => {
    const base = takeIdFromIntermediate(name);
    if (!base) return false;
    return !present.has(closedFileFor(base));
  });
}

export interface ClosePlanEntry {
  takeId: string;
  intermediateFile: string;
  closedFile: string;
  /** True when the manifest already knows this take. */
  inManifest: boolean;
}

/**
 * The automatic close plan for a folder scan at launch. A take the
 * manifest knows is matched by its recorded intermediate file name,
 * so a take keeps its own id and its recorded closed file name even
 * though its files are now named from the folder and a counter, not
 * from the id. An intermediate the manifest does not know keeps the
 * historical behaviour: its base name becomes the new take's id.
 */
export function planRecovery(
  fileNames: readonly string[],
  manifest: ProjectManifest | null,
): ClosePlanEntry[] {
  const takes = manifest?.takes ?? [];
  const byIntermediate = new Map(takes.map((t) => [t.intermediateFile, t]));
  const byId = new Map(takes.map((t) => [t.id, t]));
  return findOrphanIntermediates(fileNames).map((intermediateFile) => {
    const base = takeIdFromIntermediate(intermediateFile) as string;
    const known = byIntermediate.get(intermediateFile) ?? byId.get(base);
    if (known) {
      return {
        takeId: known.id,
        intermediateFile,
        closedFile: known.closedFile,
        inManifest: true,
      };
    }
    return {
      takeId: base,
      intermediateFile,
      closedFile: closedFileFor(base),
      inManifest: false,
    };
  });
}

export interface ClosedFileProbe {
  sizeBytes: number;
  /** Duration read back from the closed file, seconds; null if unreadable. */
  durationSec: number | null;
}

export interface CloseVerification {
  ok: boolean;
  problems: string[];
}

/**
 * Verifies a closed MP4 as far as the app's own utilities allow: the
 * file is non-empty and its read-back duration matches the recorded
 * active duration within tolerance (the larger of 1.5 s and 5%).
 */
export function verifyClosedFile(
  probe: ClosedFileProbe,
  expectedDurationSec: number,
): CloseVerification {
  const problems: string[] = [];
  if (probe.sizeBytes <= 0) {
    problems.push('the closed file is empty');
  }
  if (probe.durationSec === null) {
    problems.push('the closed file’s duration could not be read back');
  } else if (expectedDurationSec > 0) {
    const tolerance = Math.max(1.5, expectedDurationSec * 0.05);
    if (Math.abs(probe.durationSec - expectedDurationSec) > tolerance) {
      problems.push(
        `the closed file’s duration (${probe.durationSec.toFixed(1)} s) does not match the recorded duration (${expectedDurationSec.toFixed(1)} s)`,
      );
    }
  }
  return { ok: problems.length === 0, problems };
}

/** The manifest status a take carries after a verified close at recovery. */
export function recoveredTakeRecord(entry: ClosePlanEntry, sizeBytes: number, durationSec: number, createdAt: number): ManifestTake {
  return {
    id: entry.takeId,
    intermediateFile: entry.intermediateFile,
    closedFile: entry.closedFile,
    durationSec,
    sizeBytes,
    status: 'recovered',
    createdAt,
  };
}
