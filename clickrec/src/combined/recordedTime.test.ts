import { describe, expect, it } from 'vitest';
import {
  formatCompactRecordedAt,
  formatFullRecordedAt,
  resolveTakeRecordedTimestamp,
} from './recordedTime';

describe('recordedTime', () => {
  const now2026 = new Date(2026, 11, 10, 10, 45).getTime();

  it('formats same-year dates concisely as M/D H:MMa or M/D H:MMp', () => {
    const morning = new Date(2026, 11, 10, 10, 45).getTime();
    const afternoon = new Date(2026, 4, 3, 14, 5).getTime();
    const noon = new Date(2026, 0, 15, 12, 0).getTime();
    const midnight = new Date(2026, 0, 15, 0, 5).getTime();

    expect(formatCompactRecordedAt(morning, now2026)).toBe('12/10 10:45a');
    expect(formatCompactRecordedAt(afternoon, now2026)).toBe('5/3 2:05p');
    expect(formatCompactRecordedAt(noon, now2026)).toBe('1/15 12:00p');
    expect(formatCompactRecordedAt(midnight, now2026)).toBe('1/15 12:05a');
  });

  it('includes two-digit year /YY only when year differs from nowMs', () => {
    const prevYear = new Date(2025, 10, 3, 9, 8).getTime();
    const nextYear = new Date(2027, 0, 2, 23, 59).getTime();

    expect(formatCompactRecordedAt(prevYear, now2026)).toBe('11/3/25 9:08a');
    expect(formatCompactRecordedAt(nextYear, now2026)).toBe('1/2/27 11:59p');
  });

  it('returns null for missing or invalid timestamps', () => {
    expect(formatCompactRecordedAt(null, now2026)).toBeNull();
    expect(formatCompactRecordedAt(undefined, now2026)).toBeNull();
    expect(formatCompactRecordedAt(0, now2026)).toBeNull();
    expect(formatCompactRecordedAt(-1000, now2026)).toBeNull();
    expect(formatCompactRecordedAt(Number.NaN, now2026)).toBeNull();

    expect(formatFullRecordedAt(null)).toBeNull();
    expect(formatFullRecordedAt(undefined)).toBeNull();
    expect(formatFullRecordedAt(0)).toBeNull();
    expect(formatFullRecordedAt(Number.POSITIVE_INFINITY)).toBeNull();
  });

  it('formats full localized timestamp for hover tooltips', () => {
    const ts = new Date(2026, 11, 10, 10, 45).getTime();
    const full = formatFullRecordedAt(ts);
    expect(full).toBeTruthy();
    expect(typeof full).toBe('string');
  });

  it('resolves take timestamps preferring recordedAt over lastModified and skipping slides', () => {
    expect(
      resolveTakeRecordedTimestamp({
        kind: 'image',
        recordedAt: 1000,
        lastModified: 2000,
      }),
    ).toBeNull();

    expect(
      resolveTakeRecordedTimestamp({
        kind: 'video',
        recordedAt: 5000,
        lastModified: 2000,
      }),
    ).toBe(5000);

    expect(
      resolveTakeRecordedTimestamp({
        recordedAt: undefined,
        lastModified: 2000,
      }),
    ).toBe(2000);

    expect(
      resolveTakeRecordedTimestamp({
        recordedAt: 0,
        lastModified: 0,
      }),
    ).toBeNull();
  });
});
