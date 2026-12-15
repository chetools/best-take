/**
 * Recording file names for the combined Best Take app.
 *
 * A recording's file name is built from the project folder's name plus
 * the recording's sequence number within the project, so a file that
 * is accidentally moved out of its folder is still identifiable:
 *
 *   folder "CHE 234 - Homework 2" -> "CHE234Homework2-1.mp4"
 *   folder "recordings"           -> "Recordings-1.mp4"
 *   folder "my homework"          -> "MyHomework-1.mp4"
 *
 * The prefix joins the folder name's words in camel case — no spaces,
 * no underscores, no dashes inside the prefix; each word's first
 * letter is capitalised and the rest of the word keeps its given case
 * (an acronym such as "CHE" stays "CHE"; digits stay attached to their
 * word). One dash separates the prefix from the counter, because
 * without it the counter would merge with a trailing digit in the
 * folder name and become unclear.
 *
 * The name is only a visible label: a take's identity is its manifest
 * id and the identity embedded in the MP4, neither of which changes.
 */

import { CLOSED_SUFFIX, INTERMEDIATE_SUFFIX } from './lifecycle';

/** The prefix used when a folder name yields no letters or digits. */
export const FALLBACK_FILE_PREFIX = 'Recording';

/**
 * Builds the camel-case prefix from a folder name: words are split on
 * anything that is not a letter or a digit (spaces, dashes, and every
 * character that is illegal in a Windows/macOS file name — \ / : * ? "
 * < > | and control characters — all act as word boundaries or are
 * removed), each word's first letter is capitalised with the rest of
 * the word unchanged, and the words are joined with nothing between
 * them. The result contains letters and digits only.
 */
export function filePrefixFromFolderName(folderName: string): string {
  const words = folderName.split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 0);
  const prefix = words
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join('');
  return prefix.length > 0 ? prefix : FALLBACK_FILE_PREFIX;
}

/** The extension-less base name of the project's `n`-th recording. */
export function recordingBaseName(folderName: string, n: number): string {
  const safe = Number.isFinite(n) ? Math.max(1, Math.floor(n)) : 1;
  return `${filePrefixFromFolderName(folderName)}-${safe}`;
}

/** The WebM intermediate file name for a recording base name. */
export function intermediateNameForBase(baseName: string): string {
  return `${baseName}${INTERMEDIATE_SUFFIX}`;
}

/** The closed MP4 file name for a recording base name. */
export function closedNameForBase(baseName: string): string {
  return `${baseName}${CLOSED_SUFFIX}`;
}

/** The kept-WebM file name for a recording base name (conversion failed). */
export function keptWebmNameForBase(baseName: string): string {
  return `${baseName}.webm`;
}

/** The ClickCut companion file name for a recording base name. */
export function companionNameForBase(baseName: string): string {
  return `${baseName}.clickcut.json`;
}

/**
 * The counter a recording file name ends with ("…-12.mp4" or
 * "…-12.partial.webm"), or null when the name carries no counter.
 * Used to initialise a pre-existing project's counter above the
 * numbers its existing recordings already use.
 */
export function counterFromRecordingFileName(name: string): number | null {
  const base = name.endsWith(INTERMEDIATE_SUFFIX)
    ? name.slice(0, -INTERMEDIATE_SUFFIX.length)
    : name.endsWith(CLOSED_SUFFIX)
      ? name.slice(0, -CLOSED_SUFFIX.length)
      : name;
  const match = /-(\d+)$/.exec(base);
  if (!match) return null;
  const value = Number.parseInt(match[1], 10);
  return Number.isFinite(value) && value > 0 ? value : null;
}
