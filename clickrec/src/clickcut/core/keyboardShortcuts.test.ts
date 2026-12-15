import { describe, expect, it } from 'vitest';
import {
  isTextEntryTarget,
  shouldDeleteSelectedMarker,
  type DeleteMarkerShortcutContext,
} from './keyboardShortcuts';

const base: DeleteMarkerShortcutContext = {
  key: 'Delete',
  target: { tagName: 'BODY' },
  dialogOpen: false,
  hasActiveTake: true,
  selectedMarkerId: 'marker-1',
};

describe('shouldDeleteSelectedMarker', () => {
  it('fires for Delete and Backspace with a pin selected on the active take', () => {
    expect(shouldDeleteSelectedMarker(base)).toBe(true);
    expect(shouldDeleteSelectedMarker({ ...base, key: 'Backspace' })).toBe(true);
    expect(
      shouldDeleteSelectedMarker({ ...base, target: { tagName: 'CANVAS' } }),
    ).toBe(true);
    expect(shouldDeleteSelectedMarker({ ...base, target: null })).toBe(true);
  });

  it('does not fire for other keys', () => {
    expect(shouldDeleteSelectedMarker({ ...base, key: 'x' })).toBe(false);
    expect(shouldDeleteSelectedMarker({ ...base, key: 'Enter' })).toBe(false);
  });

  it('fires for D (either case) under the same guards as Delete', () => {
    expect(shouldDeleteSelectedMarker({ ...base, key: 'd' })).toBe(true);
    expect(shouldDeleteSelectedMarker({ ...base, key: 'D' })).toBe(true);
    expect(
      shouldDeleteSelectedMarker({ ...base, key: 'd', selectedMarkerId: null }),
    ).toBe(false);
    expect(
      shouldDeleteSelectedMarker({ ...base, key: 'd', hasActiveTake: false }),
    ).toBe(false);
    expect(
      shouldDeleteSelectedMarker({ ...base, key: 'd', dialogOpen: true }),
    ).toBe(false);
    expect(
      shouldDeleteSelectedMarker({
        ...base,
        key: 'd',
        target: { tagName: 'INPUT', type: 'text' },
      }),
    ).toBe(false);
    expect(
      shouldDeleteSelectedMarker({
        ...base,
        key: 'd',
        target: { tagName: 'INPUT', type: 'range' },
      }),
    ).toBe(true);
  });

  it('does not fire for D with Ctrl/Meta/Alt held', () => {
    expect(
      shouldDeleteSelectedMarker({ ...base, key: 'd', hasModifier: true }),
    ).toBe(false);
    expect(
      shouldDeleteSelectedMarker({ ...base, key: 'D', hasModifier: true }),
    ).toBe(false);
  });

  it('requires a selected marker and an active take', () => {
    expect(shouldDeleteSelectedMarker({ ...base, selectedMarkerId: null })).toBe(false);
    expect(shouldDeleteSelectedMarker({ ...base, hasActiveTake: false })).toBe(false);
  });

  it('does not fire while a dialog is open', () => {
    expect(shouldDeleteSelectedMarker({ ...base, dialogOpen: true })).toBe(false);
  });

  it('does not fire from text-entry contexts', () => {
    const targets = [
      { tagName: 'INPUT', type: 'text' },
      { tagName: 'INPUT', type: 'search' },
      { tagName: 'INPUT' }, // type defaults to text
      { tagName: 'TEXTAREA' },
      { tagName: 'SELECT' },
      { tagName: 'DIV', isContentEditable: true },
    ];
    for (const target of targets) {
      expect(shouldDeleteSelectedMarker({ ...base, target })).toBe(false);
    }
  });

  it('still fires from non-text controls (sliders, checkboxes, buttons)', () => {
    const targets = [
      { tagName: 'INPUT', type: 'range' },
      { tagName: 'INPUT', type: 'checkbox' },
      { tagName: 'INPUT', type: 'radio' },
      { tagName: 'BUTTON' },
    ];
    for (const target of targets) {
      expect(shouldDeleteSelectedMarker({ ...base, target })).toBe(true);
    }
  });
});

describe('isTextEntryTarget', () => {
  it('classifies elements', () => {
    expect(isTextEntryTarget(null)).toBe(false);
    expect(isTextEntryTarget({ tagName: 'input', type: 'TEXT' })).toBe(true);
    expect(isTextEntryTarget({ tagName: 'input', type: 'range' })).toBe(false);
    expect(isTextEntryTarget({ tagName: 'textarea' })).toBe(true);
    expect(isTextEntryTarget({ tagName: 'select' })).toBe(true);
    expect(isTextEntryTarget({ tagName: 'div', isContentEditable: true })).toBe(true);
    expect(isTextEntryTarget({ tagName: 'div' })).toBe(false);
  });
});
