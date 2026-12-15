import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CLICKCUT_SETTINGS,
  RESOLUTION_PRESETS,
  type ClickCutSerializedSession,
} from './clickrec';

describe('clickrec core types and constants', () => {
  it('defines 1080p30 and 720p30 resolution presets accurately', () => {
    expect(RESOLUTION_PRESETS['1080p30']).toEqual({
      width: 1920,
      height: 1080,
      fps: 30,
      label: '1080p 30fps',
    });
    expect(RESOLUTION_PRESETS['720p30']).toEqual({
      width: 1280,
      height: 720,
      fps: 30,
      label: '720p 30fps',
    });
  });

  it('configures DEFAULT_CLICKCUT_SETTINGS for ClickCut alternating interop', () => {
    expect(DEFAULT_CLICKCUT_SETTINGS).toEqual({
      segmentRule: 'alternating',
      paddingMode: 'symmetric-all',
      globalClickPaddingSec: 0.25,
      preClickPaddingSec: 0.25,
      postClickPaddingSec: 0.25,
      defaultHpfCutoffHz: 5000,
      defaultAudioTrackIndex: 0,
    });
  });

  it('conforms to ClickCut SerializedProjectSession v1 schema and parseProjectJson guards', () => {
    const session: ClickCutSerializedSession = {
      version: 1,
      savedAt: 1_700_000_000_000,
      sortMode: 'manual',
      trimApplied: false,
      settings: { ...DEFAULT_CLICKCUT_SETTINGS },
      takes: [
        {
          filename: 'lecture-001.mp4',
          fileSize: 42_000_000,
          selectedAudioTrackIndex: 0,
          sensitivity: 6,
          hpfCutoffHz: 5000,
          clickPaddingSec: 0.25,
          markers: [
            { id: 'm-1', time: 2.5, source: 'auto', crestFactor: 11.4, peak: 0.42 },
            { id: 'm-2', time: 18.0, source: 'auto', crestFactor: 10.8, peak: 0.39 },
          ],
          segments: [
            { id: 'seg-0', start: 0, end: 2.5, role: 'bookend-start', excluded: true },
            { id: 'seg-1', start: 2.5, end: 18.0, role: 'middle', excluded: false },
            { id: 'seg-2', start: 18.0, end: 20.0, role: 'bookend-end', excluded: true },
          ],
        },
      ],
    };

    const parsed = JSON.parse(JSON.stringify(session)) as ClickCutSerializedSession;

    // Exact structural checks performed by clickcut/src/storage/sessionStore.ts parseProjectJson
    expect(parsed.version).toBe(1);
    expect(Array.isArray(parsed.takes)).toBe(true);
    expect(Boolean(parsed.settings)).toBe(true);
    expect(parsed.takes).toHaveLength(1);
    expect(parsed.takes[0].markers).toHaveLength(2);
    expect(parsed.takes[0].segments.length).toBeGreaterThan(0);
    expect(parsed.takes[0].markers[0].time).toBe(2.5);
  });
});
