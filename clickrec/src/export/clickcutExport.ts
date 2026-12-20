import {
  DEFAULT_CLICKCUT_SETTINGS,
  type ClickCutExportOptions,
  type ClickCutMarker,
  type ClickCutSegment,
  type ClickCutSerializedSession,
  type ClickCutSettings,
  type ContinuousMarker,
} from '../types/clickrec';

const DEDUP_THRESHOLD_SEC = 0.015;
const EDGE_CLAMP_SEC = 0.02;

function round4(value: number): number {
  return Number(value.toFixed(4));
}

function normalizeContinuousMarkers(
  markers: ContinuousMarker[],
  durationSec: number,
): ClickCutMarker[] {
  if (durationSec <= 0 || markers.length === 0) {
    return [];
  }

  const minTime = durationSec > EDGE_CLAMP_SEC * 2 ? EDGE_CLAMP_SEC : 0;
  const maxTime =
    durationSec > EDGE_CLAMP_SEC * 2 ? durationSec - EDGE_CLAMP_SEC : durationSec;

  const mapped: ClickCutMarker[] = [];

  for (let i = 0; i < markers.length; i++) {
    const m = markers[i];
    if (!Number.isFinite(m.timeSec)) {
      continue;
    }

    const clamped = Math.min(maxTime, Math.max(minTime, m.timeSec));
    mapped.push({
      id: m.id.trim() || `rec-${i}`,
      time: round4(clamped),
      source: 'manual',
    });
  }

  mapped.sort((a, b) => a.time - b.time);

  const deduped: ClickCutMarker[] = [];
  for (const marker of mapped) {
    const prev = deduped[deduped.length - 1];
    if (prev && Math.abs(marker.time - prev.time) < DEDUP_THRESHOLD_SEC) {
      continue;
    }
    deduped.push(marker);
  }

  return deduped;
}

function makeSegment(
  idx: number,
  start: number,
  end: number,
  role: ClickCutSegment['role'],
  excluded: boolean,
): ClickCutSegment {
  return {
    id: `seg-${idx}-${Math.round(start * 1000)}-${Math.round(end * 1000)}`,
    start,
    end,
    role,
    excluded,
  };
}

/**
 * Formats the companion `.clickcut.json` filename for a recorded video file.
 */
export function formatClickCutFilename(videoFilename: string): string {
  const trimmed = videoFilename.trim();
  if (!trimmed) {
    return 'recording.clickcut.json';
  }
  if (trimmed.toLowerCase().endsWith('.clickcut.json')) {
    return trimmed;
  }

  const lastSlash = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  const lastDot = trimmed.lastIndexOf('.');
  const base = lastDot > lastSlash + 1 ? trimmed.slice(0, lastDot) : trimmed;
  return `${base}.clickcut.json`;
}

/**
 * Builds ClickCut segments from sorted manual markers: each marker
 * splits the take at its time, and every segment is kept unless the
 * user later excludes it in the editor.
 */
export function buildClickCutSegments(
  durationSec: number,
  markers: ClickCutMarker[],
): ClickCutSegment[] {
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    return [];
  }

  const bounds = [
    0,
    ...markers.map((m) => m.time).filter((time) => time > 0 && time < durationSec),
    durationSec,
  ];
  const segments: ClickCutSegment[] = [];
  for (let i = 0; i < bounds.length - 1; i++) {
    if (bounds[i + 1] <= bounds[i]) continue;
    segments.push(makeSegment(segments.length, bounds[i], bounds[i + 1], 'middle', false));
  }
  return segments;
}

/**
 * Builds a `version: 1` ClickCut project session JSON object compatible with
 * `clickcut/src/storage/sessionStore.ts` `parseProjectJson()`.
 */
export function buildClickCutProjectJson(
  opts: ClickCutExportOptions,
): ClickCutSerializedSession {
  const durationSec =
    Number.isFinite(opts.durationSec) && opts.durationSec > 0
      ? round4(opts.durationSec) || opts.durationSec
      : 0;

  const safeFileSize =
    Number.isFinite(opts.fileSize) && opts.fileSize > 0
      ? Math.round(opts.fileSize)
      : 0;

  const normalizedMarkers = normalizeContinuousMarkers(opts.markers, durationSec);
  const segments = buildClickCutSegments(durationSec, normalizedMarkers);

  const settings: ClickCutSettings = { ...DEFAULT_CLICKCUT_SETTINGS };

  return {
    version: 1,
    savedAt: Date.now(),
    sortMode: 'obs_filename',
    trimApplied: false,
    settings,
    takes: [
      {
        filename: opts.filename,
        fileSize: safeFileSize,
        selectedAudioTrackIndex: 0,
        markers: normalizedMarkers,
        segments,
      },
    ],
  };
}
