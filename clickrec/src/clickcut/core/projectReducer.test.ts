import { describe, expect, it } from 'vitest';
import {
  createInitialStoreState,
  createPendingTake,
  projectStoreReducer,
} from './projectReducer';
import { ClickerEnvelope, SerializedProjectSession, StreamInfo } from '../types/project';
import { computeKeptIntervals } from './timeline';

function mockStream(): StreamInfo {
  return {
    videoCodec: 'avc',
    videoCodecString: 'avc1.640028',
    width: 1280,
    height: 720,
    fps: 30,
    rotation: 0,
    descriptionHex: '',
    audioCodec: 'aac',
    sampleRate: 48000,
    channels: 2,
    audioTracks: [
      { trackIndex: 0, id: 1, codec: 'aac', sampleRate: 48000, channels: 2, language: null, name: 'Track 1' },
    ],
  };
}

function mockEnvelope(durationSec = 10, clickTimes: number[] = [2, 8]): ClickerEnvelope {
  const binDurationSec = 0.005;
  const count = Math.round(durationSec / binDurationSec);
  const hpPeak = new Float32Array(count).fill(0.005);
  const hpEnergy = new Float32Array(count).fill(0.00001);
  for (const t of clickTimes) {
    const idx = Math.round(t / binDurationSec);
    if (idx >= 0 && idx < count) {
      hpPeak[idx] = 0.9;
      hpEnergy[idx] = 0.35;
    }
  }
  return {
    binDurationSec,
    hpPeak,
    hpEnergy,
    sampleRate: 48000,
    hpfCutoffHz: 5000,
  };
}

describe('projectStoreReducer', () => {
  it('ingests, scans, edits markers, toggles segments, and supports 60-step undo/redo', () => {
    let store = createInitialStoreState();
    const file1 = new File(['a'], '2026-12-04 10-00-02.mp4', { type: 'video/mp4' });
    const file2 = new File(['b'], '2026-12-04 10-00-01.mp4', { type: 'video/mp4' });
    const take1 = createPendingTake(file1, store.present.settings, 'take-1');
    const take2 = createPendingTake(file2, store.present.settings, 'take-2');

    store = projectStoreReducer(store, { type: 'ADD_TAKES', takes: [take1, take2] });
    // Sorted chronologically by OBS timestamp: take-2 before take-1
    expect(store.present.takes.map((t) => t.id)).toEqual(['take-2', 'take-1']);
    expect(store.present.activeTakeId).toBe('take-2');

    store = projectStoreReducer(store, {
      type: 'COMPLETE_TAKE_SCAN',
      takeId: 'take-2',
      duration: 10,
      streamInfo: mockStream(),
      waveformPeaks: new Float32Array(800),
      envelope: mockEnvelope(10, [2, 8]),
    });

    const readyTake = store.present.takes[0];
    expect(readyTake.scanStatus).toBe('ready');
    expect(readyTake.markers).toHaveLength(2);
    expect(readyTake.segments.map((s) => s.excluded)).toEqual([true, false, true]);

    // Non-undoable action does not pollute history stack
    const pastLenBefore = store.past.length;
    store = projectStoreReducer(store, { type: 'TOGGLE_TRIM_APPLIED', value: true });
    expect(store.present.trimApplied).toBe(true);
    expect(store.past.length).toBe(pastLenBefore);

    // Undoable marker addition + segment toggle. PANEL DEVIATION
    // from the standalone (whose manual markers are neutral and
    // never touch segments): in this port a manual marker splits
    // the segment it falls in, NLE-style — the kept middle segment
    // [2, 8] becomes [2, 5] + [5, 8], both halves inheriting its
    // kept state, and the kept intervals are unchanged because a
    // manual split shaves nothing at the split point.
    const segmentsBeforeAdd = store.present.takes[0].segments;
    const keptBeforeAdd = computeKeptIntervals(
      store.present.takes[0],
      store.present.settings,
    );
    store = projectStoreReducer(store, { type: 'ADD_MARKER', takeId: 'take-2', time: 5.0 });
    expect(store.present.takes[0].markers).toHaveLength(3);
    expect(store.present.takes[0].segments).toHaveLength(segmentsBeforeAdd.length + 1);
    expect(
      store.present.takes[0].segments.map((s) => [s.start, s.end, s.excluded]),
    ).toEqual([
      [0, 2.0025, true],
      [2.0025, 5, false],
      [5, 8.0025, false],
      [8.0025, 10, true],
    ]);
    // The kept media is unchanged by the split (the merged interval
    // spans both halves; its segmentId is the first half's, so
    // compare the kept spans, not the ids).
    expect(
      computeKeptIntervals(store.present.takes[0], store.present.settings).map(
        (k) => [k.takeId, k.start, k.end],
      ),
    ).toEqual(keptBeforeAdd.map((k) => [k.takeId, k.start, k.end]));
    expect(store.past.length).toBe(pastLenBefore + 1);

    const middleSegId = store.present.takes[0].segments[1].id;
    store = projectStoreReducer(store, {
      type: 'TOGGLE_SEGMENT',
      takeId: 'take-2',
      segmentId: middleSegId,
    });
    expect(store.present.takes[0].segments[1].excluded).toBe(true);

    // Undo segment toggle + undo add marker
    store = projectStoreReducer(store, { type: 'UNDO' });
    expect(store.present.takes[0].segments[1].excluded).toBe(false);
    store = projectStoreReducer(store, { type: 'UNDO' });
    expect(store.present.takes[0].markers).toHaveLength(2);

    // Redo back
    store = projectStoreReducer(store, { type: 'REDO' });
    expect(store.present.takes[0].markers).toHaveLength(3);
  });

  it('caps undo stack at 60 entries and restores session metadata', () => {
    let store = createInitialStoreState();
    const f = new File(['a'], '2026-12-04 10-00-01.mp4', { type: 'video/mp4' });
    const t = createPendingTake(f, store.present.settings, 'take-a');
    store = projectStoreReducer(store, { type: 'ADD_TAKES', takes: [t] });
    store = projectStoreReducer(store, {
      type: 'COMPLETE_TAKE_SCAN',
      takeId: 'take-a',
      duration: 10,
      streamInfo: mockStream(),
      waveformPeaks: new Float32Array(800),
      envelope: mockEnvelope(10, [2, 8]),
    });

    for (let i = 0; i < 75; i++) {
      store = projectStoreReducer(store, {
        type: 'SET_TAKE_PADDING',
        takeId: 'take-a',
        clickPaddingSec: 0.1 + i * 0.01,
      });
    }
    expect(store.past.length).toBe(60);

    const session: SerializedProjectSession = {
      version: 1,
      savedAt: Date.now(),
      sortMode: 'obs_filename',
      trimApplied: true,
      settings: { ...store.present.settings, segmentRule: 'manual_only' },
      takes: [
        {
          filename: '2026-12-04 10-00-01.mp4',
          fileSize: f.size,
          selectedAudioTrackIndex: 0,
          sensitivity: 0.7,
          hpfCutoffHz: 6000,
          clickPaddingSec: 0.4,
          markers: [{ id: 'm-saved', time: 4.5, source: 'manual' }],
          segments: [],
        },
      ],
    };

    store = projectStoreReducer(store, { type: 'RESTORE_SESSION_METADATA', session });
    expect(store.present.trimApplied).toBe(true);
    expect(store.present.settings.segmentRule).toBe('manual_only');
    expect(store.present.takes[0].sensitivity).toBe(0.7);
    expect(store.present.takes[0].markers).toEqual([{ id: 'm-saved', time: 4.5, source: 'manual' }]);
    // The saved session's only marker is manual. PANEL DEVIATION
    // (see above): with no saved segments to restore, the rebuilt
    // segments are the whole take split at the manual pin — two
    // kept segments, [0, 4.5] and [4.5, 10].
    expect(store.present.takes[0].segments).toHaveLength(2);
    expect(store.present.takes[0].segments.map((s) => s.excluded)).toEqual([false, false]);
  });
});
