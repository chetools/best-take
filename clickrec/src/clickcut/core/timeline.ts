import {
  CompatibilityReport,
  KeptInterval,
  Marker,
  MasterSlice,
  ProjectSettings,
  Segment,
  SortMode,
  Take,
} from '../types/project';

export const DEFAULT_SETTINGS: ProjectSettings = {
  defaultAudioTrackIndex: 0,
};

/**
 * Parses OBS default recording timestamp patterns such as:
 * - "2026-12-04 10-00-05.mp4"
 * - "2026-12-04_10-00-05.mkv"
 * - "Clip 2026-12-04 10.00.05-take1.mp4"
 */
export function parseObsTimestamp(filename: string): number | null {
  const match = filename.match(
    /(\d{4})-(\d{2})-(\d{2})[ _T](\d{2})[-.:](\d{2})[-.:](\d{2})/,
  );
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return null;
  }
  const ts = Date.UTC(year, month - 1, day, hour, minute, second);
  return Number.isFinite(ts) ? ts : null;
}

export function sortTakes(takes: Take[], mode: SortMode): Take[] {
  if (mode === 'manual') {
    return [...takes];
  }
  const copy = [...takes];
  copy.sort((a, b) => {
    if (mode === 'obs_filename') {
      if (a.obsTimestamp !== null && b.obsTimestamp !== null && a.obsTimestamp !== b.obsTimestamp) {
        return a.obsTimestamp - b.obsTimestamp;
      }
      if (a.obsTimestamp !== null && b.obsTimestamp === null) return -1;
      if (a.obsTimestamp === null && b.obsTimestamp !== null) return 1;
      if (a.lastModified !== b.lastModified) return a.lastModified - b.lastModified;
      return a.filename.localeCompare(b.filename, undefined, { numeric: true });
    }
    // file_modified
    if (a.lastModified !== b.lastModified) {
      return a.lastModified - b.lastModified;
    }
    if (a.obsTimestamp !== null && b.obsTimestamp !== null && a.obsTimestamp !== b.obsTimestamp) {
      return a.obsTimestamp - b.obsTimestamp;
    }
    return a.filename.localeCompare(b.filename, undefined, { numeric: true });
  });
  return copy;
}

export function normalizeMarkers(markers: Marker[], duration: number): Marker[] {
  if (duration <= 0) return [];
  const sorted = [...markers]
    .map((m) => ({
      ...m,
      // Legacy projects may carry markers recorded with source
      // 'auto' by the removed detection feature; on load they are
      // converted to manual markers (no marker is lost).
      source: 'manual' as const,
      time: Math.max(0.02, Math.min(Math.max(0.02, duration - 0.02), m.time)),
    }))
    .sort((a, b) => a.time - b.time);

  const deduped: Marker[] = [];
  for (const m of sorted) {
    const prev = deduped[deduped.length - 1];
    if (prev && Math.abs(m.time - prev.time) < 0.015) {
      continue;
    }
    deduped.push(m);
  }
  return deduped;
}

export function buildSegmentsFromMarkers(
  duration: number,
  markers: Marker[],
  prevSegments?: Segment[],
  preserveOverrides = true,
): Segment[] {
  if (duration <= 0) return [];
  // Segments are derived from manual markers only: each marker
  // splits the take at its time, and every resulting segment is kept
  // unless the user excludes it (a segment exclusion the user set
  // explicitly, carried in prevSegments as a userOverride, survives a
  // rebuild when its span still covers the new segment's midpoint).
  const times = normalizeMarkers(markers, duration).map((m) => m.time);
  const bounds = [0, ...times.filter((time) => time > 0.001 && time < duration - 0.001), duration];
  const segments: Segment[] = [];
  for (let i = 0; i < bounds.length - 1; i++) {
    const start = bounds[i];
    const end = bounds[i + 1];
    if (end <= start) continue;
    const mid = (start + end) * 0.5;
    let excluded = false;
    let userOverride = false;
    if (preserveOverrides && prevSegments) {
      const match = prevSegments.find(
        (prev) => prev.userOverride && mid >= prev.start && mid <= prev.end,
      );
      if (match) {
        excluded = match.excluded;
        userOverride = true;
      }
    }
    segments.push({
      id: `seg-${segments.length}-${Math.round(start * 1000)}-${Math.round(end * 1000)}`,
      start,
      end,
      role: 'middle',
      excluded,
      ...(userOverride ? { userOverride: true } : {}),
    });
  }
  return segments;
}

export function computeKeptIntervals(
  take: Pick<Take, 'id' | 'duration' | 'segments'>,
  // Kept for call-site compatibility; kept intervals no longer
  // depend on any project settings (no padding is shaved anywhere).
  _settings?: ProjectSettings,
): KeptInterval[] {
  const { duration, segments } = take;
  if (duration <= 0) return [];
  if (segments.length === 0) {
    return [
      {
        takeId: take.id,
        segmentId: 'seg-full',
        start: 0,
        end: duration,
      },
    ];
  }

  const intervals: KeptInterval[] = [];
  for (const seg of segments) {
    if (seg.excluded) continue;
    const start = Math.max(0, seg.start);
    const end = Math.min(duration, seg.end);
    if (end - start < 0.05) continue;
    const prevKept = intervals[intervals.length - 1];
    // Merge adjacent kept segments (a manual marker's split joins
    // back into one interval with nothing lost at the split point).
    if (prevKept && Math.abs(prevKept.end - start) < 0.002) {
      prevKept.end = Number(end.toFixed(4));
    } else {
      intervals.push({
        takeId: take.id,
        segmentId: seg.id,
        start: Number(start.toFixed(4)),
        end: Number(end.toFixed(4)),
      });
    }
  }

  return intervals;
}

export interface MasterTimeline {
  slices: MasterSlice[];
  totalDuration: number;
  keptDuration: number;
  rawDuration: number;
}

export function buildMasterTimeline(
  takes: Take[],
  trimApplied: boolean,
  settings: ProjectSettings,
): MasterTimeline {
  const slices: MasterSlice[] = [];
  let cursor = 0;
  let keptDuration = 0;
  let rawDuration = 0;

  for (const take of takes) {
    if (take.duration <= 0) continue;
    rawDuration += take.duration;
    const kept = computeKeptIntervals(take, settings);
    for (const k of kept) {
      keptDuration += k.end - k.start;
    }

    if (trimApplied) {
      for (const interval of kept) {
        const len = interval.end - interval.start;
        if (len <= 0) continue;
        slices.push({
          takeId: take.id,
          segmentId: interval.segmentId,
          sourceStart: interval.start,
          sourceEnd: interval.end,
          masterStart: cursor,
          masterEnd: cursor + len,
          excluded: false,
        });
        cursor += len;
      }
    } else {
      const segs =
        take.segments.length > 0
          ? take.segments
          : [
              {
                id: `${take.id}-full`,
                start: 0,
                end: take.duration,
                role: 'middle' as const,
                excluded: false,
              },
            ];
      for (const seg of segs) {
        const len = seg.end - seg.start;
        if (len <= 0) continue;
        slices.push({
          takeId: take.id,
          segmentId: seg.id,
          sourceStart: seg.start,
          sourceEnd: seg.end,
          masterStart: cursor,
          masterEnd: cursor + len,
          excluded: seg.excluded,
        });
        cursor += len;
      }
    }
  }

  return {
    slices,
    totalDuration: cursor,
    keptDuration,
    rawDuration,
  };
}

export function masterTimeToTakeTime(
  timeline: MasterTimeline,
  masterTime: number,
): { takeId: string; sourceTime: number; slice: MasterSlice } | null {
  const { slices } = timeline;
  if (slices.length === 0) return null;
  const clamped = Math.max(0, Math.min(timeline.totalDuration, masterTime));

  // Binary search by masterStart
  let lo = 0;
  let hi = slices.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const s = slices[mid];
    if (clamped < s.masterStart) {
      hi = mid - 1;
    } else if (clamped > s.masterEnd && mid < slices.length - 1) {
      lo = mid + 1;
    } else {
      const offset = Math.max(0, Math.min(s.sourceEnd - s.sourceStart, clamped - s.masterStart));
      return {
        takeId: s.takeId,
        sourceTime: s.sourceStart + offset,
        slice: s,
      };
    }
  }

  const last = slices[slices.length - 1];
  return {
    takeId: last.takeId,
    sourceTime: last.sourceEnd,
    slice: last,
  };
}

export function takeTimeToMasterTime(
  timeline: MasterTimeline,
  takeId: string,
  sourceTime: number,
): number | null {
  let closest: { dist: number; master: number } | null = null;
  for (const s of timeline.slices) {
    if (s.takeId !== takeId) continue;
    if (sourceTime >= s.sourceStart - 1e-4 && sourceTime <= s.sourceEnd + 1e-4) {
      const clamped = Math.max(s.sourceStart, Math.min(s.sourceEnd, sourceTime));
      return s.masterStart + (clamped - s.sourceStart);
    }
    const dist =
      sourceTime < s.sourceStart ? s.sourceStart - sourceTime : sourceTime - s.sourceEnd;
    const mapped = sourceTime < s.sourceStart ? s.masterStart : s.masterEnd;
    if (!closest || dist < closest.dist) {
      closest = { dist, master: mapped };
    }
  }
  return closest ? closest.master : null;
}

export function checkStreamCompatibility(takes: Take[]): CompatibilityReport {
  const readyImageTakes = takes.filter((t) => t.kind === 'image' && t.duration > 0);
  const readyTakes = takes.filter(
    (t) => t.kind !== 'image' && t.scanStatus === 'ready' && t.streamInfo.width > 0,
  );
  if (readyTakes.length === 0) {
    if (readyImageTakes.length > 0) {
      return {
        smartCutCompatible: true,
        reasons: [],
        warnings: [],
        mismatchedTakeIds: [],
        requiresInBandParamSets: false,
      };
    }
    return {
      smartCutCompatible: false,
      reasons: ['No scanned takes available yet.'],
      warnings: [],
      mismatchedTakeIds: [],
      requiresInBandParamSets: false,
    };
  }

  const ref = readyTakes[0];
  const reasons: string[] = [];
  const warnings: string[] = [];
  const mismatchedTakeIds = new Set<string>();
  let requiresInBandParamSets = false;

  if (!['avc', 'hevc', 'vp8', 'vp9', 'av1'].includes(ref.streamInfo.videoCodec)) {
    reasons.push(`Unsupported video codec for MP4 Smart Cut: ${ref.streamInfo.videoCodec || 'unknown'}.`);
  }

  if (ref.streamInfo.videoCodec === 'avc' || ref.streamInfo.videoCodec === 'hevc') {
    // Boundary GOPs re-encoded with WebCodecs commonly emit different SPS/PPS than OBS
    requiresInBandParamSets = true;
  }

  for (let i = 1; i < readyTakes.length; i++) {
    const t = readyTakes[i];
    if (t.streamInfo.videoCodec !== ref.streamInfo.videoCodec) {
      reasons.push(
        `Video codec mismatch in "${t.filename}" (${t.streamInfo.videoCodec} vs ${ref.streamInfo.videoCodec}).`,
      );
      mismatchedTakeIds.add(t.id);
    }
    if (t.streamInfo.width !== ref.streamInfo.width || t.streamInfo.height !== ref.streamInfo.height) {
      reasons.push(
        `Resolution mismatch in "${t.filename}" (${t.streamInfo.width}×${t.streamInfo.height} vs ${ref.streamInfo.width}×${ref.streamInfo.height}).`,
      );
      mismatchedTakeIds.add(t.id);
    }
    if (Math.abs(t.streamInfo.fps - ref.streamInfo.fps) > 0.25) {
      reasons.push(
        `Frame rate mismatch in "${t.filename}" (${t.streamInfo.fps.toFixed(2)} fps vs ${ref.streamInfo.fps.toFixed(2)} fps).`,
      );
      mismatchedTakeIds.add(t.id);
    }
    if (t.streamInfo.rotation !== ref.streamInfo.rotation) {
      reasons.push(
        `Rotation mismatch in "${t.filename}" (${t.streamInfo.rotation}° vs ${ref.streamInfo.rotation}°).`,
      );
      mismatchedTakeIds.add(t.id);
    }
    const csA = ref.streamInfo.colorSpace;
    const csB = t.streamInfo.colorSpace;
    if (
      (csA?.primaries ?? null) !== (csB?.primaries ?? null) ||
      (csA?.transfer ?? null) !== (csB?.transfer ?? null) ||
      (csA?.matrix ?? null) !== (csB?.matrix ?? null)
    ) {
      warnings.push(
        `Color space metadata differs slightly in "${t.filename}"; verify playback or use Compatibility Mode if colors shift.`,
      );
    }
    if (
      t.streamInfo.descriptionHex &&
      ref.streamInfo.descriptionHex &&
      t.streamInfo.descriptionHex !== ref.streamInfo.descriptionHex
    ) {
      requiresInBandParamSets = true;
      warnings.push(
        `Parameter sets (SPS/PPS) differ in "${t.filename}"; Smart Cut will use in-band parameter sets (${ref.streamInfo.videoCodec === 'hevc' ? 'hev1' : 'avc3'}).`,
      );
    }
    if (
      t.streamInfo.sampleRate !== ref.streamInfo.sampleRate ||
      t.streamInfo.channels !== ref.streamInfo.channels
    ) {
      warnings.push(
        `Audio format in "${t.filename}" (${t.streamInfo.sampleRate} Hz, ${t.streamInfo.channels}ch) will be normalized into continuous 48 kHz AAC.`,
      );
    }
  }

  return {
    smartCutCompatible: reasons.length === 0,
    reasons,
    warnings,
    mismatchedTakeIds: [...mismatchedTakeIds],
    requiresInBandParamSets,
  };
}

export function formatTimecode(seconds: number, showMillis = true): string {
  if (!Number.isFinite(seconds) || seconds < 0) return showMillis ? '0:00.00' : '0:00';
  const totalMs = Math.round(seconds * 1000);
  const hours = Math.floor(totalMs / 3600000);
  const mins = Math.floor((totalMs % 3600000) / 60000);
  const secs = Math.floor((totalMs % 60000) / 1000);
  const centis = Math.floor((totalMs % 1000) / 10);
  const mm = hours > 0 ? String(mins).padStart(2, '0') : String(mins);
  const ss = String(secs).padStart(2, '0');
  const base = hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
  return showMillis ? `${base}.${String(centis).padStart(2, '0')}` : base;
}
