import { describe, expect, it } from 'vitest';
import {
  isTextEntryTarget,
  resolveMarkerToggleAction,
  resolveSegmentToggleTarget,
  shouldDeleteSelectedMarker,
  shouldToggleMarkerShortcut,
  shouldToggleSegmentShortcut,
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

  it('does not fire for D or other letter keys (M is the unified toggle)', () => {
    expect(shouldDeleteSelectedMarker({ ...base, key: 'd' })).toBe(false);
    expect(shouldDeleteSelectedMarker({ ...base, key: 'D' })).toBe(false);
    expect(shouldDeleteSelectedMarker({ ...base, key: 'x' })).toBe(false);
    expect(shouldDeleteSelectedMarker({ ...base, key: 'm' })).toBe(false);
    expect(shouldDeleteSelectedMarker({ ...base, key: 'Enter' })).toBe(false);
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
      { tagName: 'INPUT' },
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

describe('shouldToggleMarkerShortcut & shouldToggleSegmentShortcut', () => {
  const letterBase = {
    key: 'm',
    hasModifier: false,
    target: { tagName: 'BODY' },
    dialogOpen: false,
    hasActiveTake: true,
  };

  it('recognizes M/m cleanly and ignores modifiers, dialogs, and text inputs', () => {
    expect(shouldToggleMarkerShortcut(letterBase)).toBe(true);
    expect(shouldToggleMarkerShortcut({ ...letterBase, key: 'M' })).toBe(true);
    expect(shouldToggleMarkerShortcut({ ...letterBase, hasModifier: true })).toBe(false);
    expect(shouldToggleMarkerShortcut({ ...letterBase, dialogOpen: true })).toBe(false);
    expect(shouldToggleMarkerShortcut({ ...letterBase, hasActiveTake: false })).toBe(false);
    expect(
      shouldToggleMarkerShortcut({
        ...letterBase,
        target: { tagName: 'INPUT', type: 'text' },
      }),
    ).toBe(false);
    expect(shouldToggleMarkerShortcut({ ...letterBase, key: 'x' })).toBe(false);
  });

  it('recognizes X/x cleanly and ignores modifiers, dialogs, and text inputs', () => {
    expect(shouldToggleSegmentShortcut({ ...letterBase, key: 'x' })).toBe(true);
    expect(shouldToggleSegmentShortcut({ ...letterBase, key: 'X' })).toBe(true);
    expect(shouldToggleSegmentShortcut({ ...letterBase, key: 'x', hasModifier: true })).toBe(
      false,
    );
    expect(shouldToggleSegmentShortcut({ ...letterBase, key: 'x', dialogOpen: true })).toBe(
      false,
    );
    expect(shouldToggleSegmentShortcut({ ...letterBase, key: 'x', hasActiveTake: false })).toBe(
      false,
    );
    expect(
      shouldToggleSegmentShortcut({
        ...letterBase,
        key: 'x',
        target: { tagName: 'TEXTAREA' },
      }),
    ).toBe(false);
    expect(shouldToggleSegmentShortcut({ ...letterBase, key: 'm' })).toBe(false);
  });
});

describe('resolveMarkerToggleAction', () => {
  const markers = [
    { id: 'm1', time: 2.0 },
    { id: 'm2', time: 8.5 },
  ];

  it('deletes the hovered marker first regardless of playhead position', () => {
    expect(
      resolveMarkerToggleAction({
        markers,
        playheadTimeSec: 15.0,
        hoveredMarkerId: 'm1',
        selectedMarkerId: 'm2',
        selectedMarkerExplicit: true,
        proximitySec: 0.3,
      }),
    ).toEqual({ action: 'delete', markerId: 'm1' });
  });

  it('deletes an explicitly selected marker when nothing is hovered', () => {
    expect(
      resolveMarkerToggleAction({
        markers,
        playheadTimeSec: 15.0,
        hoveredMarkerId: null,
        selectedMarkerId: 'm2',
        selectedMarkerExplicit: true,
        proximitySec: 0.3,
      }),
    ).toEqual({ action: 'delete', markerId: 'm2' });
  });

  it('toggles OFF a nearby pin when M is pressed at the playhead (immediate toggle on/off)', () => {
    expect(
      resolveMarkerToggleAction({
        markers,
        playheadTimeSec: 2.15,
        hoveredMarkerId: null,
        selectedMarkerId: 'm1',
        selectedMarkerExplicit: false,
        proximitySec: 0.3,
      }),
    ).toEqual({ action: 'delete', markerId: 'm1' });
  });

  it('adds a new marker when playback has moved beyond proximity even if prior marker was auto-selected', () => {
    expect(
      resolveMarkerToggleAction({
        markers,
        playheadTimeSec: 5.0,
        hoveredMarkerId: null,
        selectedMarkerId: 'm1',
        selectedMarkerExplicit: false,
        proximitySec: 0.3,
      }),
    ).toEqual({ action: 'add', timeSec: 5.0 });
  });
});

describe('resolveSegmentToggleTarget', () => {
  const take = {
    id: 'take-1',
    segments: [
      { id: 's1', start: 0, end: 4 },
      { id: 's2', start: 4, end: 10 },
    ],
  };

  it('prefers the mouse-hovered segment over the playhead position', () => {
    expect(
      resolveSegmentToggleTarget({
        hoveredSegment: { takeId: 'take-1', segmentId: 's2' },
        activeTake: take,
        playheadTimeSec: 1.5,
      }),
    ).toEqual({ takeId: 'take-1', segmentId: 's2' });
  });

  it('falls back to the segment under the playhead when nothing is hovered', () => {
    expect(
      resolveSegmentToggleTarget({
        hoveredSegment: null,
        activeTake: take,
        playheadTimeSec: 4.0,
      }),
    ).toEqual({ takeId: 'take-1', segmentId: 's2' });

    expect(
      resolveSegmentToggleTarget({
        hoveredSegment: null,
        activeTake: take,
        playheadTimeSec: 10.0,
      }),
    ).toEqual({ takeId: 'take-1', segmentId: 's2' });
  });

  it('returns null when there is no hovered segment and no active take', () => {
    expect(
      resolveSegmentToggleTarget({
        hoveredSegment: null,
        activeTake: null,
        playheadTimeSec: 1.0,
      }),
    ).toBeNull();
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
