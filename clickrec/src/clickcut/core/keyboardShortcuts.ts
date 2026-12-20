/**
 * Decision logic and pure resolvers for ClickCut keyboard shortcuts:
 * - `Delete` / `Backspace`: delete currently selected pin.
 * - `M`: unified marker toggle (remove hovered/selected/nearby pin, or add at playhead).
 * - `X`: keep/cut section toggle (hovered segment override, else segment at playhead).
 */

export interface ShortcutTargetLike {
  tagName?: string;
  type?: string;
  isContentEditable?: boolean;
}

const TEXT_INPUT_TYPES = new Set([
  '',
  'text',
  'search',
  'url',
  'tel',
  'email',
  'password',
  'number',
  'date',
  'time',
  'datetime-local',
  'month',
  'week',
]);

export function isTextEntryTarget(
  target: ShortcutTargetLike | null | undefined,
): boolean {
  if (!target) return false;
  if (target.isContentEditable) return true;
  const tag = (target.tagName ?? '').toUpperCase();
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') {
    return TEXT_INPUT_TYPES.has((target.type ?? 'text').toLowerCase());
  }
  return false;
}

export interface DeleteMarkerShortcutContext {
  key: string;
  /** True when Ctrl, Meta, or Alt is held (Shift alone is fine). */
  hasModifier?: boolean;
  target: ShortcutTargetLike | null | undefined;
  dialogOpen: boolean;
  hasActiveTake: boolean;
  selectedMarkerId: string | null;
}

export function shouldDeleteSelectedMarker(
  ctx: DeleteMarkerShortcutContext,
): boolean {
  const isNamedDeleteKey = ctx.key === 'Delete' || ctx.key === 'Backspace';
  if (!isNamedDeleteKey) return false;
  if (ctx.dialogOpen) return false;
  if (isTextEntryTarget(ctx.target)) return false;
  return ctx.hasActiveTake && Boolean(ctx.selectedMarkerId);
}

export interface LetterShortcutContext {
  key: string;
  hasModifier?: boolean;
  target: ShortcutTargetLike | null | undefined;
  dialogOpen: boolean;
  hasActiveTake: boolean;
}

export function shouldToggleMarkerShortcut(ctx: LetterShortcutContext): boolean {
  if (ctx.key.length !== 1 || ctx.key.toLowerCase() !== 'm') return false;
  if (ctx.hasModifier) return false;
  if (ctx.dialogOpen) return false;
  if (isTextEntryTarget(ctx.target)) return false;
  return ctx.hasActiveTake;
}

export function shouldToggleSegmentShortcut(ctx: LetterShortcutContext): boolean {
  if (ctx.key.length !== 1 || ctx.key.toLowerCase() !== 'x') return false;
  if (ctx.hasModifier) return false;
  if (ctx.dialogOpen) return false;
  if (isTextEntryTarget(ctx.target)) return false;
  return ctx.hasActiveTake;
}

export interface MarkerToggleContext {
  markers: readonly { id: string; time: number }[];
  playheadTimeSec: number;
  hoveredMarkerId: string | null;
  selectedMarkerId: string | null;
  selectedMarkerExplicit: boolean;
  proximitySec: number;
}

export type MarkerToggleResolution =
  | { action: 'delete'; markerId: string }
  | { action: 'add'; timeSec: number };

export function resolveMarkerToggleAction(
  ctx: MarkerToggleContext,
): MarkerToggleResolution {
  if (ctx.hoveredMarkerId && ctx.markers.some((m) => m.id === ctx.hoveredMarkerId)) {
    return { action: 'delete', markerId: ctx.hoveredMarkerId };
  }
  if (
    ctx.selectedMarkerExplicit &&
    ctx.selectedMarkerId &&
    ctx.markers.some((m) => m.id === ctx.selectedMarkerId)
  ) {
    return { action: 'delete', markerId: ctx.selectedMarkerId };
  }
  let nearest: { id: string; dist: number } | null = null;
  const maxDist = Math.max(0, ctx.proximitySec);
  for (const m of ctx.markers) {
    const dist = Math.abs(m.time - ctx.playheadTimeSec);
    if (dist <= maxDist && (!nearest || dist < nearest.dist)) {
      nearest = { id: m.id, dist };
    }
  }
  if (nearest) {
    return { action: 'delete', markerId: nearest.id };
  }
  return { action: 'add', timeSec: ctx.playheadTimeSec };
}

export interface SegmentToggleTargetContext {
  hoveredSegment: { takeId: string; segmentId: string } | null;
  activeTake: {
    id: string;
    segments: readonly { id: string; start: number; end: number }[];
  } | null;
  playheadTimeSec: number;
}

export function resolveSegmentToggleTarget(
  ctx: SegmentToggleTargetContext,
): { takeId: string; segmentId: string } | null {
  if (ctx.hoveredSegment) {
    return ctx.hoveredSegment;
  }
  if (!ctx.activeTake || ctx.activeTake.segments.length === 0) {
    return null;
  }
  const segs = ctx.activeTake.segments;
  const match =
    segs.find(
      (seg, idx) =>
        ctx.playheadTimeSec >= seg.start &&
        (ctx.playheadTimeSec < seg.end ||
          (idx === segs.length - 1 && ctx.playheadTimeSec <= seg.end)),
    ) ?? segs.find((seg) => ctx.playheadTimeSec >= seg.start && ctx.playheadTimeSec <= seg.end);
  return match ? { takeId: ctx.activeTake.id, segmentId: match.id } : null;
}
