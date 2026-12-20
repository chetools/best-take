import { describe, expect, it } from 'vitest';
import {
  buildMasterTimeline,
  buildSegmentsFromMarkers,
  checkStreamCompatibility,
  computeKeptIntervals,
  DEFAULT_SETTINGS,
  formatTimecode,
  masterTimeToTakeTime,
  normalizeMarkers,
  parseObsTimestamp,
  sortTakes,
  takeTimeToMasterTime,
} from './timeline';
import { Marker, StreamInfo, Take } from '../types/project';

function makeTake(overrides: Partial<Take> = {}): Take {
  const defaultStream: StreamInfo = {
    videoCodec: 'avc',
    videoCodecString: 'avc1.640028',
    width: 1920,
    height: 1080,
    fps: 30,
    rotation: 0,
    descriptionHex: '01640028ffe1000467640028',
    audioCodec: 'aac',
    sampleRate: 48000,
    channels: 2,
    audioTracks: [
      { trackIndex: 0, id: 1, codec: 'aac', sampleRate: 48000, channels: 2, language: null, name: 'Track 1' },
    ],
  };

  return {
    id: overrides.id ?? 'take-1',
    file: new File(['demo'], overrides.filename ?? '2026-12-04 10-00-05.mp4', { type: 'video/mp4' }),
    filename: overrides.filename ?? '2026-12-04 10-00-05.mp4',
    fileSize: 1024,
    container: 'mp4',
    duration: 20,
    obsTimestamp: parseObsTimestamp(overrides.filename ?? '2026-12-04 10-00-05.mp4'),
    lastModified: 1000,
    streamInfo: defaultStream,
    selectedAudioTrackIndex: 0,
    markers: [],
    segments: [],
    waveformPeaks: new Float32Array(0),
    scanStatus: 'ready',
    scanProgress: 1,
    ...overrides,
  };
}

describe('parseObsTimestamp & sortTakes', () => {
  it('parses standard OBS filename timestamps accurately', () => {
    const a = parseObsTimestamp('2026-12-04 10-00-05.mp4');
    const b = parseObsTimestamp('2026-12-04_10-05-05.mkv');
    const c = parseObsTimestamp('demo-take.mp4');
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    expect(b! - a!).toBe(5 * 60 * 1000);
    expect(c).toBeNull();
  });

  it('sorts takes by OBS timestamp, file modified time, or manual order', () => {
    const tLate = makeTake({ id: 'late', filename: '2026-12-04 10-10-00.mp4', lastModified: 100 });
    const tEarly = makeTake({ id: 'early', filename: '2026-12-04 10-00-00.mp4', lastModified: 500 });

    expect(sortTakes([tLate, tEarly], 'obs_filename').map((t) => t.id)).toEqual(['early', 'late']);
    expect(sortTakes([tLate, tEarly], 'file_modified').map((t) => t.id)).toEqual(['late', 'early']);
    expect(sortTakes([tLate, tEarly], 'manual').map((t) => t.id)).toEqual(['late', 'early']);
  });
});

describe('normalizeMarkers & buildSegmentsFromMarkers', () => {
  it('sorts and deduplicates nearby markers', () => {
    const markers: Marker[] = [
      { id: 'm2', time: 5.01, source: 'manual' },
      { id: 'm1', time: 5.0, source: 'manual' },
      { id: 'edge', time: 0.0, source: 'manual' },
    ];
    const norm = normalizeMarkers(markers, 10);
    expect(norm).toHaveLength(2);
    expect(norm[0].time).toBe(0.02);
    expect(norm[1].time).toBe(5.0);
  });

  it('converts legacy auto markers to manual on load', () => {
    const legacy = [
      { id: 'a1', time: 3, source: 'auto' },
    ] as unknown as Marker[];
    const norm = normalizeMarkers(legacy, 10);
    expect(norm).toEqual([{ id: 'a1', time: 3, source: 'manual' }]);
  });

  it('manual markers split segments neutrally and exclude nothing', () => {
    const seg0 = buildSegmentsFromMarkers(12, []);
    expect(seg0).toHaveLength(1);
    expect(seg0[0].excluded).toBe(false);

    const segs = buildSegmentsFromMarkers(12, [
      { id: 'm1', time: 2, source: 'manual' },
      { id: 'm2', time: 6, source: 'manual' },
    ]);
    expect(segs.map((s) => [s.start, s.end, s.excluded, s.role])).toEqual([
      [0, 2, false, 'middle'],
      [2, 6, false, 'middle'],
      [6, 12, false, 'middle'],
    ]);
  });

  it('preserves user overrides across a rebuild', () => {
    const markers: Marker[] = [
      { id: 'm1', time: 2, source: 'manual' },
      { id: 'm2', time: 5, source: 'manual' },
      { id: 'm3', time: 8, source: 'manual' },
    ];
    const prev = buildSegmentsFromMarkers(12, markers);
    prev[1] = { ...prev[1], excluded: true, userOverride: true };
    const rebuilt = buildSegmentsFromMarkers(12, markers, prev, true);
    expect(rebuilt[1].excluded).toBe(true);
    expect(rebuilt[1].userOverride).toBe(true);
    expect(rebuilt.map((s) => s.excluded)).toEqual([false, true, false, false]);
  });
});

describe('computeKeptIntervals', () => {
  it('keeps every non-excluded segment with no padding shaved anywhere', () => {
    const markers: Marker[] = [
      { id: 'm1', time: 2, source: 'manual' },
      { id: 'm2', time: 6, source: 'manual' },
      { id: 'm3', time: 10, source: 'manual' },
    ];
    const segments = buildSegmentsFromMarkers(12, markers);
    const take = makeTake({ duration: 12, markers, segments });
    const intervals = computeKeptIntervals(take, DEFAULT_SETTINGS);
    // Adjacent kept segments merge back across the manual splits.
    expect(intervals.map((i) => [i.start, i.end])).toEqual([[0, 12]]);
  });

  it('omits only the segments the user excluded', () => {
    const markers: Marker[] = [
      { id: 'm1', time: 2, source: 'manual' },
      { id: 'm2', time: 6, source: 'manual' },
    ];
    const segments = buildSegmentsFromMarkers(12, markers).map((s, i) =>
      i === 1 ? { ...s, excluded: true, userOverride: true } : s,
    );
    const take = makeTake({ duration: 12, markers, segments });
    const intervals = computeKeptIntervals(take, DEFAULT_SETTINGS);
    expect(intervals.map((i) => [i.start, i.end])).toEqual([
      [0, 2],
      [6, 12],
    ]);
  });
});

describe('buildMasterTimeline & bidirectional coordinate mapping', () => {
  it('maps between master timeline and source take coordinates in trimmed preview mode', () => {
    const markers1: Marker[] = [
      { id: 'a', time: 2, source: 'manual' },
      { id: 'b', time: 8, source: 'manual' },
    ];
    const segments1 = buildSegmentsFromMarkers(10, markers1).map((s, i) =>
      i === 1 ? s : { ...s, excluded: true, userOverride: true },
    );
    const t1 = makeTake({ id: 't1', duration: 10, markers: markers1, segments: segments1 });
    const markers2: Marker[] = [
      { id: 'c', time: 1, source: 'manual' },
      { id: 'd', time: 5, source: 'manual' },
    ];
    const segments2 = buildSegmentsFromMarkers(6, markers2).map((s, i) =>
      i === 1 ? s : { ...s, excluded: true, userOverride: true },
    );
    const t2 = makeTake({ id: 't2', duration: 6, markers: markers2, segments: segments2 });

    // t1 kept: [2, 8] (len 6); t2 kept: [1, 5] (len 4)
    const tl = buildMasterTimeline([t1, t2], true, DEFAULT_SETTINGS);
    expect(tl.rawDuration).toBe(16);
    expect(tl.keptDuration).toBeCloseTo(10.0, 3);
    expect(tl.totalDuration).toBeCloseTo(10.0, 3);

    const mapped1 = masterTimeToTakeTime(tl, 2.0);
    expect(mapped1?.takeId).toBe('t1');
    expect(mapped1?.sourceTime).toBeCloseTo(4.0, 3);

    const mapped2 = masterTimeToTakeTime(tl, 7.0);
    expect(mapped2?.takeId).toBe('t2');
    expect(mapped2?.sourceTime).toBeCloseTo(2.0, 3);

    const rev2 = takeTimeToMasterTime(tl, 't2', 2.0);
    expect(rev2).toBeCloseTo(7.0, 3);
  });

  it('formats timecodes cleanly with and without hours', () => {
    expect(formatTimecode(12.345)).toBe('0:12.34');
    expect(formatTimecode(3661.5, false)).toBe('1:01:01');
    expect(formatTimecode(3662.0, false)).toBe('1:01:02');
  });
});

describe('checkStreamCompatibility', () => {
  it('marks identical OBS AVC takes as smartCutCompatible and flags codec/resolution mismatches', () => {
    const t1 = makeTake({ id: 't1', filename: 'take1.mp4' });
    const t2 = makeTake({ id: 't2', filename: 'take2.mp4' });
    const ok = checkStreamCompatibility([t1, t2]);
    expect(ok.smartCutCompatible).toBe(true);
    expect(ok.requiresInBandParamSets).toBe(true);
    expect(ok.mismatchedTakeIds).toEqual([]);

    const bad = makeTake({
      id: 'bad',
      filename: 'take3.mkv',
      streamInfo: {
        ...t1.streamInfo,
        width: 1280,
        height: 720,
        fps: 60,
      },
    });
    const report = checkStreamCompatibility([t1, bad]);
    expect(report.smartCutCompatible).toBe(false);
    expect(report.mismatchedTakeIds).toContain('bad');
    expect(report.reasons.length).toBeGreaterThanOrEqual(2);

    const slide = makeTake({
      id: 'slide-1',
      filename: 'slide.png',
      kind: 'image',
      duration: 5,
      streamInfo: { ...t1.streamInfo, videoCodec: '', width: 0, height: 0 },
    });
    expect(checkStreamCompatibility([t1, slide]).smartCutCompatible).toBe(true);
    expect(checkStreamCompatibility([slide]).smartCutCompatible).toBe(true);
  });
});
