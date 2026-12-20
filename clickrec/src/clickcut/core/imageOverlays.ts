import {
  DEFAULT_IMAGE_DURATION_SEC,
  MIN_IMAGE_DURATION_SEC,
  type TakeImageOverlay,
} from '../types/images';
import type { KeptInterval } from '../types/project';

function roundTime(t: number): number {
  return Math.round(t * 1000) / 1000;
}

function clamp(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min;
  if (v < min) return min;
  if (v > max) return max;
  return v;
}

export function sortOverlays(overlays: readonly TakeImageOverlay[]): TakeImageOverlay[] {
  return [...overlays].sort(
    (a, b) => a.startSec - b.startSec || a.endSec - b.endSec || a.id.localeCompare(b.id),
  );
}

export function findOverlayAtTime(
  overlays: readonly TakeImageOverlay[] | undefined,
  timeSec: number,
): TakeImageOverlay | null {
  if (!overlays || overlays.length === 0 || !Number.isFinite(timeSec)) {
    return null;
  }
  const sorted = sortOverlays(overlays);
  for (let i = 0; i < sorted.length; i++) {
    const ov = sorted[i];
    const isLast = i === sorted.length - 1;
    if (
      timeSec >= ov.startSec - 1e-4 &&
      (timeSec < ov.endSec - 1e-4 || (isLast && timeSec <= ov.endSec + 1e-4))
    ) {
      return ov;
    }
  }
  return null;
}

interface OpenGap {
  start: number;
  end: number;
}

function findOpenGaps(
  overlays: readonly TakeImageOverlay[],
  takeDuration: number,
): OpenGap[] {
  const sorted = sortOverlays(overlays);
  const gaps: OpenGap[] = [];
  let cursor = 0;
  for (const ov of sorted) {
    const start = clamp(ov.startSec, 0, takeDuration);
    const end = clamp(ov.endSec, start, takeDuration);
    if (start - cursor >= MIN_IMAGE_DURATION_SEC - 1e-4) {
      gaps.push({ start: cursor, end: start });
    }
    cursor = Math.max(cursor, end);
  }
  if (takeDuration - cursor >= MIN_IMAGE_DURATION_SEC - 1e-4) {
    gaps.push({ start: cursor, end: takeDuration });
  }
  return gaps;
}

/**
 * Finds a non-overlapping insertion window `[startSec, endSec]` inside
 * `[0, takeDuration]` near `preferredStartSec`, returning `null` if no gap of at
 * least `MIN_IMAGE_DURATION_SEC` (0.5 s) remains.
 */
export function computeOverlayInsertionWindow(
  overlays: readonly TakeImageOverlay[],
  takeDuration: number,
  preferredStartSec: number,
  desiredDurationSec = DEFAULT_IMAGE_DURATION_SEC,
): { startSec: number; endSec: number } | null {
  if (!Number.isFinite(takeDuration) || takeDuration < MIN_IMAGE_DURATION_SEC) {
    return null;
  }
  const gaps = findOpenGaps(overlays, takeDuration);
  if (gaps.length === 0) {
    return null;
  }

  const desired = Math.max(MIN_IMAGE_DURATION_SEC, desiredDurationSec);
  const pref = clamp(preferredStartSec, 0, takeDuration);

  // 1. Check if preferredStartSec falls inside an open gap.
  const containing = gaps.find((g) => pref >= g.start - 1e-4 && pref <= g.end + 1e-4);
  if (containing) {
    if (containing.end - pref >= MIN_IMAGE_DURATION_SEC - 1e-4) {
      const start = Math.max(containing.start, pref);
      const end = Math.min(containing.end, start + desired);
      return { startSec: roundTime(start), endSec: roundTime(end) };
    }
    const start = Math.max(containing.start, containing.end - desired);
    return { startSec: roundTime(start), endSec: roundTime(containing.end) };
  }

  // 2. Otherwise pick the first gap after pref, else the nearest gap before pref.
  const after = gaps.find((g) => g.start >= pref);
  if (after) {
    const end = Math.min(after.end, after.start + desired);
    return { startSec: roundTime(after.start), endSec: roundTime(end) };
  }

  const before = gaps[gaps.length - 1];
  const start = Math.max(before.start, before.end - desired);
  return { startSec: roundTime(start), endSec: roundTime(before.end) };
}

/**
 * Clamps an overlay move or edge resize against `[0, takeDuration]`, neighbor
 * overlays in the single overlay lane, and `MIN_IMAGE_DURATION_SEC`.
 */
export function clampOverlayRange(
  overlays: readonly TakeImageOverlay[],
  overlayId: string,
  nextStart: number,
  nextEnd: number,
  takeDuration: number,
  mode: 'move' | 'resize-start' | 'resize-end',
): { startSec: number; endSec: number } {
  const safeDur = Math.max(MIN_IMAGE_DURATION_SEC, takeDuration);
  const sorted = sortOverlays(overlays);
  const current = sorted.find((o) => o.id === overlayId);
  const others = sorted.filter((o) => o.id !== overlayId);

  const refStart = current ? current.startSec : nextStart;
  const refEnd = current ? current.endSec : nextEnd;

  let minBound = 0;
  let maxBound = safeDur;
  for (const other of others) {
    if (other.endSec <= refStart + 1e-4) {
      minBound = Math.max(minBound, other.endSec);
    } else if (other.startSec >= refEnd - 1e-4) {
      maxBound = Math.min(maxBound, other.startSec);
    }
  }

  if (maxBound - minBound < MIN_IMAGE_DURATION_SEC) {
    return current
      ? { startSec: roundTime(current.startSec), endSec: roundTime(current.endSec) }
      : { startSec: roundTime(minBound), endSec: roundTime(maxBound) };
  }

  if (mode === 'move') {
    const span = clamp(nextEnd - nextStart, MIN_IMAGE_DURATION_SEC, maxBound - minBound);
    const start = clamp(nextStart, minBound, maxBound - span);
    return {
      startSec: roundTime(start),
      endSec: roundTime(start + span),
    };
  }

  if (mode === 'resize-start') {
    const end = clamp(
      current ? current.endSec : nextEnd,
      minBound + MIN_IMAGE_DURATION_SEC,
      maxBound,
    );
    const start = clamp(nextStart, minBound, end - MIN_IMAGE_DURATION_SEC);
    return {
      startSec: roundTime(start),
      endSec: roundTime(end),
    };
  }

  // resize-end
  const start = clamp(
    current ? current.startSec : nextStart,
    minBound,
    maxBound - MIN_IMAGE_DURATION_SEC,
  );
  const end = clamp(nextEnd, start + MIN_IMAGE_DURATION_SEC, maxBound);
  return {
    startSec: roundTime(start),
    endSec: roundTime(end),
  };
}

export interface OverlayIntervalSpan {
  start: number;
  end: number;
  overlay: TakeImageOverlay | null;
}

/**
 * Partitions one kept video interval `[interval.start, interval.end]` into
 * contiguous sub-spans: `overlay === null` spans can stream-copy untouched via
 * Smart Cut, while `overlay !== null` spans must decode + composite + encode.
 */
export function splitIntervalByOverlays(
  interval: Pick<KeptInterval, 'start' | 'end'>,
  overlays: readonly TakeImageOverlay[],
): OverlayIntervalSpan[] {
  const start = interval.start;
  const end = interval.end;
  if (!(end > start + 1e-4)) {
    return [];
  }
  if (overlays.length === 0) {
    return [{ start, end, overlay: null }];
  }

  const sorted = sortOverlays(overlays);
  const spans: OverlayIntervalSpan[] = [];
  let cursor = start;

  for (const ov of sorted) {
    const ovStart = Math.max(cursor, ov.startSec);
    const ovEnd = Math.min(end, ov.endSec);
    if (ovEnd <= ovStart + 1e-4) {
      continue;
    }
    if (ovStart > cursor + 1e-4) {
      spans.push({ start: cursor, end: ovStart, overlay: null });
    }
    spans.push({ start: ovStart, end: ovEnd, overlay: ov });
    cursor = ovEnd;
  }

  if (cursor < end - 1e-4) {
    spans.push({ start: cursor, end, overlay: null });
  }

  return spans;
}
