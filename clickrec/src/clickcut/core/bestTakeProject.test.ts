import { describe, expect, it } from 'vitest';
import {
  convertBestTakeManifest,
  convertBestTakeProjectJson,
  parseBestTakeManifest,
  type BestTakeManifest,
} from './bestTakeProject';

function manifestJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    version: 1,
    kind: 'besttake-project',
    projectId: 'project-abc',
    name: 'Homework 3',
    createdAt: 1765000000000,
    format: {
      resolution: '1080p30',
      width: 1920,
      height: 1080,
      fps: 30,
      layout: 'pip-br',
    },
    takes: [
      {
        id: 'take-b',
        intermediateFile: 'take-b.webm',
        closedFile: 'take-b.mp4',
        durationSec: 20,
        sizeBytes: 2000,
        status: 'closed',
        createdAt: 1765000001000,
      },
      {
        id: 'take-a',
        intermediateFile: 'take-a.webm',
        closedFile: 'take-a.mp4',
        durationSec: 10,
        sizeBytes: 1000,
        status: 'closed',
        createdAt: 1765000002000,
      },
    ],
    ...overrides,
  });
}

function files(...entries: Array<[string, number]>): Array<{ name: string; size: number }> {
  return entries.map(([name, size]) => ({ name, size }));
}

describe('parseBestTakeManifest', () => {
  it('parses a v1 manifest without edit-state fields', () => {
    const manifest = parseBestTakeManifest(manifestJson());
    expect(manifest.projectId).toBe('project-abc');
    expect(manifest.takes.map((t) => t.id)).toEqual(['take-b', 'take-a']);
  });

  it('rejects JSON that is not a Best Take manifest', () => {
    expect(() =>
      parseBestTakeManifest(JSON.stringify({ version: 1, kind: 'other', projectId: 'x', takes: [] })),
    ).toThrow('Not a Best Take project manifest');
    expect(() =>
      parseBestTakeManifest(JSON.stringify({ version: 2, kind: 'besttake-project', projectId: 'x', takes: [] })),
    ).toThrow('Not a Best Take project manifest');
    // A .clickcut.json session is not a Best Take manifest.
    expect(() =>
      parseBestTakeManifest(JSON.stringify({ version: 1, takes: [], settings: {} })),
    ).toThrow('Not a Best Take project manifest');
    expect(() => parseBestTakeManifest('not json')).toThrow();
  });
});

describe('convertBestTakeManifest', () => {
  it('preserves manifest take order and prefers the closed file', () => {
    const result = convertBestTakeProjectJson(
      manifestJson(),
      files(['take-a.mp4', 1000], ['take-b.mp4', 2222], ['take-a.webm', 900]),
    );
    expect(result.session.sortMode).toBe('manual');
    expect(result.session.takes.map((t) => t.filename)).toEqual([
      'take-b.mp4',
      'take-a.mp4',
    ]);
    // File size comes from the dropped file, not the manifest.
    expect(result.session.takes[0].fileSize).toBe(2222);
    expect(result.missingCount).toBe(0);
    expect(result.presentTakeCount).toBe(2);
    expect(result.session.trimApplied).toBe(false);
    expect(result.session.takes[0].markers).toEqual([]);
    expect(result.session.takes[0].segments).toEqual([]);
  });

  it('falls back to the intermediate file when the closed file is absent', () => {
    const result = convertBestTakeProjectJson(
      manifestJson(),
      files(['take-b.webm', 1900], ['take-a.mp4', 1000]),
    );
    expect(result.session.takes.map((t) => t.filename)).toEqual([
      'take-b.webm',
      'take-a.mp4',
    ]);
    expect(result.missingCount).toBe(0);
  });

  it('counts and names a listed take whose files are absent, without dropping it silently', () => {
    const result = convertBestTakeProjectJson(
      manifestJson(),
      files(['take-a.mp4', 1000]),
    );
    expect(result.missingCount).toBe(1);
    expect(result.missingFilenames).toEqual(['take-b.mp4']);
    expect(result.session.takes.map((t) => t.filename)).toEqual(['take-a.mp4']);
    expect(result.presentTakeCount).toBe(1);
  });

  it('assumes every take is present under its closed name when the file set is unknown', () => {
    const result = convertBestTakeProjectJson(manifestJson(), null);
    expect(result.missingCount).toBe(0);
    expect(result.session.takes.map((t) => t.filename)).toEqual([
      'take-b.mp4',
      'take-a.mp4',
    ]);
    expect(result.session.takes[1].fileSize).toBe(1000);
  });

  it('maps per-take markers, preserving auto and manual sources', () => {
    const manifest = JSON.parse(manifestJson()) as BestTakeManifest;
    manifest.takes[0].markers = [
      { id: 'm-1', timeSec: 3.5, source: 'auto', crestFactor: 4.2 },
      { timeSec: 7.25, source: 'manual' },
      { time: 12, source: 'auto' },
      { timeSec: -1, source: 'auto' },
    ];
    const result = convertBestTakeManifest(
      manifest,
      files(['take-b.mp4', 2000], ['take-a.mp4', 1000]),
    );
    expect(result.session.takes[0].markers).toEqual([
      { id: 'm-1', time: 3.5, source: 'auto', crestFactor: 4.2 },
      { id: 'bt-take-b-1', time: 7.25, source: 'manual' },
      { id: 'bt-take-b-2', time: 12, source: 'auto' },
    ]);
    expect(result.session.takes[1].markers).toEqual([]);
  });

  it('maps markers carried in a top-level record keyed by take id', () => {
    const result = convertBestTakeProjectJson(
      manifestJson({
        markers: { 'take-a': [{ timeSec: 2, source: 'manual' }] },
      }),
      files(['take-b.mp4', 2000], ['take-a.mp4', 1000]),
    );
    expect(result.session.takes[1].markers).toEqual([
      { id: 'bt-take-a-0', time: 2, source: 'manual' },
    ]);
  });

  it('maps the timeline to per-take segments, tiling uncovered spans as excluded', () => {
    const result = convertBestTakeProjectJson(
      manifestJson({
        timeline: [
          { takeId: 'take-a', startSec: 2, endSec: 6, included: true },
          { takeId: 'take-a', startSec: 6, endSec: 8, included: false },
          { takeId: 'take-b', startSec: 0, endSec: 20, included: true },
        ],
      }),
      files(['take-b.mp4', 2000], ['take-a.mp4', 1000]),
    );
    expect(result.session.trimApplied).toBe(true);
    // take-b (20 s) is fully covered by one included segment.
    expect(result.session.takes[0].segments).toEqual([
      { id: 'btseg-take-b-0', start: 0, end: 20, role: 'middle', excluded: false, userOverride: true },
    ]);
    // take-a (10 s): head gap excluded, then included, then excluded
    // by the timeline itself, then the uncovered tail excluded.
    expect(result.session.takes[1].segments).toEqual([
      { id: 'btseg-take-a-0', start: 0, end: 2, role: 'bookend-start', excluded: true, userOverride: true },
      { id: 'btseg-take-a-1', start: 2, end: 6, role: 'middle', excluded: false, userOverride: true },
      { id: 'btseg-take-a-2', start: 6, end: 8, role: 'middle', excluded: true, userOverride: true },
      { id: 'btseg-take-a-3', start: 8, end: 10, role: 'bookend-end', excluded: true, userOverride: true },
    ]);
  });

  it('accepts the timeline in {segments: [...]} and editState shapes', () => {
    const wrapped = convertBestTakeProjectJson(
      manifestJson({
        timeline: { segments: [{ takeId: 'take-a', startSec: 0, endSec: 10, included: true }] },
      }),
      files(['take-b.mp4', 2000], ['take-a.mp4', 1000]),
    );
    expect(wrapped.session.takes[1].segments).toHaveLength(1);
    expect(wrapped.session.takes[1].segments[0].excluded).toBe(false);

    const viaEditState = convertBestTakeProjectJson(
      manifestJson({
        editState: {
          timeline: [{ takeId: 'take-a', startSec: 0, endSec: 5, included: false }],
          markers: { 'take-a': [{ timeSec: 1, source: 'auto' }] },
        },
      }),
      files(['take-b.mp4', 2000], ['take-a.mp4', 1000]),
    );
    expect(viaEditState.session.takes[1].markers).toHaveLength(1);
    expect(viaEditState.session.takes[1].segments[0]).toMatchObject({
      start: 0,
      end: 5,
      excluded: true,
    });
  });
});
