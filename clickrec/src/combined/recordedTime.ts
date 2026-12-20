/**
 * Formats recording timestamps cleanly and concisely for both the Record panel
 * (Saved Clips) and the Cut & Export panel (Takes bin).
 */

export function formatCompactRecordedAt(
  timestampMs: number | null | undefined,
  nowMs = Date.now(),
): string | null {
  if (typeof timestampMs !== 'number' || !Number.isFinite(timestampMs) || timestampMs <= 0) {
    return null;
  }
  const d = new Date(timestampMs);
  if (Number.isNaN(d.getTime())) {
    return null;
  }
  const nowDate = new Date(nowMs);
  const currentYear = Number.isNaN(nowDate.getTime())
    ? new Date().getFullYear()
    : nowDate.getFullYear();

  const month = d.getMonth() + 1;
  const day = d.getDate();
  const year = d.getFullYear();
  const hours24 = d.getHours();
  const minutes = String(d.getMinutes()).padStart(2, '0');
  const ampm = hours24 >= 12 ? 'p' : 'a';
  const hours12 = hours24 % 12 === 0 ? 12 : hours24 % 12;

  const datePart =
    year === currentYear
      ? `${month}/${day}`
      : `${month}/${day}/${String(year).slice(-2)}`;

  return `${datePart} ${hours12}:${minutes}${ampm}`;
}

export function formatFullRecordedAt(
  timestampMs: number | null | undefined,
): string | null {
  if (typeof timestampMs !== 'number' || !Number.isFinite(timestampMs) || timestampMs <= 0) {
    return null;
  }
  const d = new Date(timestampMs);
  if (Number.isNaN(d.getTime())) {
    return null;
  }
  try {
    return d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  } catch {
    return d.toLocaleString();
  }
}

export function resolveTakeRecordedTimestamp(take: {
  kind?: 'video' | 'image';
  recordedAt?: number;
  lastModified?: number;
}): number | null {
  if (take.kind === 'image') {
    return null;
  }
  if (
    typeof take.recordedAt === 'number' &&
    Number.isFinite(take.recordedAt) &&
    take.recordedAt > 0
  ) {
    return take.recordedAt;
  }
  if (
    typeof take.lastModified === 'number' &&
    Number.isFinite(take.lastModified) &&
    take.lastModified > 0
  ) {
    return take.lastModified;
  }
  return null;
}
