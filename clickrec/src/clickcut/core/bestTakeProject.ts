/**
 * Best Take (`project.json`) → ClickCut project conversion.
 *
 * The combined Best Take app (clickrec) stores a project as a folder
 * holding a `project.json` manifest — `{version: 1, kind:
 * 'besttake-project', projectId, name, format, takes: [...]}` — next
 * to the take files the manifest lists. Newer manifests also carry
 * edit state: markers per take and a timeline of segments
 * `{takeId, startSec, endSec, included}`.
 *
 * This module converts such a manifest into the standalone app's
 * `SerializedProjectSession`, so a Best Take folder dropped on
 * ClickCut flows through the exact same restore path as a
 * `.clickcut.json` file (pending session → preserved markers/segments
 * applied as each take's scan completes; see App.tsx and
 * projectReducer.ts `RESTORE_SESSION_METADATA` / `COMPLETE_TAKE_SCAN`).
 *
 * Mapping notes / known gaps:
 * - Take order is the manifest order (`sortMode: 'manual'`).
 * - A take's file is its closed MP4 when that file is present, else
 *   its intermediate WebM. A take whose files are both absent from
 *   the dropped set cannot become a ClickCut take (the app's model
 *   has no placeholder take — a `Take` requires a `File`), so it is
 *   skipped, but it is counted and named in the conversion result
 *   (`missingCount` / `missingFilenames`), never silently dropped.
 * - Markers map onto the app's `Marker` type: `timeSec` (or `time`)
 *   becomes `time`; source `'manual'` stays manual and every other
 *   source (`'auto'`, click-detection labels, or none) becomes
 *   `'auto'`, the only other source the app models.
 * - Timeline segments map onto the app's `Segment` model, which must
 *   tile the whole take for `computeKeptIntervals` (timeline.ts) to
 *   apply padding correctly. Timeline segments become segments with
 *   `excluded: !included`; any span of the take the timeline does not
 *   cover (head, gaps, tail) becomes an excluded segment, on the
 *   reading that a span absent from the edit timeline is not part of
 *   the edit. All mapped segments carry `userOverride: true` so a
 *   later marker-driven segment rebuild preserves their exclusion
 *   where the override matching in `buildSegmentsFromMarkers`
 *   applies. Gap: if the user later changes a take's sensitivity,
 *   segments are rebuilt from auto markers and timeline exclusions
 *   survive only through that override matching — the timeline is
 *   not retained as a separate structure in the app's model.
 */

import type {
  Marker,
  Segment,
  SerializedProjectSession,
  SerializedTakeState,
} from '../types/project';
import { DEFAULT_SETTINGS, normalizeMarkers } from './timeline';

export interface BestTakeManifestTake {
  id: string;
  intermediateFile: string;
  closedFile: string;
  durationSec: number;
  sizeBytes: number;
  status: string;
  createdAt: number;
  /** Edit state (newer manifests): markers recorded for this take. */
  markers?: unknown;
  [key: string]: unknown;
}

export interface BestTakeManifest {
  version: 1;
  kind: 'besttake-project';
  projectId: string;
  name: string;
  createdAt?: number;
  format?: unknown;
  takes: BestTakeManifestTake[];
  /** Edit state (newer manifests): array, or `{segments: [...]}`. */
  timeline?: unknown;
  /** Edit state (newer manifests): `{markers, timeline}` grouping. */
  editState?: { markers?: unknown; timeline?: unknown; [key: string]: unknown };
  /** Edit state (newer manifests): markers for all takes. */
  markers?: unknown;
  [key: string]: unknown;
}

export interface BestTakeTimelineSegment {
  takeId: string;
  startSec: number;
  endSec: number;
  included: boolean;
}

export interface BestTakeConversionResult {
  session: SerializedProjectSession;
  projectId: string;
  projectName: string;
  /** Manifest takes skipped because neither of their files was present. */
  missingCount: number;
  /** Display name (closed file, else intermediate) of each skipped take. */
  missingFilenames: string[];
  /** Manifest takes converted into the session, in manifest order. */
  presentTakeCount: number;
}

export function parseBestTakeManifest(text: string): BestTakeManifest {
  const parsed = JSON.parse(text) as Partial<BestTakeManifest> | null;
  if (
    !parsed ||
    parsed.version !== 1 ||
    parsed.kind !== 'besttake-project' ||
    typeof parsed.projectId !== 'string' ||
    !Array.isArray(parsed.takes) ||
    parsed.takes.some((t) => !t || typeof t.id !== 'string')
  ) {
    throw new Error('Not a Best Take project manifest (version 1).');
  }
  return parsed as BestTakeManifest;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

interface RawMarker {
  id?: unknown;
  timeSec?: unknown;
  time?: unknown;
  atSec?: unknown;
  source?: unknown;
  takeId?: unknown;
  crestFactor?: unknown;
  peak?: unknown;
}

/**
 * Collects the raw marker entries for one take from every location a
 * manifest may carry them: on the take itself, in a top-level
 * `markers` field (an array of entries carrying `takeId`, or a record
 * keyed by take id), or under `editState.markers` (same two shapes).
 */
function collectRawMarkers(
  manifest: BestTakeManifest,
  take: BestTakeManifestTake,
): RawMarker[] {
  const out: RawMarker[] = [];
  const pushFrom = (source: unknown) => {
    if (Array.isArray(source)) {
      for (const entry of source as RawMarker[]) {
        if (entry && typeof entry === 'object') out.push(entry);
      }
    } else if (source && typeof source === 'object') {
      const byTake = (source as Record<string, unknown>)[take.id];
      if (Array.isArray(byTake)) pushFrom(byTake);
    }
  };
  pushFrom(take.markers);
  if (Array.isArray(manifest.markers)) {
    pushFrom(
      (manifest.markers as RawMarker[]).filter((m) => m?.takeId === take.id),
    );
  } else {
    pushFrom(manifest.markers);
  }
  if (manifest.editState) {
    if (Array.isArray(manifest.editState.markers)) {
      pushFrom(
        (manifest.editState.markers as RawMarker[]).filter(
          (m) => m?.takeId === take.id,
        ),
      );
    } else {
      pushFrom(manifest.editState.markers);
    }
  }
  return out;
}

function mapMarkers(
  manifest: BestTakeManifest,
  take: BestTakeManifestTake,
): Marker[] {
  const markers: Marker[] = [];
  collectRawMarkers(manifest, take).forEach((raw, idx) => {
    const time =
      finiteNumber(raw.timeSec) ??
      finiteNumber(raw.time) ??
      finiteNumber(raw.atSec);
    if (time === null || time < 0) return;
    const crestFactor = finiteNumber(raw.crestFactor);
    const peak = finiteNumber(raw.peak);
    markers.push({
      id:
        typeof raw.id === 'string' && raw.id.length > 0
          ? raw.id
          : `bt-${take.id}-${idx}`,
      time: Number(time.toFixed(4)),
      source: raw.source === 'manual' ? 'manual' : 'auto',
      ...(crestFactor !== null ? { crestFactor } : {}),
      ...(peak !== null ? { peak } : {}),
    });
  });
  const duration = finiteNumber(take.durationSec) ?? 0;
  return duration > 0
    ? normalizeMarkers(markers, duration)
    : markers.sort((a, b) => a.time - b.time);
}

function collectTimelineSegments(manifest: BestTakeManifest): BestTakeTimelineSegment[] {
  const out: BestTakeTimelineSegment[] = [];
  const pushFrom = (source: unknown) => {
    const list = Array.isArray(source)
      ? source
      : source && typeof source === 'object'
        ? (source as { segments?: unknown }).segments
        : undefined;
    if (!Array.isArray(list)) return;
    for (const entry of list as Array<Record<string, unknown>>) {
      if (!entry || typeof entry !== 'object') continue;
      const startSec = finiteNumber(entry.startSec);
      const endSec = finiteNumber(entry.endSec);
      if (
        typeof entry.takeId !== 'string' ||
        startSec === null ||
        endSec === null ||
        endSec <= startSec
      ) {
        continue;
      }
      out.push({
        takeId: entry.takeId,
        startSec,
        endSec,
        included: entry.included !== false,
      });
    }
  };
  pushFrom(manifest.timeline);
  pushFrom(manifest.editState?.timeline);
  return out;
}

/**
 * Maps one take's timeline segments onto the app's `Segment` model,
 * which must tile `[0, duration]`: timeline spans keep their order and
 * inclusion, and uncovered spans become excluded segments (see the
 * module header for the gap this bridging implies).
 */
function mapSegments(
  take: BestTakeManifestTake,
  timeline: BestTakeTimelineSegment[],
): Segment[] {
  const own = timeline
    .filter((s) => s.takeId === take.id)
    .sort((a, b) => a.startSec - b.startSec);
  if (own.length === 0) return [];
  const manifestDuration = finiteNumber(take.durationSec) ?? 0;
  const duration = Math.max(
    manifestDuration,
    ...own.map((s) => s.endSec),
  );
  if (duration <= 0) return [];

  const spans: Array<{ start: number; end: number; excluded: boolean }> = [];
  let cursor = 0;
  for (const seg of own) {
    const start = Math.min(Math.max(seg.startSec, cursor), duration);
    const end = Math.min(Math.max(seg.endSec, start), duration);
    if (start > cursor + 0.001) {
      spans.push({ start: cursor, end: start, excluded: true });
    }
    if (end > start) {
      spans.push({ start, end, excluded: !seg.included });
      cursor = end;
    }
  }
  if (cursor < duration - 0.001) {
    spans.push({ start: cursor, end: duration, excluded: true });
  }

  return spans.map((span, idx) => ({
    id: `btseg-${take.id}-${idx}`,
    start: Number(span.start.toFixed(4)),
    end: Number(span.end.toFixed(4)),
    role:
      spans.length === 1
        ? ('middle' as const)
        : idx === 0 && span.start <= 0.001
          ? ('bookend-start' as const)
          : idx === spans.length - 1 && span.end >= duration - 0.001
            ? ('bookend-end' as const)
            : ('middle' as const),
    excluded: span.excluded,
    userOverride: true,
  }));
}

/**
 * Converts a parsed Best Take manifest into a ClickCut session.
 *
 * `presentFiles` is the set of files dropped/loaded alongside the
 * manifest; pass `null` when the file set is unknown (e.g. the
 * manifest was loaded on its own before any takes), in which case
 * every take is assumed present under its closed file name with the
 * manifest's `sizeBytes`. With a known set, a take whose closed and
 * intermediate files are both absent is skipped and counted in
 * `missingCount` / `missingFilenames`.
 */
export function convertBestTakeManifest(
  manifest: BestTakeManifest,
  presentFiles: Iterable<{ name: string; size?: number }> | null,
): BestTakeConversionResult {
  const present =
    presentFiles === null
      ? null
      : new Map(
          Array.from(presentFiles, (f) => [f.name, f.size] as const),
        );
  const timeline = collectTimelineSegments(manifest);
  const takes: SerializedTakeState[] = [];
  const missingFilenames: string[] = [];

  for (const take of manifest.takes) {
    const candidates = [take.closedFile, take.intermediateFile].filter(
      (name): name is string => typeof name === 'string' && name.length > 0,
    );
    let filename: string | undefined;
    let fileSize = finiteNumber(take.sizeBytes) ?? 0;
    if (present === null) {
      filename = candidates[0];
    } else {
      filename = candidates.find((name) => present.has(name));
      if (filename) {
        const size = present.get(filename);
        if (typeof size === 'number') fileSize = size;
      }
    }
    if (!filename) {
      missingFilenames.push(candidates[0] ?? take.id);
      continue;
    }
    takes.push({
      filename,
      fileSize,
      selectedAudioTrackIndex: DEFAULT_SETTINGS.defaultAudioTrackIndex,
      // Matches the defaults createPendingTake applies to a fresh take.
      sensitivity: 0.55,
      hpfCutoffHz: DEFAULT_SETTINGS.defaultHpfCutoffHz,
      clickPaddingSec: DEFAULT_SETTINGS.globalClickPaddingSec,
      markers: mapMarkers(manifest, take),
      segments: mapSegments(take, timeline),
    });
  }

  return {
    session: {
      version: 1,
      savedAt: finiteNumber(manifest.createdAt) ?? 0,
      sortMode: 'manual',
      trimApplied: timeline.length > 0,
      settings: { ...DEFAULT_SETTINGS },
      takes,
    },
    projectId: manifest.projectId,
    projectName: typeof manifest.name === 'string' ? manifest.name : '',
    missingCount: missingFilenames.length,
    missingFilenames,
    presentTakeCount: takes.length,
  };
}

export function convertBestTakeProjectJson(
  text: string,
  presentFiles: Iterable<{ name: string; size?: number }> | null,
): BestTakeConversionResult {
  return convertBestTakeManifest(parseBestTakeManifest(text), presentFiles);
}
