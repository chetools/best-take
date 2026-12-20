import { describe, expect, it } from 'vitest';
import { DEFAULT_IMAGE_TRANSFORM, type TakeImageOverlay } from '../types/images';
import {
  clampOverlayRange,
  computeOverlayInsertionWindow,
  findOverlayAtTime,
  splitIntervalByOverlays,
} from './imageOverlays';

function makeOverlay(id: string, startSec: number, endSec: number): TakeImageOverlay {
  return {
    id,
    imageFilename: `${id}.png`,
    startSec,
    endSec,
    naturalWidth: 800,
    naturalHeight: 600,
    transform: DEFAULT_IMAGE_TRANSFORM(800, 600),
  };
}

describe('imageOverlays', () => {
  it('computes non-overlapping insertion windows around existing overlays', () => {
    const existing = [makeOverlay('o1', 4, 9), makeOverlay('o2', 12, 18)];

    // Open space at start
    expect(computeOverlayInsertionWindow(existing, 25, 0, 5)).toEqual({
      startSec: 0,
      endSec: 4,
    });

    // Inside existing overlay -> jumps to next open gap [9, 12]
    expect(computeOverlayInsertionWindow(existing, 25, 5, 5)).toEqual({
      startSec: 9,
      endSec: 12,
    });

    // Near end of gap -> right-aligns to fit MIN_IMAGE_DURATION_SEC (0.5s)
    expect(computeOverlayInsertionWindow(existing, 25, 24.8, 5)).toEqual({
      startSec: 20,
      endSec: 25,
    });

    // Completely full timeline -> null
    expect(
      computeOverlayInsertionWindow([makeOverlay('full', 0, 10)], 10, 2, 5),
    ).toBeNull();
  });

  it('clamps moves and edge resizes against neighbors and minimum 0.5 s duration', () => {
    const list = [
      makeOverlay('o1', 2, 5),
      makeOverlay('o2', 8, 12),
      makeOverlay('o3', 15, 20),
    ];

    // Move o2 left past o1 -> clamped at 5..9
    expect(clampOverlayRange(list, 'o2', 3, 7, 25, 'move')).toEqual({
      startSec: 5,
      endSec: 9,
    });

    // Move o2 right past o3 -> clamped at 11..15
    expect(clampOverlayRange(list, 'o2', 13, 17, 25, 'move')).toEqual({
      startSec: 11,
      endSec: 15,
    });

    // Resize start too close to end -> preserves >= 0.5 s
    expect(clampOverlayRange(list, 'o2', 11.9, 12, 25, 'resize-start')).toEqual({
      startSec: 11.5,
      endSec: 12,
    });

    // Resize end past next overlay -> clamped to 15
    expect(clampOverlayRange(list, 'o2', 8, 18, 25, 'resize-end')).toEqual({
      startSec: 8,
      endSec: 15,
    });
  });

  it('finds active overlay at playhead and splits kept intervals for Smart Cut', () => {
    const list = [makeOverlay('o1', 3, 6), makeOverlay('o2', 10, 14)];

    expect(findOverlayAtTime(list, 2.9)?.id).toBeUndefined();
    expect(findOverlayAtTime(list, 3.0)?.id).toBe('o1');
    expect(findOverlayAtTime(list, 6.0)).toBeNull();
    expect(findOverlayAtTime(list, 14.0)?.id).toBe('o2');

    const spans = splitIntervalByOverlays({ start: 1, end: 12 }, list);
    expect(
      spans.map((s) => ({
        start: s.start,
        end: s.end,
        id: s.overlay?.id ?? null,
      })),
    ).toEqual([
      { start: 1, end: 3, id: null },
      { start: 3, end: 6, id: 'o1' },
      { start: 6, end: 10, id: null },
      { start: 10, end: 12, id: 'o2' },
    ]);
  });
});
