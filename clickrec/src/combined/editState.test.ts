import { describe, expect, it } from 'vitest';
import {
  appendTakeSegments,
  countCuts,
  deleteTakeImpact,
  ensureSegments,
  insertTakeIntoTimeline,
  removeTakeSegments,
  resolveMissing,
  segmentsForTake,
} from './editState';
import {
  createProjectManifest,
  type ManifestTake,
  type ProjectFormat,
  type TimelineSegment,
} from './project';

const format: ProjectFormat = {
  resolution: '1080p30',
  width: 1920,
  height: 1080,
  fps: 30,
  layout: 'pip-br',
};

function seg(id: string, takeId: string, startSec = 0, endSec = 10, included = true): TimelineSegment {
  return { id, takeId, startSec, endSec, included };
}

function take(id: string): ManifestTake {
  return {
    id,
    intermediateFile: `${id}.partial.webm`,
    closedFile: `${id}.mp4`,
    durationSec: 60,
    sizeBytes: 10,
    status: 'closed',
    createdAt: 0,
  };
}

describe('adding a take does not alter the timeline', () => {
  it('appendTakeSegments keeps the timeline identical and only registers the take', () => {
    const timeline = [seg('s1', 'take-a'), seg('s2', 'take-b', 5, 15)];
    const manifest = { ...createProjectManifest('H', format, 'p1', 0), timeline };
    const next = appendTakeSegments(manifest, take('take-c'));
    expect(next.takes.map((t) => t.id)).toEqual(['take-c']);
    expect(next.timeline).toBe(timeline);
    expect(next.timeline).toEqual([seg('s1', 'take-a'), seg('s2', 'take-b', 5, 15)]);
  });

  it('ensureSegments normalises absent timelines and copies present ones', () => {
    expect(ensureSegments(undefined)).toEqual([]);
    expect(ensureSegments(null)).toEqual([]);
    const timeline = [seg('s1', 'take-a')];
    const copy = ensureSegments(timeline);
    expect(copy).toEqual(timeline);
    expect(copy).not.toBe(timeline);
  });
});

describe('insertTakeIntoTimeline', () => {
  it('appends at the end by default, one segment per kept interval', () => {
    const existing = [seg('s1', 'take-a')];
    const next = insertTakeIntoTimeline(existing, 'take-b', [
      { startSec: 0, endSec: 20 },
      { startSec: 30, endSec: 45 },
    ]);
    expect(next).toHaveLength(3);
    expect(next[0]).toBe(existing[0]);
    expect(next.slice(1).map((s) => [s.takeId, s.startSec, s.endSec, s.included])).toEqual([
      ['take-b', 0, 20, true],
      ['take-b', 30, 45, true],
    ]);
    expect(existing).toHaveLength(1); // input untouched
  });

  it('inserts in the middle at a given index, keeping other segments identical', () => {
    const existing = [seg('s1', 'take-a'), seg('s2', 'take-c')];
    const next = insertTakeIntoTimeline(existing, 'take-b', [{ startSec: 2, endSec: 8 }], 1);
    expect(next.map((s) => s.takeId)).toEqual(['take-a', 'take-b', 'take-c']);
    expect(next[0]).toBe(existing[0]);
    expect(next[2]).toBe(existing[1]);
    expect(new Set(next.map((s) => s.id)).size).toBe(3); // fresh segment has its own id
  });

  it('clamps an out-of-range position and rejects empty intervals', () => {
    const existing = [seg('s1', 'take-a')];
    expect(insertTakeIntoTimeline(existing, 'take-b', [{ startSec: 0, endSec: 1 }], 99)).toHaveLength(2);
    expect(insertTakeIntoTimeline(existing, 'take-b', [{ startSec: 0, endSec: 1 }], -5)[0].takeId).toBe('take-b');
    expect(() => insertTakeIntoTimeline(existing, 'take-b', [{ startSec: 5, endSec: 5 }])).toThrow();
  });
});

describe('per-take segment queries', () => {
  const timeline = [
    seg('s1', 'take-a'),
    seg('s2', 'take-b'),
    seg('s3', 'take-a', 20, 30),
  ];

  it('segmentsForTake returns only that take’s segments, in order', () => {
    expect(segmentsForTake(timeline, 'take-a').map((s) => s.id)).toEqual(['s1', 's3']);
    expect(segmentsForTake(timeline, 'take-none')).toEqual([]);
  });

  it('deleteTakeImpact previews exactly what removal would cut, changing nothing', () => {
    const impact = deleteTakeImpact(timeline, 'take-a');
    expect(impact.map((s) => s.id)).toEqual(['s1', 's3']);
    expect(timeline).toHaveLength(3);
    expect(removeTakeSegments(timeline, 'take-a').map((s) => s.id)).toEqual(['s2']);
  });
});

describe('countCuts', () => {
  it('is 0 for one included segment per take and no exclusions', () => {
    const manifest = {
      ...createProjectManifest('H', format, 'p1', 0),
      timeline: [seg('s1', 'take-a'), seg('s2', 'take-b')],
    };
    expect(countCuts(manifest)).toBe(0);
  });

  it('counts extra included segments per take plus excluded regions', () => {
    const manifest = {
      ...createProjectManifest('H', format, 'p1', 0),
      timeline: [
        seg('s1', 'take-a'),
        seg('s2', 'take-a', 20, 30), // +1: second included span of take-a
        seg('s3', 'take-b'),
        seg('s4', 'take-b', 40, 50, false), // +1: excluded region
        seg('s5', 'take-c', 0, 5, false), // +1: excluded region
      ],
    };
    expect(countCuts(manifest)).toBe(3);
  });
});

describe('resolveMissing', () => {
  const timeline = [seg('s1', 'take-a'), seg('s2', 'take-b'), seg('s3', 'take-a', 20, 30)];

  it('holds missing takes’ segments as placeholders and blocks export', () => {
    const result = resolveMissing(timeline, ['take-a', 'take-gone']);
    expect(result.placeholderSegments.map((s) => s.id)).toEqual(['s1', 's3']);
    expect(result.missingTakeIds).toEqual(['take-a']); // take-gone holds no segments
    expect(result.exportBlocked).toBe(true);
  });

  it('does not block export when no segment is held by a missing take', () => {
    const result = resolveMissing(timeline, ['take-gone']);
    expect(result.placeholderSegments).toEqual([]);
    expect(result.exportBlocked).toBe(false);
  });
});
