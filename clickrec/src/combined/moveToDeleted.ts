/**
 * Moving a recording to the project's `Deleted` folder.
 *
 * A web page cannot put a file in the computer's Recycle Bin or
 * Trash — the folder access the app holds offers only permanent
 * deletion or a move within the granted folder. Deleting a recording
 * therefore moves its file into a subfolder named `Deleted` inside
 * the homework folder: the recording leaves the project and the list,
 * and the student can recover the file, or empty the folder, in their
 * file app.
 *
 * A move is copy, verify, then remove: the bytes are written into
 * `Deleted`, read back and compared, and only then is the original
 * removed from the project folder. If anything fails, the function
 * throws and the original is still in place — the caller must not
 * remove the take from the project in that case.
 */

import type { ProjectStore } from './project';

/** The subfolder (inside the project folder) deleted recordings go to. */
export const DELETED_FOLDER_NAME = 'Deleted';

/**
 * A name for `fileName` inside a folder that already holds
 * `existingNames`: the name itself when free, otherwise the name with
 * a numbered suffix before the extension ("name (2).mp4",
 * "name (3).mp4", …), so a move never overwrites a file already
 * there. Compound suffixes (".partial.webm") keep the number before
 * the whole suffix.
 */
export function nonCollidingName(fileName: string, existingNames: readonly string[]): string {
  const taken = new Set(existingNames);
  if (!taken.has(fileName)) return fileName;
  const compound = /\.partial\.webm$/i.test(fileName)
    ? '.partial.webm'
    : /\.[^.]+$/.exec(fileName)?.[0] ?? '';
  const stem = compound ? fileName.slice(0, -compound.length) : fileName;
  for (let n = 2; ; n += 1) {
    const candidate = `${stem} (${n})${compound}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/**
 * Moves one file from the project folder into its `Deleted`
 * subfolder and returns the name it has there. Throws — leaving the
 * original untouched — when the file is missing or the copy cannot be
 * verified.
 */
export async function moveFileToDeleted(
  source: ProjectStore,
  deleted: ProjectStore,
  fileName: string,
): Promise<string> {
  if (typeof source.getFile === 'function' && typeof deleted.writeBlob === 'function') {
    const file = await source.getFile(fileName);
    if (!file) {
      throw new Error(`"${fileName}" could not be read, so it was not moved.`);
    }
    const targetName = nonCollidingName(fileName, await deleted.listFiles());
    await deleted.writeBlob(targetName, file);
    const verifiedSize =
      (await deleted.getFileSize?.(targetName)) ??
      (await deleted.getFile?.(targetName))?.size ??
      (await deleted.readFile(targetName))?.byteLength;
    if (verifiedSize !== file.size) {
      await deleted.deleteFile(targetName).catch(() => {});
      throw new Error(
        `"${fileName}" could not be copied into the ${DELETED_FOLDER_NAME} folder intact, so it was not moved.`,
      );
    }
    await source.deleteFile(fileName);
    return targetName;
  }

  const bytes = await source.readFile(fileName);
  if (!bytes) {
    throw new Error(`"${fileName}" could not be read, so it was not moved.`);
  }
  const targetName = nonCollidingName(fileName, await deleted.listFiles());
  await deleted.writeFile(targetName, bytes);
  const written = await deleted.readFile(targetName);
  if (!written || written.byteLength !== bytes.byteLength) {
    await deleted.deleteFile(targetName).catch(() => {});
    throw new Error(
      `"${fileName}" could not be copied into the ${DELETED_FOLDER_NAME} folder intact, so it was not moved.`,
    );
  }
  await source.deleteFile(fileName);
  return targetName;
}
