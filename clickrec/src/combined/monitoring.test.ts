import { describe, expect, it } from 'vitest';
import { MIN_SPAN_MS, MonitorSession } from './monitoring';

/**
 * Drives a session through toggles at the given wall/active times.
 * An act with `age` is a detected click (its onset was that many ms
 * before delivery); an act without is a mirror toggle (button /
 * spacebar), which makes no sound and is passed null.
 */
function drive(
  session: MonitorSession,
  acts: Array<{ wall: number; active: number; age?: number }>,
) {
  return acts.map((a) => session.toggle(a.wall, a.active, a.age ?? null));
}

describe('MonitorSession phases', () => {
  it('walks listening -> recording -> paused -> recording, and finish returns to idle', () => {
    const s = new MonitorSession();
    expect(s.getPhase()).toBe('idle');
    s.start();
    expect(s.getPhase()).toBe('listening');
    const out = drive(s, [
      { wall: 1000, active: 0 },
      { wall: 5000, active: 4000 },
      { wall: 9000, active: 4000 },
      { wall: 13000, active: 8000 },
    ]);
    expect(out.map((o) => o.accepted)).toEqual([true, true, true, true]);
    expect(out.map((o) => o.phase)).toEqual(['recording', 'paused', 'recording', 'paused']);
    expect(s.hasMedia()).toBe(true);
    s.finish(8000);
    expect(s.getPhase()).toBe('idle');
  });

  it('refuses toggles while idle', () => {
    const s = new MonitorSession();
    const out = s.toggle(1000, 0, 0);
    expect(out.accepted).toBe(false);
    expect(out.reason).toBe('not-monitoring');
    expect(s.hasMedia()).toBe(false);
  });

  it('a session with no accepted click has no media and no ranges', () => {
    const s = new MonitorSession();
    s.start();
    s.finish(0);
    expect(s.hasMedia()).toBe(false);
    expect(s.keepRanges()).toEqual([]);
    expect(s.keptDurationSec()).toBe(0);
  });
});

describe('MonitorSession cooldown', () => {
  it('ignores a toggle inside the 1,750 ms cooldown and accepts one after it', () => {
    const s = new MonitorSession(1750);
    s.start();
    const first = s.toggle(10_000, 0, 0);
    expect(first.accepted).toBe(true);
    const tooSoon = s.toggle(10_000 + 1000, 1000, 0);
    expect(tooSoon.accepted).toBe(false);
    expect(tooSoon.reason).toBe('cooldown');
    expect(s.getPhase()).toBe('recording');
    const after = s.toggle(10_000 + 1800, 1800, 0);
    expect(after.accepted).toBe(true);
    expect(s.getPhase()).toBe('paused');
    expect(s.getAcceptedToggles()).toBe(2);
  });
});

describe('MonitorSession guarded click boundaries', () => {
  const GUARD = { preGuardMs: 50, decayMs: 400 };

  it('a click-started span starts after the ring; a click-ended span ends before the onset', () => {
    const s = new MonitorSession(1750, GUARD);
    s.start();
    // Click 1 (age 50) starts recording at active 0: its ring
    // occupies the first 400 − 50 = 350 ms of media. Click 2's
    // onset was at active 5,000 ms; delivery (and the pause) at
    // 5,050 ms: the span ends at onset − pre-guard = 4,950 ms.
    drive(s, [
      { wall: 1000, active: 0, age: 50 },
      { wall: 6000, active: 5050, age: 50 },
    ]);
    s.finish(5050);
    expect(s.segments()).toEqual([{ startMs: 350, endMs: 4950 }]);
    expect(s.keepRanges()).toEqual([{ startSec: 0.35, endSec: 4.95 }]);
  });

  it('the click and its echo fall entirely in the discarded interval around a pause/resume pair', () => {
    const s = new MonitorSession(1750, GUARD);
    s.start();
    drive(s, [
      { wall: 1000, active: 0, age: 50 },
      { wall: 6000, active: 5050, age: 50 }, // pause click, onset at active 5,000
      { wall: 9000, active: 5050, age: 50 }, // resume click, same frozen clock
      { wall: 15000, active: 9050, age: 50 }, // pause click, onset at active 9,000
    ]);
    s.finish(9050);
    const ranges = s.keepRanges();
    expect(ranges).toEqual([
      { startSec: 0.35, endSec: 4.95 },
      { startSec: 5.4, endSec: 8.95 },
    ]);
    // The discarded interval around the 5,000 ms onset covers
    // [onset − pre-guard, onset + decay] = [4.95, 5.40] exactly.
    expect(ranges[0].endSec).toBeLessThanOrEqual(5.0 - 0.05);
    expect(ranges[1].startSec).toBeGreaterThanOrEqual(5.0 + 0.4);
  });

  it('speech adjacent to a boundary is not clipped beyond the guards', () => {
    const s = new MonitorSession(1750, GUARD);
    s.start();
    // One click starts the span; Stop Monitoring (a manual act, no
    // click) ends it: everything from the start guard onward is
    // kept whole — the guards cut nothing from the interior.
    drive(s, [{ wall: 1000, active: 0, age: 50 }]);
    s.finish(10000);
    expect(s.keepRanges()).toEqual([{ startSec: 0.35, endSec: 10 }]);
    expect(s.keptDurationSec()).toBeCloseTo(9.65, 5);
  });

  it('a span consumed by its guards drops out of the ranges', () => {
    const s = new MonitorSession(1750, GUARD);
    s.start();
    drive(s, [
      { wall: 1000, active: 0, age: 50 }, // kept start would be 350
      { wall: 3000, active: 300, age: 50 }, // kept end would be 200
    ]);
    s.finish(300);
    expect(s.keepRanges()).toEqual([]);
    expect(s.segments()).toEqual([]);
  });

  it('mirror toggles apply no guards: spans start and end exactly at the toggle', () => {
    const s = new MonitorSession(1750, GUARD);
    s.start();
    drive(s, [
      { wall: 1000, active: 0 },
      { wall: 5000, active: 3000 },
      { wall: 9000, active: 3000 },
      { wall: 14000, active: 7000 },
    ]);
    s.finish(7000);
    expect(s.keepRanges()).toEqual([
      { startSec: 0, endSec: 3 },
      { startSec: 3, endSec: 7 },
    ]);
    expect(s.keptDurationSec()).toBeCloseTo(7, 5);
  });

  it('finish while recording closes the open span with no trim', () => {
    const s = new MonitorSession();
    s.start();
    drive(s, [{ wall: 1000, active: 0 }]);
    s.finish(5200);
    expect(s.keepRanges()).toEqual([{ startSec: 0, endSec: 5.2 }]);
  });

  it('finish while paused adds nothing', () => {
    const s = new MonitorSession();
    s.start();
    drive(s, [
      { wall: 1000, active: 0 },
      { wall: 5000, active: 2000 },
    ]);
    s.finish(2000);
    expect(s.keepRanges()).toEqual([{ startSec: 0, endSec: 2 }]);
  });
});

describe('MonitorSession sub-second spans', () => {
  it('merges a sub-second span into the previous segment; its media is still kept', () => {
    const s = new MonitorSession();
    s.start();
    drive(s, [
      { wall: 1000, active: 0 },
      { wall: 6000, active: 4060 }, // span 1: [0, 4060]
      { wall: 8000, active: 4060 },
      { wall: 9900, active: 4660 }, // span 2: [4060, 4660] — 600 ms
      { wall: 12000, active: 4660 },
      { wall: 17000, active: 9000 }, // span 3: [4660, 9000]
    ]);
    s.finish(9000);
    const segs = s.segments();
    expect(segs).toEqual([
      { startMs: 0, endMs: 4660 },
      { startMs: 4660, endMs: 9000 },
    ]);
    // Media: span 2 is not lost — merging is a segment-list act
    // only; the ranges keep all three spans.
    expect(s.keepRanges()).toEqual([
      { startSec: 0, endSec: 4.06 },
      { startSec: 4.06, endSec: 4.66 },
      { startSec: 4.66, endSec: 9 },
    ]);
    expect(MIN_SPAN_MS).toBe(1000);
  });

  it('merging is computed on the guarded spans, and the ranges keep the guards', () => {
    const s = new MonitorSession(1750, { preGuardMs: 50, decayMs: 400 });
    s.start();
    drive(s, [
      { wall: 1000, active: 0, age: 50 }, // span 1 guarded: [350, 950]
      { wall: 4000, active: 1050, age: 50 },
      { wall: 7000, active: 1050, age: 50 }, // span 2 guarded: [1400, 5950]
      { wall: 11000, active: 6050, age: 50 },
    ]);
    s.finish(6050);
    // Span 1's guarded length is 600 ms: it merges into span 2 in
    // the segment list, but the ranges keep both guarded spans.
    expect(s.segments()).toEqual([{ startMs: 350, endMs: 5950 }]);
    expect(s.keepRanges()).toEqual([
      { startSec: 0.35, endSec: 0.95 },
      { startSec: 1.4, endSec: 5.95 },
    ]);
  });

  it('a lone sub-second span still forms the recording', () => {
    const s = new MonitorSession();
    s.start();
    drive(s, [{ wall: 1000, active: 0 }]);
    s.finish(600);
    expect(s.segments()).toEqual([{ startMs: 0, endMs: 600 }]);
    expect(s.keepRanges()).toEqual([{ startSec: 0, endSec: 0.6 }]);
  });
});
