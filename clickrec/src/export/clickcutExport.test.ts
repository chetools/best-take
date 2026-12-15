import { describe, expect, it } from 'vitest';
import {
  buildClickCutProjectJson,
  buildClickCutSegments,
  formatClickCutFilename,
} from './clickcutExport';
import type {
  ClickCutSerializedSession,
  ContinuousMarker,
} from '../types/clickrec';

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
        {
          id: 'm1',
          timeSec: 3.25,
          source: 'auto',
          crestFactor: 12.4,
          peak: 0.45,
        },
        {
          id: 'm2',
          timeSec: 25.5,
          source: 'manual',
        },
      ],
      hpfCutoffHz: 5500,
      sensitivity: 0.65,
    });
    const after = Date.now();

    const parsed = parseClickCutProjectJson(JSON.stringify(session));

    expect(parsed.version).toBe(1);
    expect(parsed.savedAt).toBeGreaterThanOrEqual(before);
    expect(parsed.savedAt).toBeLessThanOrEqual(after);
    expect(parsed.sortMode).toBe('obs_filename');
    expect(parsed.trimApplied).toBe(false);
    expect(parsed.settings).toEqual({
      segmentRule: 'alternating',
      paddingMode: 'symmetric-all',
      globalClickPaddingSec: 0.25,
      preClickPaddingSec: 0.25,
      postClickPaddingSec: 0.25,
      defaultHpfCutoffHz: 5500,
      defaultAudioTrackIndex: 0,
    });

    expect(parsed.takes).toHaveLength(1);
    const take = parsed.takes[0];
    expect(Object.keys(take).sort()).toEqual([
      'clickPaddingSec',
      'fileSize',
      'filename',
      'hpfCutoffHz',
      'markers',
      'segments',
      'selectedAudioTrackIndex',
      'sensitivity',
    ]);
    expect(take.filename).toBe('session-001.mp4');
    expect(take.fileSize).toBe(12_345_678);
    expect(take.selectedAudioTrackIndex).toBe(0);
    expect(take.sensitivity).toBe(0.65);
    expect(take.hpfCutoffHz).toBe(5500);
    expect(take.clickPaddingSec).toBe(0.25);

    // Verify optional fields preserved when finite and omitted when absent
    expect(take.markers[0]).toEqual({
      id: 'm1',
      time: 3.25,
      source: 'auto',
      crestFactor: 12.4,
      peak: 0.45,
    });
    expect(take.markers[1]).toEqual({
      id: 'm2',
      time: 25.5,
      source: 'manual',
    });
    expect('crestFactor' in take.markers[1]).toBe(false);
    expect('peak' in take.markers[1]).toBe(false);
    for (const seg of take.segments) {
      expect('userOverride' in seg).toBe(false);
    }
  });

  describe('alternating segment rule parity with clickcut/src/core/timeline.ts', () => {
    it('builds 1 kept middle segment when there are 0 markers', () => {
      const session = buildClickCutProjectJson({
        filename: 'take.mp4',
        fileSize: 1000,
        durationSec: 12,
        markers: [],
        hpfCutoffHz: 5000,
        sensitivity: 0.55,
      });

      expect(session.takes[0].segments).toEqual([
        {
          id: 'seg-0-0-12000',
          start: 0,
          end: 12,
          role: 'middle',
          excluded: false,
        },
      ]);
    });

    it('builds 2 segments (bookend-start excluded + middle kept) for 1 marker', () => {
      const session = buildClickCutProjectJson({
        filename: 'take.mp4',
        fileSize: 1000,
        durationSec: 12,
        markers: [{ id: 'm1', timeSec: 2, source: 'auto' }],
        hpfCutoffHz: 5000,
        sensitivity: 0.55,
      });

      expect(session.takes[0].segments).toEqual([
        {
          id: 'seg-0-0-2000',
          start: 0,
          end: 2,
          role: 'bookend-start',
          excluded: true,
        },
        {
          id: 'seg-1-2000-12000',
          start: 2,
          end: 12,
          role: 'middle',
          excluded: false,
        },
      ]);
    });

    it('builds exact alternating segments for 2, 3, 4, and 5 markers', () => {
      const cases: Array<{
        times: number[];
        expectedRoles: Array<'bookend-start' | 'middle' | 'bookend-end'>;
        expectedExcluded: boolean[];
        expectedIds: string[];
      }> = [
        {
          times: [2, 8],
          expectedRoles: ['bookend-start', 'middle', 'bookend-end'],
          expectedExcluded: [true, false, true],
          expectedIds: ['seg-0-0-2000', 'seg-1-2000-8000', 'seg-2-8000-20000'],
        },
        {
          times: [2, 5, 8],
          expectedRoles: ['bookend-start', 'middle', 'middle', 'bookend-end'],
          expectedExcluded: [true, false, true, true],
          expectedIds: [
            'seg-0-0-2000',
            'seg-1-2000-5000',
            'seg-2-5000-8000',
            'seg-3-8000-20000',
          ],
        },
        {
          times: [2, 5, 8, 14],
          expectedRoles: [
            'bookend-start',
            'middle',
            'middle',
            'middle',
            'bookend-end',
          ],
          expectedExcluded: [true, false, true, false, true],
          expectedIds: [
            'seg-0-0-2000',
            'seg-1-2000-5000',
            'seg-2-5000-8000',
            'seg-3-8000-14000',
            'seg-4-14000-20000',
          ],
        },
        {
          times: [1.5, 4.25, 7.5, 11.75, 16],
          expectedRoles: [
            'bookend-start',
            'middle',
            'middle',
            'middle',
            'middle',
            'bookend-end',
          ],
          expectedExcluded: [true, false, true, false, true, true],
          expectedIds: [
            'seg-0-0-1500',
            'seg-1-1500-4250',
            'seg-2-4250-7500',
            'seg-3-7500-11750',
            'seg-4-11750-16000',
            'seg-5-16000-20000',
          ],
        },
      ];

      for (const tc of cases) {
        const markers: ContinuousMarker[] = tc.times.map((t, idx) => ({
          id: `m-${idx}`,
          timeSec: t,
          source: 'auto',
        }));

        const session = buildClickCutProjectJson({
          filename: 'lecture.mp4',
          fileSize: 5_000_000,
          durationSec: 20,
          markers,
          hpfCutoffHz: 5000,
          sensitivity: 0.55,
        });

        const segs = session.takes[0].segments;
        expect(segs).toHaveLength(tc.times.length + 1);
        expect(segs.map((s) => s.role)).toEqual(tc.expectedRoles);
        expect(segs.map((s) => s.excluded)).toEqual(tc.expectedExcluded);
        expect(segs.map((s) => s.id)).toEqual(tc.expectedIds);

        // Verify contiguous coverage from 0 to durationSec
        expect(segs[0].start).toBe(0);
        expect(segs[segs.length - 1].end).toBe(20);
        for (let i = 1; i < segs.length; i++) {
          expect(segs[i].start).toBe(segs[i - 1].end);
        }
      }
    });
  });

  describe('marker normalization and deduplication', () => {
    it('sorts ascending, clamps to [0.02, duration - 0.02], rounds to 4 decimals, and deduplicates within 15 ms preferring manual', () => {
      const session = buildClickCutProjectJson({
        filename: 'unsorted.mp4',
        fileSize: 2048,
        durationSec: 10,
        markers: [
          { id: 'late', timeSec: 12.5, source: 'auto' }, // clamps to 9.98
          { id: 'auto-near', timeSec: 5.0, source: 'auto', crestFactor: 9.1 },
          { id: 'manual-near', timeSec: 5.01, source: 'manual' }, // < 0.015 -> replaces auto-near
          { id: 'manual-first', timeSec: 7.123456, source: 'manual' }, // rounds to 7.1235
          { id: 'auto-second', timeSec: 7.133, source: 'auto' }, // < 0.015 after manual -> dropped
          { id: 'distinct', timeSec: 7.15, source: 'auto' }, // >= 0.015 after 7.1235 -> kept
          { id: 'early', timeSec: -2.0, source: 'auto' }, // clamps to 0.02
          { id: 'nan-time', timeSec: Number.NaN, source: 'auto' }, // dropped
          {
            id: '   ',
            timeSec: 3.0,
            source: 'auto',
            crestFactor: Number.POSITIVE_INFINITY,
            peak: Number.NaN,
          },
        ],
        hpfCutoffHz: 5000,
        sensitivity: 0.55,
      });

      const markers = session.takes[0].markers;
      expect(markers).toEqual([
        { id: 'early', time: 0.02, source: 'auto' },
        { id: 'rec-8', time: 3, source: 'auto' },
        { id: 'manual-near', time: 5.01, source: 'manual' },
        { id: 'manual-first', time: 7.1235, source: 'manual' },
        { id: 'distinct', time: 7.15, source: 'auto' },
        { id: 'late', time: 9.98, source: 'auto' },
      ]);
      expect('crestFactor' in markers[1]).toBe(false);
      expect('peak' in markers[1]).toBe(false);
    });
  });

  describe('duration and parameter edge cases', () => {
    it('handles durationSec === 0, negative, and NaN without NaN or negative bounds', () => {
      for (const badDuration of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
        const session = buildClickCutProjectJson({
          filename: 'empty.webm',
          fileSize: -100,
          durationSec: badDuration,
          markers: [{ id: 'm1', timeSec: 1, source: 'auto' }],
          hpfCutoffHz: -50,
          sensitivity: Number.NaN,
        });

        expect(session.takes[0].markers).toEqual([]);
        expect(session.takes[0].segments).toEqual([]);
        expect(session.takes[0].fileSize).toBe(0);
        expect(session.takes[0].hpfCutoffHz).toBe(5000);
        expect(session.settings.defaultHpfCutoffHz).toBe(5000);
        expect(session.takes[0].sensitivity).toBe(0.55);
      }

      expect(buildClickCutSegments(0, [])).toEqual([]);
      expect(buildClickCutSegments(-1, [])).toEqual([]);
    });

    it('handles tiny positive durations (<= 0.04 s) cleanly without inverted segment bounds', () => {
      const session = buildClickCutProjectJson({
        filename: 'tiny.mp4',
        fileSize: 512,
        durationSec: 0.03,
        markers: [{ id: 'm1', timeSec: 0.015, source: 'auto' }],
        hpfCutoffHz: 4000,
        sensitivity: 1.5,
      });

      expect(session.takes[0].sensitivity).toBe(1);
      expect(session.takes[0].markers).toEqual([
        { id: 'm1', time: 0.015, source: 'auto' },
      ]);
      expect(session.takes[0].segments).toEqual([
        {
          id: 'seg-0-0-15',
          start: 0,
          end: 0.015,
          role: 'bookend-start',
          excluded: true,
        },
        {
          id: 'seg-1-15-30',
          start: 0.015,
          end: 0.03,
          role: 'middle',
          excluded: false,
        },
      ]);

      // Ultra-tiny positive duration still produces a non-empty segment
      const ultraTiny = buildClickCutProjectJson({
        filename: 'micro.mp4',
        fileSize: 64,
        durationSec: 0.00001,
        markers: [],
        hpfCutoffHz: 5000,
        sensitivity: -0.5,
      });
      expect(ultraTiny.takes[0].sensitivity).toBe(0);
      expect(ultraTiny.takes[0].segments).toHaveLength(1);
      expect(ultraTiny.takes[0].segments[0].end).toBeGreaterThan(0);
    });
  });

  describe('formatClickCutFilename', () => {
    it('replaces video extensions and handles dotted, extensionless, nested, and already-formatted names', () => {
      expect(formatClickCutFilename('clip-001.mp4')).toBe(
        'clip-001.clickcut.json',
      );
      expect(formatClickCutFilename('clip-001.webm')).toBe(
        'clip-001.clickcut.json',
      );
      expect(formatClickCutFilename('2026-12-04 10.00.05.mp4')).toBe(
        '2026-12-04 10.00.05.clickcut.json',
      );
      expect(formatClickCutFilename('lecture')).toBe('lecture.clickcut.json');
      expect(formatClickCutFilename('session.clickcut.json')).toBe(
        'session.clickcut.json',
      );
      expect(formatClickCutFilename('SESSION.CLICKCUT.JSON')).toBe(
        'SESSION.CLICKCUT.JSON',
      );
      expect(formatClickCutFilename('.hidden')).toBe('.hidden.clickcut.json');
      expect(formatClickCutFilename('dir.v1/clip')).toBe(
        'dir.v1/clip.clickcut.json',
      );
      expect(formatClickCutFilename('dir.v1/clip.mp4')).toBe(
        'dir.v1/clip.clickcut.json',
      );
      expect(formatClickCutFilename('   ')).toBe('recording.clickcut.json');
    });
  });
});
