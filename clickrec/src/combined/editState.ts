/**
 * Pure timeline (edit-state) operations for the combined Best Take
 * app. The timeline is `ProjectManifest.timeline`: an ordered list of
 * segments, each a span of one take (see `TimelineSegment` in
 * `project.ts`). Segments reference takes by id and by times inside
 * the take — never by filename.
 *
 * The central rule: recording or registering a new take does NOT
 * change the timeline. A take's spans enter the compiled video only
 * when they are explicitly inserted with `insertTakeIntoTimeline`.
 * All functions are pure: inputs are never mutated.
 */

import {
  addTake,
  newStableId,
  type ManifestTake,
  type ProjectManifest,
  type TimelineSegment,
} from './project';

/** A kept span of a take, in seconds inside the take. */
export interface KeptInterval {
  startSec: number;
  endSec: number;
}

/**
 * Normalises a possibly-absent timeline (older manifests, partial
 * state) to a plain segment list. Returns a copy.
 */
export function ensureSegments(
  segments: readonly TimelineSegment[] | null | undefined,
): TimelineSegment[] {
  return segments ? [...segments] : [];
}

/**
 * Registers a newly recorded take on a manifest WITHOUT touching its
 * timeline: the take joins `manifest.takes`, and the returned
 * manifest's `timeline` is the very same list (same reference), so
 * existing segments keep their identity and order. The new take's
 * spans are created only by an explicit `insertTakeIntoTimeline`.
 */
export function appendTakeSegments(
  manifest: ProjectManifest,
  take: ManifestTake,
): ProjectManifest {
  const next = addTake(manifest, take);
  return { ...next, timeline: manifest.timeline };
}

/**
 * Inserts one segment per kept interval of `takeId` into the
 * timeline, contiguously, at `position`: omitted or `'end'` appends
 * after the last segment; a number inserts before the segment
 * currently at that index (clamped to the list bounds), so a take can
 * be placed in the middle of the compiled video. Existing segments
 * are carried over unchanged — same objects, same relative order.
 * Every inserted segment starts `included: true`. Throws when a kept
 * interval is empty or reversed (`endSec <= startSec`).
 */
export function insertTakeIntoTimeline(
  segments: readonly TimelineSegment[],
  takeId: string,
  keptIntervals: readonly KeptInterval[],
  position?: number | 'end',
): TimelineSegment[] {
  const fresh: TimelineSegment[] = keptIntervals.map((interval) => {
    if (!(interval.endSec > interval.startSec)) {
      throw new Error(
        `Kept interval for take "${takeId}" must end after it starts (got ${interval.startSec}–${interval.endSec}).`,
      );
    }
    return {
      id: newStableId('segment'),
      takeId,
      startSec: interval.startSec,
      endSec: interval.endSec,
      included: true,
    };
  });
  const next = [...segments];
  const index =
    position === undefined || position === 'end'
      ? next.length
      : Math.max(0, Math.min(Math.trunc(position), next.length));
  next.splice(index, 0, ...fresh);
  return next;
}

/** The timeline segments belonging to one take, in timeline order. */
export function segmentsForTake(
  segments: readonly TimelineSegment[],
  takeId: string,
): TimelineSegment[] {
  return segments.filter((segment) => segment.takeId === takeId);
}

/**
 * The segments deleting `takeId` would remove from the timeline —
 * exactly `segmentsForTake`, returned without changing anything, so a
 * confirmation prompt can name what a deletion would cut from the
 * compiled video before it happens.
 */
export function deleteTakeImpact(
  segments: readonly TimelineSegment[],
  takeId: string,
): TimelineSegment[] {
  return segmentsForTake(segments, takeId);
}

/** The timeline with one take's segments removed (after confirmation). */
export function removeTakeSegments(
  segments: readonly TimelineSegment[],
  takeId: string,
): TimelineSegment[] {
  return segments.filter((segment) => segment.takeId !== takeId);
}

/**
 * The number of cuts the compiled video implies. Definition: for each
 * take, every included segment beyond the first is one cut (the
 * editor jumped within or back to that take), and every excluded
 * segment is one cut region (a span marked out of the export). A
 * project whose timeline holds at most one included segment per take
 * and no excluded segments therefore has 0 cuts, however many takes
 * it splices together in order.
 */
export function countCuts(manifest: ProjectManifest): number {
  const includedPerTake = new Map<string, number>();
  let excluded = 0;
  for (const segment of manifest.timeline) {
    if (segment.included) {
      includedPerTake.set(segment.takeId, (includedPerTake.get(segment.takeId) ?? 0) + 1);
    } else {
      excluded += 1;
    }
  }
  let cuts = excluded;
  for (const count of includedPerTake.values()) {
    cuts += Math.max(0, count - 1);
  }
  return cuts;
}

export interface MissingResolution {
  /** Missing take ids that actually hold timeline segments, in timeline order. */
  missingTakeIds: string[];
  /** The segments held by missing takes — placeholders in the timeline. */
  placeholderSegments: TimelineSegment[];
  /** True when any timeline segment is held by a missing take. */
  exportBlocked: boolean;
}

/**
 * Resolves what a set of missing takes means for the timeline: the
 * segments they hold stay in place as placeholders (the edit is not
 * silently rewritten), and export is blocked while any segment is
 * held by a missing take. Missing takes with no segments do not block
 * export and are not reported.
 */
export function resolveMissing(
  segments: readonly TimelineSegment[],
  missingTakeIds: Iterable<string>,
): MissingResolution {
  const missing = new Set(missingTakeIds);
  const placeholderSegments = segments.filter((segment) => missing.has(segment.takeId));
  const holding: string[] = [];
  for (const segment of placeholderSegments) {
    if (!holding.includes(segment.takeId)) holding.push(segment.takeId);
  }
  return {
    missingTakeIds: holding,
    placeholderSegments,
    exportBlocked: placeholderSegments.length > 0,
  };
}
