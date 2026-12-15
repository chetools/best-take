/**
 * The bridge between the ported ClickCut editor's session and the
 * combined app's project manifest (project.json).
 *
 * The panel's autosave stores the full serialized editor session in
 * the manifest's `editor` field. The manifest's own compiled-video
 * view — the `timeline` segments and each take's `markers` — is
 * derived from that session on the same save, so everything that
 * reads the manifest (the recovery .clickcut.json export, the
 * Record panel's take list, the cut count) sees the student's edits
 * without opening the panel.
 *
 * Derivation rules:
 * - Session takes are matched to manifest takes by file name (the
 *   session's own identity for a take).
 * - The timeline is rebuilt from the session in session order: each
 *   take's kept intervals (computeKeptIntervals, so exclusions and
 *   click padding apply exactly as the panel's export computes
 *   them) become included timeline segments.
 * - A manifest take the panel was seeded with but which is absent
 *   from the session was removed from the bin in the panel: its
 *   timeline segments and markers are cleared (the recording itself
 *   stays in the folder and in the Record panel's list, and can be
 *   re-added from the panel's Add Takes).
 * - A manifest take the panel was never seeded with (its file is
 *   missing from the folder) keeps its existing timeline segments
 *   and markers untouched.
 */

import type { ProjectManifest, TimelineSegment } from '../combined/project';
import { updateTake } from '../combined/project';
import { computeKeptIntervals } from './core/timeline';
import type { SerializedProjectSession } from './types/project';

export function applyEditorSessionToManifest(
  manifest: ProjectManifest,
  session: SerializedProjectSession,
  seededTakeIds: ReadonlySet<string>,
): ProjectManifest {
  const sessionByFilename = new Map(session.takes.map((t) => [t.filename, t]));
  let next = manifest;
  const timeline: TimelineSegment[] = [];

  for (const sessionTake of session.takes) {
    const take = next.takes.find((t) => t.closedFile === sessionTake.filename);
    if (!take) continue; // A demo take, or one from another folder.
    const kept = computeKeptIntervals(
      {
        id: take.id,
        duration: take.durationSec,
        // Segments as the panel holds them; markers ride along so
        // click padding shaves only at detected-click boundaries.
        segments: sessionTake.segments.map((s) => ({
          id: s.id,
          start: s.start,
          end: s.end,
          role: s.role,
          excluded: s.excluded,
          ...(s.userOverride ? { userOverride: true } : {}),
        })),
        clickPaddingSec: sessionTake.clickPaddingSec,
        markers: sessionTake.markers.map((m) => ({
          id: m.id,
          time: m.time,
          source: m.source,
        })),
      },
      session.settings,
    );
    kept.forEach((interval, index) => {
      timeline.push({
        id: `segment-${take.id}-${index}`,
        takeId: take.id,
        startSec: interval.start,
        endSec: interval.end,
        included: true,
      });
    });
    next = updateTake(next, take.id, {
      markers: sessionTake.markers.map((m) => ({
        id: m.id,
        timeSec: m.time,
        source: m.source,
      })),
    });
  }

  // Seeded takes absent from the session: removed in the panel.
  for (const take of next.takes) {
    if (!seededTakeIds.has(take.id)) continue;
    if (sessionByFilename.has(take.closedFile)) continue;
    next = updateTake(next, take.id, { markers: [] });
  }
  // Timeline: session-derived segments first (in session order),
  // then the untouched segments of takes the panel never seeded.
  const sessionTakeIds = new Set(
    next.takes
      .filter((t) => sessionByFilename.has(t.closedFile))
      .map((t) => t.id),
  );
  const preserved = next.timeline.filter(
    (seg) => !sessionTakeIds.has(seg.takeId) && !seededTakeIds.has(seg.takeId),
  );
  return { ...next, timeline: [...timeline, ...preserved], editor: session };
}
