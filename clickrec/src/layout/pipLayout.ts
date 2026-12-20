import type {
  LayoutDrawOp,
  NormalizedRect,
  PipHitTarget,
  PipLayoutState,
  PipPreset,
  VideoDimensions,
} from '../types/clickrec';

export const PIP_LAYOUT_STORAGE_KEY = 'clickrec:pip-layout:v1';

export const MIN_PIP_WIDTH = 0.12;
export const MIN_PIP_HEIGHT = 0.12;
export const DEFAULT_PIP_MARGIN = 0.03;

export const DEFAULT_PIP_RECT: NormalizedRect = {
  x: 1 - 1 / 3 - DEFAULT_PIP_MARGIN,
  y: 1 - 1 / 3 - DEFAULT_PIP_MARGIN,
  w: 1 / 3,
  h: 1 / 3,
};

export const DEFAULT_PIP_LAYOUT: PipLayoutState = {
  preset: 'bottom-right',
  freeformEnabled: true,
  freeformRect: { ...DEFAULT_PIP_RECT },
  swapped: false,
};

const VALID_PRESETS: ReadonlySet<PipPreset> = new Set<PipPreset>([
  'bottom-right',
  'swap',
  'main-only',
  'side-by-side',
]);

function clamp(value: number, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

function cloneDefaultLayout(): PipLayoutState {
  return {
    preset: DEFAULT_PIP_LAYOUT.preset,
    freeformEnabled: DEFAULT_PIP_LAYOUT.freeformEnabled,
    freeformRect: { ...DEFAULT_PIP_RECT },
    swapped: false,
  };
}

function getDefaultStorage(): Storage | null {
  try {
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis && globalThis.localStorage) {
      return globalThis.localStorage;
    }
  } catch {
    // Access to localStorage can throw in restricted or private contexts.
  }
  return null;
}

function isValidDims(dims: VideoDimensions | null | undefined): dims is VideoDimensions {
  return Boolean(
    dims &&
      Number.isFinite(dims.width) &&
      Number.isFinite(dims.height) &&
      dims.width > 0 &&
      dims.height > 0,
  );
}

/**
 * Clamps a normalized PiP rectangle into [0, 1] bounds while enforcing minimum
 * width/height and sanitizing NaN/Infinity inputs.
 */
export function clampNormalizedRect(rect: NormalizedRect): NormalizedRect {
  const rawW = Number.isFinite(rect.w) ? rect.w : DEFAULT_PIP_RECT.w;
  const rawH = Number.isFinite(rect.h) ? rect.h : DEFAULT_PIP_RECT.h;
  const rawX = Number.isFinite(rect.x) ? rect.x : 0;
  const rawY = Number.isFinite(rect.y) ? rect.y : 0;

  const w = clamp(rawW, MIN_PIP_WIDTH, 1);
  const h = clamp(rawH, MIN_PIP_HEIGHT, 1);
  const x = clamp(rawX, 0, Math.max(0, 1 - w));
  const y = clamp(rawY, 0, Math.max(0, 1 - h));

  return { x, y, w, h };
}

/**
 * Loads persisted PiP layout state from storage, falling back cleanly to
 * DEFAULT_PIP_LAYOUT on missing storage, corrupt JSON, or invalid schema fields.
 * Migrates legacy `preset === 'swap'` to `{ preset: 'bottom-right', swapped: true }`.
 */
export function loadPipLayout(storage?: Pick<Storage, 'getItem'> | null): PipLayoutState {
  const targetStorage = storage === undefined ? getDefaultStorage() : storage;
  if (!targetStorage) {
    return cloneDefaultLayout();
  }

  let raw: string | null;
  try {
    raw = targetStorage.getItem(PIP_LAYOUT_STORAGE_KEY);
  } catch {
    return cloneDefaultLayout();
  }

  if (!raw) {
    return cloneDefaultLayout();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return cloneDefaultLayout();
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return cloneDefaultLayout();
  }

  const record = parsed as Record<string, unknown>;
  const rawPreset: PipPreset =
    typeof record.preset === 'string' && VALID_PRESETS.has(record.preset as PipPreset)
      ? (record.preset as PipPreset)
      : DEFAULT_PIP_LAYOUT.preset;

  const preset: PipPreset = rawPreset === 'swap' ? 'bottom-right' : rawPreset;
  const swapped = rawPreset === 'swap' ? true : Boolean(record.swapped);

  const freeformEnabled =
    typeof record.freeformEnabled === 'boolean'
      ? record.freeformEnabled
      : DEFAULT_PIP_LAYOUT.freeformEnabled;

  let freeformRect: NormalizedRect = { ...DEFAULT_PIP_RECT };
  if (
    record.freeformRect &&
    typeof record.freeformRect === 'object' &&
    !Array.isArray(record.freeformRect)
  ) {
    const r = record.freeformRect as Record<string, unknown>;
    if (
      typeof r.x === 'number' &&
      typeof r.y === 'number' &&
      typeof r.w === 'number' &&
      typeof r.h === 'number'
    ) {
      freeformRect = clampNormalizedRect({ x: r.x, y: r.y, w: r.w, h: r.h });
    }
  }

  return { preset, freeformEnabled, freeformRect, swapped };
}

/**
 * Persists a sanitized, clamped PiP layout state to storage.
 */
export function savePipLayout(
  state: PipLayoutState,
  storage?: Pick<Storage, 'setItem'> | null,
): void {
  const targetStorage = storage === undefined ? getDefaultStorage() : storage;
  if (!targetStorage) {
    return;
  }

  const preset: PipPreset =
    state.preset === 'swap'
      ? 'bottom-right'
      : VALID_PRESETS.has(state.preset)
        ? state.preset
        : DEFAULT_PIP_LAYOUT.preset;

  const sanitized: PipLayoutState = {
    preset,
    freeformEnabled: Boolean(state.freeformEnabled),
    freeformRect: clampNormalizedRect(state.freeformRect),
    swapped: state.preset === 'swap' ? !Boolean(state.swapped) : Boolean(state.swapped),
  };

  try {
    targetStorage.setItem(PIP_LAYOUT_STORAGE_KEY, JSON.stringify(sanitized));
  } catch {
    // Ignore QuotaExceededError or private-browsing storage restrictions.
  }
}

/**
 * Computes aspect-preserving center-crop (object-fit: cover) source coordinates.
 */
export function computeCoverCrop(
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
): { sx: number; sy: number; sw: number; sh: number } {
  const srcAspect = srcW / srcH;
  const dstAspect = dstW / dstH;

  if (srcAspect > dstAspect) {
    const sh = srcH;
    const sw = srcH * dstAspect;
    const sx = (srcW - sw) / 2;
    return { sx, sy: 0, sw, sh };
  }

  const sw = srcW;
  const sh = srcW / dstAspect;
  const sy = (srcH - sh) / 2;
  return { sx: 0, sy, sw, sh };
}

function createDrawOp(
  source: 'main' | 'sub',
  dims: VideoDimensions | null,
  dx: number,
  dy: number,
  dw: number,
  dh: number,
  border = false,
): LayoutDrawOp | null {
  if (!isValidDims(dims) || !Number.isFinite(dw) || !Number.isFinite(dh) || dw <= 0 || dh <= 0) {
    return null;
  }

  const crop = computeCoverCrop(dims.width, dims.height, dw, dh);
  return {
    source,
    ...crop,
    dx,
    dy,
    dw,
    dh,
    ...(border ? { border: true } : {}),
  };
}

/**
 * Computes ordered canvas draw operations for the active layout preset and
 * available video sources. PiP overlay layers set `border: true`.
 */
export function computeLayoutDraws(
  state: PipLayoutState,
  canvasW: number,
  canvasH: number,
  mainDims: VideoDimensions | null,
  subDims: VideoDimensions | null,
): LayoutDrawOp[] {
  if (!Number.isFinite(canvasW) || !Number.isFinite(canvasH) || canvasW <= 0 || canvasH <= 0) {
    return [];
  }

  const ops: LayoutDrawOp[] = [];
  const pipRect = state.freeformEnabled
    ? clampNormalizedRect(state.freeformRect)
    : DEFAULT_PIP_RECT;

  const pipDx = pipRect.x * canvasW;
  const pipDy = pipRect.y * canvasH;
  const pipDw = pipRect.w * canvasW;
  const pipDh = pipRect.h * canvasH;

  const effectivePreset = state.preset === 'swap' ? 'bottom-right' : state.preset;
  const wantSwap = state.preset === 'swap' ? !Boolean(state.swapped) : Boolean(state.swapped);
  const canSwap = wantSwap && isValidDims(subDims);

  const primarySource: 'main' | 'sub' = canSwap ? 'sub' : 'main';
  const primaryDims = canSwap ? subDims : mainDims;
  const secondarySource: 'main' | 'sub' = canSwap ? 'main' : 'sub';
  const secondaryDims = canSwap ? mainDims : subDims;

  switch (effectivePreset) {
    case 'main-only': {
      const primaryOp = createDrawOp(primarySource, primaryDims, 0, 0, canvasW, canvasH);
      if (primaryOp) ops.push(primaryOp);
      break;
    }

    case 'bottom-right': {
      const primaryOp = createDrawOp(primarySource, primaryDims, 0, 0, canvasW, canvasH);
      if (primaryOp) ops.push(primaryOp);

      const pipOp = createDrawOp(secondarySource, secondaryDims, pipDx, pipDy, pipDw, pipDh, true);
      if (pipOp) ops.push(pipOp);
      break;
    }

    case 'side-by-side': {
      const leftW = canvasW / 2;
      const rightW = canvasW - leftW;

      const leftOp = createDrawOp(primarySource, primaryDims, 0, 0, leftW, canvasH);
      if (leftOp) ops.push(leftOp);

      const rightOp = createDrawOp(secondarySource, secondaryDims, leftW, 0, rightW, canvasH);
      if (rightOp) ops.push(rightOp);
      break;
    }
  }

  return ops;
}

/**
 * Computes the single full-canvas draw operation for the clean primary-only
 * video stream (without PiP overlay or side-by-side split). Follows Swap Cams
 * identically to {@link computeLayoutDraws}.
 */
export function computePrimaryOnlyDraw(
  state: PipLayoutState,
  canvasW: number,
  canvasH: number,
  mainDims: VideoDimensions | null,
  subDims: VideoDimensions | null,
): LayoutDrawOp | null {
  if (!Number.isFinite(canvasW) || !Number.isFinite(canvasH) || canvasW <= 0 || canvasH <= 0) {
    return null;
  }
  const wantSwap = state.preset === 'swap' ? !Boolean(state.swapped) : Boolean(state.swapped);
  const canSwap = wantSwap && isValidDims(subDims);
  const primarySource: 'main' | 'sub' = canSwap ? 'sub' : 'main';
  const primaryDims = canSwap ? subDims : mainDims;
  return createDrawOp(primarySource, primaryDims, 0, 0, canvasW, canvasH);
}

/**
 * Returns the normalized region occupied by the secondary PiP/split view for
 * the given layout state, or null in main-only mode.
 */
export function getEffectivePipRect(state: PipLayoutState): NormalizedRect | null {
  const effectivePreset = state.preset === 'swap' ? 'bottom-right' : state.preset;
  if (effectivePreset === 'bottom-right') {
    return state.freeformEnabled
      ? clampNormalizedRect(state.freeformRect)
      : { ...DEFAULT_PIP_RECT };
  }
  if (effectivePreset === 'side-by-side') {
    return { x: 0.5, y: 0, w: 0.5, h: 1 };
  }
  return null;
}

/**
 * Hit-tests normalized pointer coordinates [0, 1] against a PiP rectangle.
 * Corner resize handles are checked before the interior `'body'` region.
 */
export function hitTestPipBox(
  nx: number,
  ny: number,
  rect: NormalizedRect,
  handleTolerance = 0.03,
): PipHitTarget {
  if (!Number.isFinite(nx) || !Number.isFinite(ny)) {
    return 'none';
  }

  const r = clampNormalizedRect(rect);
  const tol =
    Number.isFinite(handleTolerance) && handleTolerance > 0 ? handleTolerance : 0.03;

  const corners: Array<{ target: PipHitTarget; cx: number; cy: number }> = [
    { target: 'nw', cx: r.x, cy: r.y },
    { target: 'ne', cx: r.x + r.w, cy: r.y },
    { target: 'sw', cx: r.x, cy: r.y + r.h },
    { target: 'se', cx: r.x + r.w, cy: r.y + r.h },
  ];

  let bestCorner: PipHitTarget = 'none';
  let bestDistSq = Infinity;

  for (const corner of corners) {
    if (Math.abs(nx - corner.cx) <= tol && Math.abs(ny - corner.cy) <= tol) {
      const dx = nx - corner.cx;
      const dy = ny - corner.cy;
      const distSq = dx * dx + dy * dy;
      if (distSq < bestDistSq) {
        bestDistSq = distSq;
        bestCorner = corner.target;
      }
    }
  }

  if (bestCorner !== 'none') {
    return bestCorner;
  }

  if (nx >= r.x && nx <= r.x + r.w && ny >= r.y && ny <= r.y + r.h) {
    return 'body';
  }

  return 'none';
}

/**
 * Applies a normalized drag or corner-resize delta to a starting PiP rect.
 * Resizing anchors the opposite edges so dragging past them clamps cleanly
 * to MIN_PIP_WIDTH / MIN_PIP_HEIGHT without flipping or drifting.
 */
export function applyPipDragResize(
  startRect: NormalizedRect,
  target: PipHitTarget,
  dx: number,
  dy: number,
): NormalizedRect {
  const r = clampNormalizedRect(startRect);
  const safeDx = Number.isFinite(dx) ? dx : 0;
  const safeDy = Number.isFinite(dy) ? dy : 0;

  if (target === 'none') {
    return r;
  }

  if (target === 'body') {
    return {
      x: clamp(r.x + safeDx, 0, Math.max(0, 1 - r.w)),
      y: clamp(r.y + safeDy, 0, Math.max(0, 1 - r.h)),
      w: r.w,
      h: r.h,
    };
  }

  const left = r.x;
  const top = r.y;
  const right = Math.min(1, r.x + r.w);
  const bottom = Math.min(1, r.y + r.h);

  switch (target) {
    case 'nw': {
      const newLeft = clamp(left + safeDx, 0, right - MIN_PIP_WIDTH);
      const newTop = clamp(top + safeDy, 0, bottom - MIN_PIP_HEIGHT);
      return { x: newLeft, y: newTop, w: right - newLeft, h: bottom - newTop };
    }
    case 'ne': {
      const newRight = clamp(right + safeDx, left + MIN_PIP_WIDTH, 1);
      const newTop = clamp(top + safeDy, 0, bottom - MIN_PIP_HEIGHT);
      return { x: left, y: newTop, w: newRight - left, h: bottom - newTop };
    }
    case 'sw': {
      const newLeft = clamp(left + safeDx, 0, right - MIN_PIP_WIDTH);
      const newBottom = clamp(bottom + safeDy, top + MIN_PIP_HEIGHT, 1);
      return { x: newLeft, y: top, w: right - newLeft, h: newBottom - top };
    }
    case 'se': {
      const newRight = clamp(right + safeDx, left + MIN_PIP_WIDTH, 1);
      const newBottom = clamp(bottom + safeDy, top + MIN_PIP_HEIGHT, 1);
      return { x: left, y: top, w: newRight - left, h: newBottom - top };
    }
  }
}
