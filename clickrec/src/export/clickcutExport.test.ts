import { describe, expect, it } from 'vitest';
import {
  buildClickCutProjectJson,
  buildClickCutSegments,
  formatClickCutFilename,
} from './clickcutExport';
import type { ClickCutSerializedSession } from '../types/clickrec';

/**
 * Mirrors `clickcut/src/storage/sessionStore.ts` `parseProjectJson()` to
 * verify round-trip JSON compatibility directly.
 */
function parseClickCutProjectJson(raw: string): ClickCutSerializedSession {
  const parsed = JSON.parse(raw) as Partial<ClickCutSerializedSession>;
  if (
    !parsed ||
    parsed.version !== 1 ||
    !Array.isArray(parsed.takes) ||
    !parsed.settings
  ) {
    throw new Error('Invalid .clickcut.json project file format.');
  }
  return parsed as ClickCutSerializedSession;
}

describe('clickcutExport', () => {
  it('round-trips through JSON serialization and satisfies ClickCut parseProjectJson v1 schema', () => {
    const before = Date.now();
    const session = buildClickCutProjectJson({
      filename: 'session-001.mp4',
      fileSize: 12_345_678,
      durationSec: 30,
      markers: [
        { id: 'm1', timeSec: 3.25, source: 'manual' },
        { id: 'm2', timeSec: 25.5, source: 'manual' },
      ],
    });
    const after = Date.now();

    const parsed = parseClickCutProjectJson(JSON.stringify(session));

    expect(parsed.version).toBe(1);
    expect(parsed.savedAt).toBeGreaterThanOrEqual(before);
    expect(parsed.savedAt).toBeLessThanOrEqual(after);
    expect(parsed.sortMode).toBe('obs_filename');
    expect(parsed.trimApplied).toBe(false);
    expect(parsed.settings).toEqual({ defaultAudioTrackIndex: 0 });

    expect(parsed.takes).toHaveLength(1);
    const take = parsed.takes[0];
    expect(Object.keys(take).sort()).toEqual([
      'fileSize',
      'filename',
      'markers',
      'segments',
      'selectedAudioTrackIndex',
    ]);
    expect(take.filename).toBe('session-001.mp4');
    expect(take.fileSize).toBe(12_345_678);
    expect(take.selectedAudioTrackIndex).toBe(0);
    expect(take.markers).toEqual([
      { id: 'm1', time: 3.25, source: 'manual' },
      { id: 'm2', time: 25.5, source: 'manual' },
    ]);
    for (const seg of take.segments) {
      expect('userOverride' in seg).toBe(false);
    }
  });

  describe('manual marker segments', () => {
    it('builds 1 kept segment when there are 0 markers', () => {
      const session = buildClickCutProjectJson({
        filename: 'take.mp4',
        fileSize: 1000,
        durationSec: 12,
        markers: [],
      });
      expect(session.takes[0].segments).toEqual([
        { id: 'seg-0-0-12000', start: 0, end: 12, role: 'middle', excluded: false },
      ]);
    });

    it('splits at each manual marker and keeps every segment', () => {
      const session = buildClickCutProjectJson({
        filename: 'take.mp4',
        fileSize: 1000,
        durationSec: 12,
        markers: [
          { id: 'm1', timeSec: 2, source: 'manual' },
          { id: 'm2', timeSec: 8, source: 'manual' },
        ],
      });
      expect(session.takes[0].segments).toEqual([
        { id: 'seg-0-0-2000', start: 0, end: 2, role: 'middle', excluded: false },
        { id: 'seg-1-2000-8000', start: 2, end: 8, role: 'middle', excluded: false },
        { id: 'seg-2-8000-12000', start: 8, end: 12, role: 'middle', excluded: false },
      ]);
    });
  });

  describe('marker normalization and deduplication', () => {
    it('sorts ascending, clamps to [0.02, duration - 0.02], rounds to 4 decimals, and deduplicates within 15 ms', () => {
      const session = buildClickCutProjectJson({
        filename: 'unsorted.mp4',
        fileSize: 2048,
        durationSec: 10,
        markers: [
          { id: 'late', timeSec: 12.5, source: 'manual' },
          { id: 'near-1', timeSec: 5.0, source: 'manual' },
          { id: 'near-2', timeSec: 5.01, source: 'manual' },
          { id: 'rounded', timeSec: 7.123456, source: 'manual' },
          { id: 'distinct', timeSec: 7.15, source: 'manual' },
          { id: 'early', timeSec: -2.0, source: 'manual' },
          { id: 'nan-time', timeSec: Number.NaN, source: 'manual' },
          { id: '   ', timeSec: 3.0, source: 'manual' },
        ],
      });

      expect(session.takes[0].markers).toEqual([
        { id: 'early', time: 0.02, source: 'manual' },
        { id: 'rec-7', time: 3, source: 'manual' },
        { id: 'near-1', time: 5, source: 'manual' },
        { id: 'rounded', time: 7.1235, source: 'manual' },
        { id: 'distinct', time: 7.15, source: 'manual' },
        { id: 'late', time: 9.98, source: 'manual' },
      ]);
    });
  });

  describe('duration edge cases', () => {
    it('handles durationSec === 0, negative, and NaN without NaN or negative bounds', () => {
      for (const badDuration of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
        const session = buildClickCutProjectJson({
          filename: 'empty.webm',
          fileSize: -100,
          durationSec: badDuration,
          markers: [{ id: 'm1', timeSec: 1, source: 'manual' }],
        });
        expect(session.takes[0].markers).toEqual([]);
        expect(session.takes[0].segments).toEqual([]);
        expect(session.takes[0].fileSize).toBe(0);
      }
      expect(buildClickCutSegments(0, [])).toEqual([]);
      expect(buildClickCutSegments(-1, [])).toEqual([]);
    });

    it('handles tiny positive durations cleanly without inverted segment bounds', () => {
      const session = buildClickCutProjectJson({
        filename: 'tiny.mp4',
        fileSize: 512,
        durationSec: 0.03,
        markers: [{ id: 'm1', timeSec: 0.015, source: 'manual' }],
      });
      expect(session.takes[0].markers).toEqual([
        { id: 'm1', time: 0.015, source: 'manual' },
      ]);
      expect(session.takes[0].segments).toEqual([
        { id: 'seg-0-0-15', start: 0, end: 0.015, role: 'middle', excluded: false },
        { id: 'seg-1-15-30', start: 0.015, end: 0.03, role: 'middle', excluded: false },
      ]);
    });
  });

  describe('formatClickCutFilename', () => {
    it('replaces video extensions and handles dotted, extensionless, nested, and already-formatted names', () => {
      expect(formatClickCutFilename('clip-001.mp4')).toBe('clip-001.clickcut.json');
      expect(formatClickCutFilename('clip-001.webm')).toBe('clip-001.clickcut.json');
      expect(formatClickCutFilename('2026-12-04 10.00.05.mp4')).toBe(
        '2026-12-04 10.00.05.clickcut.json',
      );
      expect(formatClickCutFilename('lecture')).toBe('lecture.clickcut.json');
      expect(formatClickCutFilename('session.clickcut.json')).toBe('session.clickcut.json');
      expect(formatClickCutFilename('SESSION.CLICKCUT.JSON')).toBe('SESSION.CLICKCUT.JSON');
      expect(formatClickCutFilename('.hidden')).toBe('.hidden.clickcut.json');
      expect(formatClickCutFilename('dir.v1/clip')).toBe('dir.v1/clip.clickcut.json');
      expect(formatClickCutFilename('dir.v1/clip.mp4')).toBe('dir.v1/clip.clickcut.json');
      expect(formatClickCutFilename('   ')).toBe('recording.clickcut.json');
    });
  });
});
