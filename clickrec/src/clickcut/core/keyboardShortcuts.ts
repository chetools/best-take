/**
 * Decision logic for the Delete/Backspace/D "delete selected pin"
 * shortcut (wired in App.tsx; the bindings are listed in the
 * shortcuts help). D was verified unassigned elsewhere in the app
 * before it was added here.
 *
 * The shortcut fires unless the keystroke belongs to a text-entry
 * context: a text-like input, a textarea, a select, or a
 * contentEditable element. Non-text controls (range sliders,
 * checkboxes, buttons, the canvas, the page body) do NOT block it —
 * adjusting a slider and then pressing Delete must still remove the
 * selected pin. An open dialog also blocks it: Delete must not reach
 * through a modal and delete a pin behind it. The letter D carries
 * one extra guard the named keys do not need: it does not fire with
 * Ctrl/Meta/Alt held, so browser chords such as Ctrl+D keep their
 * native meaning.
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
  const isDKey = ctx.key.length === 1 && ctx.key.toLowerCase() === 'd';
  if (!isNamedDeleteKey && !isDKey) return false;
  if (isDKey && ctx.hasModifier) return false;
  if (ctx.dialogOpen) return false;
  if (isTextEntryTarget(ctx.target)) return false;
  return ctx.hasActiveTake && Boolean(ctx.selectedMarkerId);
}
