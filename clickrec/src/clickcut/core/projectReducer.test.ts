import { describe, expect, it } from 'vitest';
import {
  createImageSlideTake,
  createInitialStoreState,
  createPendingTake,
  projectStoreReducer,
} from './projectReducer';
import { DEFAULT_IMAGE_TRANSFORM } from '../types/images';
import { SerializedProjectSession, StreamInfo } from '../types/project';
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

describe('projectStoreReducer', () => {
  it('ingests, scans, edits markers, toggles segments, and supports undo/redo', () => {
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
    });

    const readyTake = store.present.takes[0];
    expect(readyTake.scanStatus).toBe('ready');
    // A scan only extracts waveform peaks for display: it creates no
    // markers and excludes nothing.
    expect(readyTake.markers).toHaveLength(0);
    expect(readyTake.segments.map((s) => [s.start, s.end, s.excluded])).toEqual([
      [0, 10, false],
    ]);

    // Non-undoable action does not pollute history stack
    const pastLenBefore = store.past.length;
    store = projectStoreReducer(store, { type: 'TOGGLE_TRIM_APPLIED', value: true });
    expect(store.present.trimApplied).toBe(true);
    expect(store.past.length).toBe(pastLenBefore);

    // Manual markers split the segment they fall in, NLE-style, and
    // exclude nothing: the kept intervals are unchanged because a
    // manual split removes nothing at the split point.
    const keptBeforeAdd = computeKeptIntervals(
      store.present.takes[0],
      store.present.settings,
    );
    store = projectStoreReducer(store, { type: 'ADD_MARKER', takeId: 'take-2', time: 5.0 });
    expect(store.present.takes[0].markers).toHaveLength(1);
    expect(store.present.takes[0].markers[0].source).toBe('manual');
    expect(
      store.present.takes[0].segments.map((s) => [s.start, s.end, s.excluded]),
    ).toEqual([
      [0, 5, false],
      [5, 10, false],
    ]);
    expect(
      computeKeptIntervals(store.present.takes[0], store.present.settings).map(
        (k) => [k.takeId, k.start, k.end],
      ),
    ).toEqual(keptBeforeAdd.map((k) => [k.takeId, k.start, k.end]));
    expect(store.past.length).toBe(pastLenBefore + 1);

    const firstSegId = store.present.takes[0].segments[0].id;
    store = projectStoreReducer(store, {
      type: 'TOGGLE_SEGMENT',
      takeId: 'take-2',
      segmentId: firstSegId,
    });
    expect(store.present.takes[0].segments[0].excluded).toBe(true);

    // Undo segment toggle + undo add marker
    store = projectStoreReducer(store, { type: 'UNDO' });
    expect(store.present.takes[0].segments[0].excluded).toBe(false);
    store = projectStoreReducer(store, { type: 'UNDO' });
    expect(store.present.takes[0].markers).toHaveLength(0);

    // Redo back
    store = projectStoreReducer(store, { type: 'REDO' });
    expect(store.present.takes[0].markers).toHaveLength(1);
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
    });

    for (let i = 0; i < 75; i++) {
      store = projectStoreReducer(store, {
        type: 'ADD_MARKER',
        takeId: 'take-a',
        time: 0.1 + i * 0.13,
      });
    }
    expect(store.past.length).toBe(60);

    const session: SerializedProjectSession = {
      version: 1,
      savedAt: Date.now(),
      sortMode: 'obs_filename',
      trimApplied: true,
      settings: { ...store.present.settings },
      takes: [
        {
          filename: '2026-12-04 10-00-01.mp4',
          fileSize: f.size,
          selectedAudioTrackIndex: 0,
          markers: [{ id: 'm-saved', time: 4.5, source: 'manual' }],
          segments: [],
        },
      ],
    };

    store = projectStoreReducer(store, { type: 'RESTORE_SESSION_METADATA', session });
    expect(store.present.trimApplied).toBe(true);
    expect(store.present.takes[0].markers).toEqual([{ id: 'm-saved', time: 4.5, source: 'manual' }]);
    // With no saved segments to restore, the rebuilt segments are
    // the whole take split at the manual pin — two kept segments,
    // [0, 4.5] and [4.5, 10].
    expect(store.present.takes[0].segments).toHaveLength(2);
    expect(store.present.takes[0].segments.map((s) => s.excluded)).toEqual([false, false]);
  });

  it('adds standalone image slides, adjusts duration/transform, manages take overlays, and restores them from session', () => {
    let store = createInitialStoreState();
    const vid = new File(['v'], 'take-1.mp4', { type: 'video/mp4' });
    const t = createPendingTake(vid, store.present.settings, 'take-1');
    store = projectStoreReducer(store, { type: 'ADD_TAKES', takes: [t] });
    store = projectStoreReducer(store, {
      type: 'COMPLETE_TAKE_SCAN',
      takeId: 'take-1',
      duration: 20,
      streamInfo: mockStream(),
      waveformPeaks: new Float32Array(800),
    });

    const imgFile = new File(['png'], 'diagram.png', { type: 'image/png' });
    const slide = createImageSlideTake(imgFile, 'diagram.png', 1600, 900, 5, 'slide-1');
    store = projectStoreReducer(store, { type: 'ADD_IMAGE_SLIDES', slides: [slide] });
    expect(store.present.sortMode).toBe('manual');
    expect(store.present.takes.map((x) => x.id)).toEqual(['take-1', 'slide-1']);
    expect(store.present.activeTakeId).toBe('slide-1');

    store = projectStoreReducer(store, {
      type: 'UPDATE_SLIDE_DURATION',
      takeId: 'slide-1',
      durationSec: 8.5,
    });
    expect(store.present.takes[1].duration).toBe(8.5);
    expect(store.present.takes[1].segments[0].end).toBe(8.5);

    const ovFile = new File(['png2'], 'eq.png', { type: 'image/png' });
    store = projectStoreReducer(store, {
      type: 'ADD_TAKE_OVERLAY',
      takeId: 'take-1',
      overlay: {
        id: 'ov-1',
        imageFilename: 'eq.png',
        imageFile: ovFile,
        startSec: 2,
        endSec: 7,
        naturalWidth: 800,
        naturalHeight: 600,
        transform: DEFAULT_IMAGE_TRANSFORM(800, 600),
      },
    });
    expect(store.present.selectedOverlayId).toBe('ov-1');
    expect(store.present.takes[0].overlays).toHaveLength(1);

    // Rehydrate from serialized session
    const session: SerializedProjectSession = {
      version: 1,
      savedAt: Date.now(),
      sortMode: 'manual',
      trimApplied: false,
      settings: store.present.settings,
      takes: [
        {
          filename: 'diagram.png',
          fileSize: imgFile.size,
          selectedAudioTrackIndex: 0,
          markers: [],
          segments: store.present.takes[1].segments,
          kind: 'image',
          duration: 8.5,
          imageFilename: 'diagram.png',
          imageTransform: store.present.takes[1].imageTransform,
          naturalWidth: 1600,
          naturalHeight: 900,
        },
        {
          filename: 'take-1.mp4',
          fileSize: vid.size,
          selectedAudioTrackIndex: 0,
          markers: [],
          segments: store.present.takes[0].segments,
          overlays: [
            {
              id: 'ov-1',
              imageFilename: 'eq.png',
              startSec: 2,
              endSec: 7,
              naturalWidth: 800,
              naturalHeight: 600,
              transform: DEFAULT_IMAGE_TRANSFORM(800, 600),
            },
          ],
        },
      ],
    };

    let fresh = createInitialStoreState();
    fresh = projectStoreReducer(fresh, {
      type: 'ADD_TAKES',
      takes: [createPendingTake(vid, fresh.present.settings, 'take-1')],
    });
    fresh = projectStoreReducer(fresh, {
      type: 'COMPLETE_TAKE_SCAN',
      takeId: 'take-1',
      duration: 20,
      streamInfo: mockStream(),
      waveformPeaks: new Float32Array(800),
    });
    const imageMap = new Map<string, File>([
      ['diagram.png', imgFile],
      ['eq.png', ovFile],
    ]);
    fresh = projectStoreReducer(fresh, {
      type: 'RESTORE_SESSION_METADATA',
      session,
      imageFiles: imageMap,
    });
    expect(fresh.present.takes.map((x) => x.filename)).toEqual(['diagram.png', 'take-1.mp4']);
    expect(fresh.present.takes[0].kind).toBe('image');
    expect(fresh.present.takes[0].duration).toBe(8.5);
    expect(fresh.present.takes[1].overlays?.[0].imageFile).toBe(ovFile);
  });

  it('applies SYNC_TAKE_HOST_METADATA and HYDRATE_IMAGE_FILES without adding undo history', () => {
    let store = createInitialStoreState();
    const vid = new File(['v'], 'take-1.mp4', { type: 'video/mp4' });
    const cleanFile = new File(['c'], 'take-1.mp4', { type: 'video/mp4' });
    const take = createPendingTake(vid, store.present.settings, 'take-1');
    store = projectStoreReducer(store, { type: 'ADD_TAKES', takes: [take] });
    store = projectStoreReducer(store, {
      type: 'COMPLETE_TAKE_SCAN',
      takeId: 'take-1',
      duration: 12,
      streamInfo: mockStream(),
      waveformPeaks: new Float32Array(100),
    });

    const pastBeforeSync = store.past.length;
    store = projectStoreReducer(store, {
      type: 'SYNC_TAKE_HOST_METADATA',
      updates: [
        {
          takeId: 'take-1',
          cleanMainFile: cleanFile,
          cleanMainStatus: 'closed',
          pipHistory: [
            {
              timeSec: 0,
              preset: 'bottom-right',
              freeformRect: { x: 0.72, y: 0.7, w: 0.25, h: 0.25 },
              swapped: false,
              hasSecondary: true,
            },
          ],
        },
      ],
    });
    expect(store.past.length).toBe(pastBeforeSync);
    expect(store.present.takes[0].cleanMainStatus).toBe('closed');
    expect(store.present.takes[0].cleanMainFile).toBe(cleanFile);
    expect(store.present.takes[0].pipHistory).toHaveLength(1);

    const lateImg = new File(['png'], 'late-slide.png', { type: 'image/png' });
    const pastBeforeHydrate = store.past.length;
    store = projectStoreReducer(store, {
      type: 'HYDRATE_IMAGE_FILES',
      imageFiles: new Map([['late-slide.png', lateImg]]),
      session: {
        version: 1,
        savedAt: Date.now(),
        sortMode: 'manual',
        trimApplied: false,
        settings: store.present.settings,
        takes: [
          {
            filename: 'late-slide.png',
            fileSize: lateImg.size,
            selectedAudioTrackIndex: 0,
            markers: [],
            segments: [],
            kind: 'image',
            duration: 6,
            imageFilename: 'late-slide.png',
            naturalWidth: 1280,
            naturalHeight: 720,
          },
        ],
      },
    });
    expect(store.past.length).toBe(pastBeforeHydrate);
    expect(store.present.takes.some((t) => t.kind === 'image' && t.file === lateImg)).toBe(
      true,
    );
  });
});
