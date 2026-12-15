/**
 * Store-level closing and recovery for the combined app, written
 * against the `ProjectStore` seam with the actual conversion injected
 * (`CloseFn`), so the whole lifecycle — close on stop, orphan recovery
 * on launch, manifest updates, atomic saves — is unit-testable without
 * WebCodecs. The app injects the mediabunny conversion from
 * `transcode.ts`.
 */

import {
  addTake,
  parseManifest,
  readTextFile,
  saveProject,
  updateTake,
  writeFileAtomic,
  MANIFEST_FILENAME,
  type ManifestTake,
  type ProjectManifest,
  type ProjectStore,
} from './project';
import {
  closedFileFor,
  intermediateFileFor,
  planRecovery,
  recoveredTakeRecord,
  type ClosePlanEntry,
} from './lifecycle';

/** Converts an intermediate's bytes to a verified MP4. */
export type CloseFn = (
  intermediateBytes: Uint8Array,
  expectedDurationSec: number,
  takeId?: string,
) => Promise<{ mp4Bytes: Uint8Array; durationSec: number; verified: boolean; problems: string[] }>;

export interface CloseTakeOutcome {
  closed: boolean;
  problems: string[];
}

/**
 * Closes one take in the store: converts its intermediate, writes the
 * MP4 atomically, and only then marks the take closed in the manifest
 * (also saved atomically) and removes the intermediate. On any failure
 * the intermediate and the manifest entry stay untouched, so the take
 * will be offered again by the next recovery scan.
 */
export async function closeTakeInStore(
  store: ProjectStore,
  manifest: ProjectManifest,
  takeId: string,
  closeFn: CloseFn,
  now: number = Date.now(),
): Promise<{ manifest: ProjectManifest; outcome: CloseTakeOutcome }> {
  const take = manifest.takes.find((t) => t.id === takeId);
  if (!take) {
    return { manifest, outcome: { closed: false, problems: [`unknown take "${takeId}"`] } };
  }
  const intermediate = await store.readFile(take.intermediateFile);
  if (!intermediate) {
    return {
      manifest,
      outcome: { closed: false, problems: [`${take.intermediateFile} is missing`] },
    };
  }
  let result: Awaited<ReturnType<CloseFn>>;
  try {
    result = await closeFn(intermediate, take.durationSec, takeId);
  } catch (err) {
    return {
      manifest,
      outcome: {
        closed: false,
        problems: [`closing ${take.closedFile} failed: ${err instanceof Error ? err.message : String(err)}`],
      },
    };
  }
  if (!result.verified) {
    return { manifest, outcome: { closed: false, problems: result.problems } };
  }
  await writeFileAtomic(store, take.closedFile, result.mp4Bytes);
  const updated = updateTake(manifest, takeId, {
    status: 'closed',
    sizeBytes: result.mp4Bytes.byteLength,
    durationSec: result.durationSec || take.durationSec,
  });
  await saveProject(store, updated);
  await store.deleteFile(take.intermediateFile);
  void now;
  return { manifest: updated, outcome: { closed: true, problems: [] } };
}

/** Converts an intermediate's kept ranges to a verified MP4. */
export type RangesCloseFn = (
  intermediateBytes: Uint8Array,
  ranges: readonly { startSec: number; endSec: number }[],
  takeId?: string,
) => Promise<{ mp4Bytes: Uint8Array; durationSec: number; verified: boolean; problems: string[] }>;

/**
 * Closes a monitored take keeping only the given ranges of its
 * intermediate (the recorded spans — see monitoring.ts): the same
 * contract as closeTakeInStore (MP4 written atomically, the take
 * marked closed in the saved manifest, the intermediate removed;
 * on any failure nothing changes), with the ranges conversion
 * injected.
 */
export async function closeTakeWithRangesInStore(
  store: ProjectStore,
  manifest: ProjectManifest,
  takeId: string,
  ranges: readonly { startSec: number; endSec: number }[],
  closeFn: RangesCloseFn,
): Promise<{ manifest: ProjectManifest; outcome: CloseTakeOutcome }> {
  const take = manifest.takes.find((t) => t.id === takeId);
  if (!take) {
    return { manifest, outcome: { closed: false, problems: [`unknown take "${takeId}"`] } };
  }
  const intermediate = await store.readFile(take.intermediateFile);
  if (!intermediate) {
    return {
      manifest,
      outcome: { closed: false, problems: [`${take.intermediateFile} is missing`] },
    };
  }
  let result: Awaited<ReturnType<RangesCloseFn>>;
  try {
    result = await closeFn(intermediate, ranges, takeId);
  } catch (err) {
    return {
      manifest,
      outcome: {
        closed: false,
        problems: [`closing ${take.closedFile} failed: ${err instanceof Error ? err.message : String(err)}`],
      },
    };
  }
  if (!result.verified) {
    return { manifest, outcome: { closed: false, problems: result.problems } };
  }
  await writeFileAtomic(store, take.closedFile, result.mp4Bytes);
  const updated = updateTake(manifest, takeId, {
    status: 'closed',
    sizeBytes: result.mp4Bytes.byteLength,
    durationSec: result.durationSec || take.durationSec,
  });
  await saveProject(store, updated);
  await store.deleteFile(take.intermediateFile);
  return { manifest: updated, outcome: { closed: true, problems: [] } };
}

export interface RecoveryOutcome {
  manifest: ProjectManifest | null;
  recovered: ManifestTake[];
  problems: string[];
}

/**
 * The launch scan: finds orphan intermediates in the project folder,
 * closes each automatically, registers ones the manifest never knew
 * (crash before autosave) as recovered takes, and saves the manifest.
 * Closing is never optional; the recovered list is what the UI offers
 * Keep/Delete on.
 */
export async function recoverOrphansInStore(
  store: ProjectStore,
  closeFn: CloseFn,
  now: number = Date.now(),
): Promise<RecoveryOutcome> {
  const problems: string[] = [];
  const fileNames = await store.listFiles();
  const manifestText = await readTextFile(store, MANIFEST_FILENAME);
  let manifest: ProjectManifest | null = null;
  if (manifestText) {
    try {
      manifest = parseManifest(manifestText);
    } catch {
      problems.push(`${MANIFEST_FILENAME} could not be parsed; recovery continued without it.`);
    }
  }
  const plan = planRecovery(fileNames, manifest);
  const recovered: ManifestTake[] = [];
  for (const entry of plan) {
    const bytes = await store.readFile(entry.intermediateFile);
    if (!bytes) continue;
    let result: Awaited<ReturnType<CloseFn>>;
    try {
      result = await closeFn(bytes, 0, entry.takeId);
    } catch (err) {
      problems.push(
        `recovering ${entry.intermediateFile} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      continue;
    }
    if (!result.verified) {
      problems.push(
        `recovering ${entry.intermediateFile} did not verify: ${result.problems.join('; ')}`,
      );
      continue;
    }
    await writeFileAtomic(store, entry.closedFile, result.mp4Bytes);
    await store.deleteFile(entry.intermediateFile);
    const record = recoveredTakeRecord(entry, result.mp4Bytes.byteLength, result.durationSec, now);
    recovered.push(record);
    if (manifest) {
      manifest = entry.inManifest
        ? updateTake(manifest, entry.takeId, {
            status: 'recovered',
            sizeBytes: record.sizeBytes,
            durationSec: record.durationSec,
          })
        : addTake(manifest, record);
    }
  }
  if (manifest && recovered.length > 0) {
    await saveProject(store, manifest);
  }
  return { manifest, recovered, problems };
}

/**
 * Registers a freshly stopped take as an intermediate in the manifest.
 * The file names default to the historical take-id names; the app
 * passes the folder-and-counter names (see `takeNaming.ts`) for new
 * recordings, and those recorded names are what every later lookup
 * uses — the take id itself never changes.
 */
export function registerIntermediateTake(
  manifest: ProjectManifest,
  takeId: string,
  durationSec: number,
  sizeBytes: number,
  createdAt: number,
  fileNames?: { intermediateFile: string; closedFile: string },
): ProjectManifest {
  const take: ManifestTake = {
    id: takeId,
    intermediateFile: fileNames?.intermediateFile ?? intermediateFileFor(takeId),
    closedFile: fileNames?.closedFile ?? closedFileFor(takeId),
    durationSec,
    sizeBytes,
    status: 'intermediate',
    createdAt,
  };
  return addTake(manifest, take);
}

export type { ClosePlanEntry };
