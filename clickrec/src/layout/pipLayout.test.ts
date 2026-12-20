import { describe, expect, it } from 'vitest';
import type { NormalizedRect, PipLayoutState } from '../types/clickrec';
import {
  applyPipDragResize,
  clampNormalizedRect,
  computeCoverCrop,
  computeLayoutDraws,
  computePrimaryOnlyDraw,
  DEFAULT_PIP_LAYOUT,
  DEFAULT_PIP_RECT,
  getEffectivePipRect,
  hitTestPipBox,
  loadPipLayout,
  MIN_PIP_HEIGHT,
  MIN_PIP_WIDTH,
  PIP_LAYOUT_STORAGE_KEY,
  savePipLayout,
} from './pipLayout';

function createMemoryStorage(initial?: Record<string, string>) {
  const map = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    getItem(key: string): string | null {
      return map.has(key) ? (map.get(key) ?? null) : null;
    },
    setItem(key: string, value: string): void {
      map.set(key, value);
    },
    raw: map,
  };
}

describe('pipLayout defaults & constants', () => {
  it('defines expected storage key and bottom-right 1/3 PiP default', () => {
    expect(PIP_LAYOUT_STORAGE_KEY).toBe('clickrec:pip-layout:v1');
    expect(DEFAULT_PIP_LAYOUT.preset).toBe('bottom-right');
    expect(DEFAULT_PIP_LAYOUT.freeformEnabled).toBe(true);
    expect(DEFAULT_PIP_RECT.w).toBeCloseTo(1 / 3, 6);
    expect(DEFAULT_PIP_RECT.h).toBeCloseTo(1 / 3, 6);
    expect(DEFAULT_PIP_RECT.x).toBeGreaterThan(0.6);
    expect(DEFAULT_PIP_RECT.y).toBeGreaterThan(0.6);
    expect(DEFAULT_PIP_RECT.x + DEFAULT_PIP_RECT.w).toBeLessThanOrEqual(1);
    expect(DEFAULT_PIP_RECT.y + DEFAULT_PIP_RECT.h).toBeLessThanOrEqual(1);
  });
});

describe('computeCoverCrop', () => {
  it('returns full frame when source and destination aspect ratios match', () => {
    const crop = computeCoverCrop(1920, 1080, 640, 360);
    expect(crop.sx).toBeCloseTo(0, 6);
    expect(crop.sy).toBeCloseTo(0, 6);
    expect(crop.sw).toBeCloseTo(1920, 6);
    expect(crop.sh).toBeCloseTo(1080, 6);
  });

  it('center-crops vertically for portrait phone video into 16:9 canvas', () => {
    const crop = computeCoverCrop(1080, 1920, 1920, 1080);
    expect(crop.sx).toBeCloseTo(0, 6);
    expect(crop.sw).toBeCloseTo(1080, 6);
    expect(crop.sh).toBeCloseTo(1080 / (16 / 9), 5);
    expect(crop.sy).toBeCloseTo((1920 - crop.sh) / 2, 5);
    expect(crop.sw / crop.sh).toBeCloseTo(1920 / 1080, 6);
  });

  it('center-crops horizontally for 16:9 video into side-by-side 8:9 half', () => {
    const crop = computeCoverCrop(1920, 1080, 960, 1080);
    expect(crop.sy).toBeCloseTo(0, 6);
    expect(crop.sh).toBeCloseTo(1080, 6);
    expect(crop.sw).toBeCloseTo(960, 6);
    expect(crop.sx).toBeCloseTo(480, 6);
    expect(crop.sw / crop.sh).toBeCloseTo(960 / 1080, 6);
  });

  it('center-crops ultrawide source into 16:9 canvas', () => {
    const crop = computeCoverCrop(2560, 1080, 1920, 1080);
    expect(crop.sy).toBe(0);
    expect(crop.sh).toBe(1080);
    expect(crop.sw).toBeCloseTo(1920, 5);
    expect(crop.sx).toBeCloseTo(320, 5);
  });
});

describe('computeLayoutDraws', () => {
  const mainDims = { width: 1920, height: 1080 };
  const subLandscape = { width: 1280, height: 720 };
  const subPortrait = { width: 720, height: 1280 };

  it('renders bottom-right preset with full main and bordered PiP sub', () => {
    const ops = computeLayoutDraws(DEFAULT_PIP_LAYOUT, 1920, 1080, mainDims, subLandscape);
    expect(ops).toHaveLength(2);

    const [mainOp, subOp] = ops;
    expect(mainOp.source).toBe('main');
    expect(mainOp.dx).toBe(0);
    expect(mainOp.dy).toBe(0);
    expect(mainOp.dw).toBe(1920);
    expect(mainOp.dh).toBe(1080);
    expect(mainOp.border).toBeUndefined();

    expect(subOp.source).toBe('sub');
    expect(subOp.border).toBe(true);
    expect(subOp.dx).toBeCloseTo(DEFAULT_PIP_RECT.x * 1920, 4);
    expect(subOp.dy).toBeCloseTo(DEFAULT_PIP_RECT.y * 1080, 4);
    expect(subOp.dw).toBeCloseTo(DEFAULT_PIP_RECT.w * 1920, 4);
    expect(subOp.dh).toBeCloseTo(DEFAULT_PIP_RECT.h * 1080, 4);
  });

  it('applies freeformRect in bottom-right preset when freeformEnabled is true', () => {
    const state: PipLayoutState = {
      preset: 'bottom-right',
      freeformEnabled: true,
      freeformRect: { x: 0.1, y: 0.15, w: 0.25, h: 0.3 },
    };
    const ops = computeLayoutDraws(state, 1280, 720, mainDims, subPortrait);
    expect(ops).toHaveLength(2);
    expect(ops[1].source).toBe('sub');
    expect(ops[1].border).toBe(true);
    expect(ops[1].dx).toBeCloseTo(128, 4);
    expect(ops[1].dy).toBeCloseTo(108, 4);
    expect(ops[1].dw).toBeCloseTo(320, 4);
    expect(ops[1].dh).toBeCloseTo(216, 4);
    // Cover crop preserves destination PiP aspect ratio
    expect(ops[1].sw / ops[1].sh).toBeCloseTo(ops[1].dw / ops[1].dh, 5);
  });

  it('omits secondary layer cleanly in bottom-right when sub camera is absent', () => {
    const ops = computeLayoutDraws(DEFAULT_PIP_LAYOUT, 1920, 1080, mainDims, null);
    expect(ops).toHaveLength(1);
    expect(ops[0].source).toBe('main');
    expect(ops[0].dw).toBe(1920);
    expect(ops[0].dh).toBe(1080);
  });

  it('renders swap preset with full sub and bordered PiP main (supporting freeform)', () => {
    const state: PipLayoutState = {
      preset: 'swap',
      freeformEnabled: true,
      freeformRect: { x: 0.05, y: 0.05, w: 0.25, h: 0.25 },
    };
    const ops = computeLayoutDraws(state, 1920, 1080, mainDims, subLandscape);
    expect(ops).toHaveLength(2);
    expect(ops[0].source).toBe('sub');
    expect(ops[0].dx).toBe(0);
    expect(ops[0].dy).toBe(0);
    expect(ops[0].dw).toBe(1920);
    expect(ops[0].dh).toBe(1080);
    expect(ops[0].border).toBeUndefined();

    expect(ops[1].source).toBe('main');
    expect(ops[1].border).toBe(true);
    expect(ops[1].dx).toBeCloseTo(96, 4);
    expect(ops[1].dy).toBeCloseTo(54, 4);
    expect(ops[1].dw).toBeCloseTo(480, 4);
    expect(ops[1].dh).toBeCloseTo(270, 4);
  });

  it('falls back to full-canvas main in swap preset when sub camera is absent', () => {
    const state: PipLayoutState = {
      ...DEFAULT_PIP_LAYOUT,
      preset: 'swap',
    };
    const ops = computeLayoutDraws(state, 1920, 1080, mainDims, null);
    expect(ops).toHaveLength(1);
    expect(ops[0].source).toBe('main');
    expect(ops[0].dx).toBe(0);
    expect(ops[0].dy).toBe(0);
    expect(ops[0].dw).toBe(1920);
    expect(ops[0].dh).toBe(1080);
    expect(ops[0].border).toBeUndefined();
  });

  it('renders main-only preset ignoring secondary source', () => {
    const state: PipLayoutState = {
      ...DEFAULT_PIP_LAYOUT,
      preset: 'main-only',
    };
    const ops = computeLayoutDraws(state, 1920, 1080, mainDims, subLandscape);
    expect(ops).toHaveLength(1);
    expect(ops[0].source).toBe('main');
    expect(ops[0].dw).toBe(1920);
    expect(ops[0].dh).toBe(1080);
  });

  it('renders side-by-side preset with two cover-cropped halves', () => {
    const state: PipLayoutState = {
      ...DEFAULT_PIP_LAYOUT,
      preset: 'side-by-side',
    };
    const ops = computeLayoutDraws(state, 1920, 1080, mainDims, subPortrait);
    expect(ops).toHaveLength(2);

    const [leftOp, rightOp] = ops;
    expect(leftOp.source).toBe('main');
    expect(leftOp.dx).toBe(0);
    expect(leftOp.dw).toBe(960);
    expect(leftOp.dh).toBe(1080);
    expect(leftOp.sx).toBeCloseTo(480, 5);
    expect(leftOp.sw).toBeCloseTo(960, 5);
    expect(leftOp.border).toBeUndefined();

    expect(rightOp.source).toBe('sub');
    expect(rightOp.dx).toBe(960);
    expect(rightOp.dw).toBe(960);
    expect(rightOp.dh).toBe(1080);
    expect(rightOp.sw / rightOp.sh).toBeCloseTo(960 / 1080, 5);
    expect(rightOp.border).toBeUndefined();
  });

  it('swaps sources cleanly across PiP, Split, and Main Only when swapped is true', () => {
    const pipSwapped = computeLayoutDraws(
      { ...DEFAULT_PIP_LAYOUT, preset: 'bottom-right', swapped: true },
      1920,
      1080,
      mainDims,
      subLandscape,
    );
    expect(pipSwapped).toHaveLength(2);
    expect(pipSwapped[0].source).toBe('sub');
    expect(pipSwapped[1].source).toBe('main');

    const splitSwapped = computeLayoutDraws(
      { ...DEFAULT_PIP_LAYOUT, preset: 'side-by-side', swapped: true },
      1920,
      1080,
      mainDims,
      subLandscape,
    );
    expect(splitSwapped[0].source).toBe('sub');
    expect(splitSwapped[1].source).toBe('main');

    const soloSwapped = computeLayoutDraws(
      { ...DEFAULT_PIP_LAYOUT, preset: 'main-only', swapped: true },
      1920,
      1080,
      mainDims,
      subLandscape,
    );
    expect(soloSwapped).toHaveLength(1);
    expect(soloSwapped[0].source).toBe('sub');
  });

  it('returns empty array on zero or non-finite canvas or source dimensions', () => {
    expect(computeLayoutDraws(DEFAULT_PIP_LAYOUT, 0, 1080, mainDims, subLandscape)).toEqual([]);
    expect(computeLayoutDraws(DEFAULT_PIP_LAYOUT, 1920, Number.NaN, mainDims, subLandscape)).toEqual([]);
    expect(
      computeLayoutDraws(
        DEFAULT_PIP_LAYOUT,
        1920,
        1080,
        { width: 0, height: 1080 },
        { width: -10, height: 720 },
      ),
    ).toEqual([]);
  });
});

describe('computePrimaryOnlyDraw & getEffectivePipRect', () => {
  const mainDims = { width: 1920, height: 1080 };
  const subLandscape = { width: 1280, height: 720 };

  it('draws primary source full-screen in bottom-right, split, and main-only', () => {
    for (const preset of ['bottom-right', 'side-by-side', 'main-only'] as const) {
      const op = computePrimaryOnlyDraw(
        { ...DEFAULT_PIP_LAYOUT, preset },
        1920,
        1080,
        mainDims,
        subLandscape,
      );
      expect(op).not.toBeNull();
      expect(op?.source).toBe('main');
      expect(op?.dx).toBe(0);
      expect(op?.dy).toBe(0);
      expect(op?.dw).toBe(1920);
      expect(op?.dh).toBe(1080);
      expect(op?.border).toBeUndefined();
    }
  });

  it('follows swapped primary camera when secondary source is ready', () => {
    const swapped = computePrimaryOnlyDraw(
      { ...DEFAULT_PIP_LAYOUT, preset: 'side-by-side', swapped: true },
      1920,
      1080,
      mainDims,
      subLandscape,
    );
    expect(swapped?.source).toBe('sub');
    expect(swapped?.dw).toBe(1920);

    const missingSub = computePrimaryOnlyDraw(
      { ...DEFAULT_PIP_LAYOUT, preset: 'bottom-right', swapped: true },
      1920,
      1080,
      mainDims,
      null,
    );
    expect(missingSub?.source).toBe('main');
  });

  it('computes effective PiP rectangle across presets', () => {
    const customRect = { x: 0.1, y: 0.2, w: 0.25, h: 0.25 };
    expect(
      getEffectivePipRect({ preset: 'bottom-right', freeformEnabled: true, freeformRect: customRect }),
    ).toEqual(customRect);
    expect(
      getEffectivePipRect({ preset: 'bottom-right', freeformEnabled: false, freeformRect: customRect }),
    ).toEqual(DEFAULT_PIP_RECT);
    expect(
      getEffectivePipRect({ preset: 'side-by-side', freeformEnabled: true, freeformRect: customRect }),
    ).toEqual({ x: 0.5, y: 0, w: 0.5, h: 1 });
    expect(
      getEffectivePipRect({ preset: 'main-only', freeformEnabled: true, freeformRect: customRect }),
    ).toBeNull();
  });
});

describe('clampNormalizedRect', () => {
  it('enforces minimum width and height and clamps coordinates inside [0, 1]', () => {
    expect(clampNormalizedRect({ x: -0.5, y: -0.2, w: 0.01, h: 0.02 })).toEqual({
      x: 0,
      y: 0,
      w: MIN_PIP_WIDTH,
      h: MIN_PIP_HEIGHT,
    });

    const clampedOverflow = clampNormalizedRect({ x: 0.9, y: 0.85, w: 0.4, h: 0.5 });
    expect(clampedOverflow.w).toBeCloseTo(0.4, 6);
    expect(clampedOverflow.h).toBeCloseTo(0.5, 6);
    expect(clampedOverflow.x).toBeCloseTo(0.6, 6);
    expect(clampedOverflow.y).toBeCloseTo(0.5, 6);
    expect(clampedOverflow.x + clampedOverflow.w).toBeLessThanOrEqual(1);
    expect(clampedOverflow.y + clampedOverflow.h).toBeLessThanOrEqual(1);
  });

  it('clamps oversized rectangles to full canvas [0, 0, 1, 1]', () => {
    expect(clampNormalizedRect({ x: 0.3, y: 0.4, w: 2.5, h: 3.0 })).toEqual({
      x: 0,
      y: 0,
      w: 1,
      h: 1,
    });
  });

  it('sanitizes NaN and Infinity values cleanly', () => {
    const sanitized = clampNormalizedRect({
      x: Number.NaN,
      y: Number.POSITIVE_INFINITY,
      w: Number.NEGATIVE_INFINITY,
      h: Number.NaN,
    });
    expect(sanitized.x).toBe(0);
    expect(sanitized.y).toBe(0);
    expect(sanitized.w).toBeCloseTo(DEFAULT_PIP_RECT.w, 6);
    expect(sanitized.h).toBeCloseTo(DEFAULT_PIP_RECT.h, 6);
  });
});

describe('hitTestPipBox', () => {
  const rect: NormalizedRect = { x: 0.5, y: 0.5, w: 0.3, h: 0.3 };

  it('detects all 4 corner handles', () => {
    expect(hitTestPipBox(0.5, 0.5, rect)).toBe('nw');
    expect(hitTestPipBox(0.8, 0.5, rect)).toBe('ne');
    expect(hitTestPipBox(0.5, 0.8, rect)).toBe('sw');
    expect(hitTestPipBox(0.8, 0.8, rect)).toBe('se');
  });

  it('prioritizes corners over body when pointer is slightly inside corner tolerance', () => {
    expect(hitTestPipBox(0.515, 0.515, rect, 0.03)).toBe('nw');
    expect(hitTestPipBox(0.785, 0.515, rect, 0.03)).toBe('ne');
    expect(hitTestPipBox(0.515, 0.785, rect, 0.03)).toBe('sw');
    expect(hitTestPipBox(0.785, 0.785, rect, 0.03)).toBe('se');
  });

  it('detects body interior and outside regions', () => {
    expect(hitTestPipBox(0.65, 0.65, rect)).toBe('body');
    expect(hitTestPipBox(0.2, 0.2, rect)).toBe('none');
    expect(hitTestPipBox(0.95, 0.95, rect)).toBe('none');
    expect(hitTestPipBox(Number.NaN, 0.65, rect)).toBe('none');
  });
});

describe('applyPipDragResize', () => {
  const start: NormalizedRect = { x: 0.4, y: 0.4, w: 0.3, h: 0.3 };

  it('leaves rect unchanged for none target', () => {
    expect(applyPipDragResize(start, 'none', 0.2, -0.2)).toEqual(start);
  });

  it('drags body preserving dimensions and clamping at viewport walls', () => {
    const moved = applyPipDragResize(start, 'body', -0.1, 0.05);
    expect(moved.x).toBeCloseTo(0.3, 6);
    expect(moved.y).toBeCloseTo(0.45, 6);
    expect(moved.w).toBeCloseTo(0.3, 6);
    expect(moved.h).toBeCloseTo(0.3, 6);

    const hitBottomRight = applyPipDragResize(start, 'body', 5, 5);
    expect(hitBottomRight.x).toBeCloseTo(0.7, 6);
    expect(hitBottomRight.y).toBeCloseTo(0.7, 6);
    expect(hitBottomRight.w).toBeCloseTo(0.3, 6);
    expect(hitBottomRight.h).toBeCloseTo(0.3, 6);

    const hitTopLeft = applyPipDragResize(start, 'body', -5, -5);
    expect(hitTopLeft.x).toBe(0);
    expect(hitTopLeft.y).toBe(0);
    expect(hitTopLeft.w).toBeCloseTo(0.3, 6);
    expect(hitTopLeft.h).toBeCloseTo(0.3, 6);
  });

  it('resizes nw anchoring the se corner and enforcing minimum size', () => {
    const expanded = applyPipDragResize(start, 'nw', -0.1, -0.05);
    expect(expanded.x).toBeCloseTo(0.3, 6);
    expect(expanded.y).toBeCloseTo(0.35, 6);
    expect(expanded.x + expanded.w).toBeCloseTo(0.7, 6);
    expect(expanded.y + expanded.h).toBeCloseTo(0.7, 6);

    const crushed = applyPipDragResize(start, 'nw', 0.9, 0.9);
    expect(crushed.w).toBeCloseTo(MIN_PIP_WIDTH, 6);
    expect(crushed.h).toBeCloseTo(MIN_PIP_HEIGHT, 6);
    expect(crushed.x + crushed.w).toBeCloseTo(0.7, 6);
    expect(crushed.y + crushed.h).toBeCloseTo(0.7, 6);
  });

  it('resizes ne anchoring the sw corner and clamping at top-right bounds', () => {
    const resized = applyPipDragResize(start, 'ne', 0.5, -0.6);
    expect(resized.x).toBeCloseTo(0.4, 6);
    expect(resized.y).toBe(0);
    expect(resized.x + resized.w).toBeCloseTo(1, 6);
    expect(resized.y + resized.h).toBeCloseTo(0.7, 6);

    const crushed = applyPipDragResize(start, 'ne', -0.9, 0.9);
    expect(crushed.x).toBeCloseTo(0.4, 6);
    expect(crushed.w).toBeCloseTo(MIN_PIP_WIDTH, 6);
    expect(crushed.h).toBeCloseTo(MIN_PIP_HEIGHT, 6);
    expect(crushed.y + crushed.h).toBeCloseTo(0.7, 6);
  });

  it('resizes sw anchoring the ne corner and clamping at bottom-left bounds', () => {
    const resized = applyPipDragResize(start, 'sw', -0.8, 0.8);
    expect(resized.x).toBe(0);
    expect(resized.y).toBeCloseTo(0.4, 6);
    expect(resized.x + resized.w).toBeCloseTo(0.7, 6);
    expect(resized.y + resized.h).toBeCloseTo(1, 6);

    const crushed = applyPipDragResize(start, 'sw', 0.9, -0.9);
    expect(crushed.y).toBeCloseTo(0.4, 6);
    expect(crushed.w).toBeCloseTo(MIN_PIP_WIDTH, 6);
    expect(crushed.h).toBeCloseTo(MIN_PIP_HEIGHT, 6);
    expect(crushed.x + crushed.w).toBeCloseTo(0.7, 6);
  });

  it('resizes se anchoring the nw corner and clamping at bottom-right bounds', () => {
    const resized = applyPipDragResize(start, 'se', 0.8, 0.8);
    expect(resized.x).toBeCloseTo(0.4, 6);
    expect(resized.y).toBeCloseTo(0.4, 6);
    expect(resized.x + resized.w).toBeCloseTo(1, 6);
    expect(resized.y + resized.h).toBeCloseTo(1, 6);

    const crushed = applyPipDragResize(start, 'se', -0.9, -0.9);
    expect(crushed.x).toBeCloseTo(0.4, 6);
    expect(crushed.y).toBeCloseTo(0.4, 6);
    expect(crushed.w).toBeCloseTo(MIN_PIP_WIDTH, 6);
    expect(crushed.h).toBeCloseTo(MIN_PIP_HEIGHT, 6);
  });
});

describe('localStorage persistence (loadPipLayout / savePipLayout)', () => {
  it('migrates legacy swap preset to bottom-right + swapped:true and round-trips swapped state', () => {
    const storage = createMemoryStorage();
    const legacyState: PipLayoutState = {
      preset: 'swap',
      freeformEnabled: true,
      freeformRect: { x: 0.95, y: -0.1, w: 0.25, h: 0.3 },
    };

    savePipLayout(legacyState, storage);
    const loaded = loadPipLayout(storage);

    expect(loaded.preset).toBe('bottom-right');
    expect(loaded.swapped).toBe(true);
    expect(loaded.freeformEnabled).toBe(true);
    expect(loaded.freeformRect.x).toBeCloseTo(0.75, 6);
    expect(loaded.freeformRect.y).toBe(0);
    expect(loaded.freeformRect.w).toBeCloseTo(0.25, 6);
    expect(loaded.freeformRect.h).toBeCloseTo(0.3, 6);

    savePipLayout({ preset: 'side-by-side', freeformEnabled: true, freeformRect: DEFAULT_PIP_RECT, swapped: true }, storage);
    const loadedSplit = loadPipLayout(storage);
    expect(loadedSplit.preset).toBe('side-by-side');
    expect(loadedSplit.swapped).toBe(true);
  });

  it('returns default layout when storage is null, empty, corrupt JSON, or wrong schema', () => {
    expect(loadPipLayout(null)).toEqual(DEFAULT_PIP_LAYOUT);
    expect(loadPipLayout(createMemoryStorage())).toEqual(DEFAULT_PIP_LAYOUT);
    expect(
      loadPipLayout(createMemoryStorage({ [PIP_LAYOUT_STORAGE_KEY]: '{not valid json' })),
    ).toEqual(DEFAULT_PIP_LAYOUT);
    expect(
      loadPipLayout(createMemoryStorage({ [PIP_LAYOUT_STORAGE_KEY]: '["array"]' })),
    ).toEqual(DEFAULT_PIP_LAYOUT);

    const partialInvalid = loadPipLayout(
      createMemoryStorage({
        [PIP_LAYOUT_STORAGE_KEY]: JSON.stringify({
          preset: 'unknown-preset',
          freeformEnabled: 'yes',
          freeformRect: { x: 'bad', y: 0.1, w: 0.2, h: 0.2 },
        }),
      }),
    );
    expect(partialInvalid).toEqual(DEFAULT_PIP_LAYOUT);
  });

  it('handles storage implementations that throw errors without crashing', () => {
    const throwingStorage = {
      getItem(): string | null {
        throw new Error('SecurityError');
      },
      setItem(): void {
        throw new Error('QuotaExceededError');
      },
    };

    expect(() => savePipLayout(DEFAULT_PIP_LAYOUT, throwingStorage)).not.toThrow();
    expect(loadPipLayout(throwingStorage)).toEqual(DEFAULT_PIP_LAYOUT);
  });
});
