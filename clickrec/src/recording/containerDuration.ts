/**
 * Repairs the duration metadata of MediaRecorder-produced files.
 *
 * Chrome's MediaRecorder muxers write broken duration fields:
 * - MP4 (fragmented): the `mdhd` duration is written in *milliseconds*
 *   instead of the track's media-timescale units, and the `mvhd` duration
 *   is sometimes left at 0. Players that read the header boxes (e.g.
 *   Windows Media Player) therefore show a wildly wrong duration even
 *   though the fragment data itself is fine.
 * - WebM: no `Duration` element is written into the Segment `Info` at all,
 *   so players/probers report no duration.
 *
 * The functions here compute byte patches (same-length overwrites, plus at
 * most one insertion for the WebM case) that set the true active recording
 * duration. They operate purely on a byte buffer covering the file header
 * (for MP4 the `moov` box sits at the front of Chrome's files; for WebM the
 * `Info` element precedes the first Cluster).
 */

export interface BytePatch {
  /** Absolute file offset of the first byte to write. */
  offset: number;
  /** Replacement bytes (same length as the field they overwrite). */
  data: Uint8Array<ArrayBuffer>;
}

export interface DurationPatchPlan {
  overwrites: BytePatch[];
  /** Insert these bytes at `offset`, shifting the rest of the file. */
  insertion: { offset: number; data: Uint8Array<ArrayBuffer> } | null;
}

const EMPTY_PLAN: DurationPatchPlan = { overwrites: [], insertion: null };

function writeUintBE(out: Uint8Array, value: number, byteLength: number): void {
  let remaining = value;
  for (let i = byteLength - 1; i >= 0; i -= 1) {
    out[i] = remaining & 0xff;
    remaining = Math.floor(remaining / 256);
  }
}

function uintBytes(value: number, byteLength: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(byteLength);
  writeUintBE(out, Math.max(0, Math.round(value)), byteLength);
  return out;
}

function floatBytes(value: number, byteLength: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(byteLength);
  const view = new DataView(out.buffer);
  if (byteLength === 4) {
    view.setFloat32(0, value, false);
  } else {
    view.setFloat64(0, value, false);
  }
  return out;
}

/** Applies a patch plan to a full in-memory copy of a file. */
export function applyDurationPatchPlan(
  bytes: Uint8Array,
  plan: DurationPatchPlan,
): Uint8Array<ArrayBuffer> {
  const insertLength = plan.insertion?.data.length ?? 0;
  const result = new Uint8Array(bytes.length + insertLength);
  if (plan.insertion) {
    const { offset, data } = plan.insertion;
    result.set(bytes.subarray(0, offset), 0);
    result.set(data, offset);
    result.set(bytes.subarray(offset), offset + data.length);
  } else {
    result.set(bytes, 0);
  }
  for (const patch of plan.overwrites) {
    // Overwrite offsets refer to the ORIGINAL byte layout; an insertion
    // before them shifts their position in the merged buffer.
    const shift =
      plan.insertion && patch.offset >= plan.insertion.offset
        ? plan.insertion.data.length
        : 0;
    result.set(patch.data, patch.offset + shift);
  }
  return result;
}

// ---------------------------------------------------------------------------
// MP4 (ISO-BMFF) header boxes
// ---------------------------------------------------------------------------

interface Mp4Box {
  type: string;
  /** Offset of the box header (size field). */
  start: number;
  /** Offset of the box content (after size+type, and largesize if present). */
  contentStart: number;
  size: number;
}

function readMp4Box(bytes: Uint8Array, offset: number, limit: number): Mp4Box | null {
  if (offset + 8 > limit || offset + 8 > bytes.length) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let size = view.getUint32(offset, false);
  const type = String.fromCharCode(
    bytes[offset + 4],
    bytes[offset + 5],
    bytes[offset + 6],
    bytes[offset + 7],
  );
  let headerSize = 8;
  if (size === 1) {
    if (offset + 16 > bytes.length) return null;
    size = Number(view.getBigUint64(offset + 8, false));
    headerSize = 16;
  } else if (size === 0) {
    size = limit - offset;
  }
  if (size < headerSize) return null;
  return { type, start: offset, contentStart: offset + headerSize, size };
}

const MP4_CONTAINER_BOXES = new Set(['moov', 'trak', 'mdia', 'edts']);

interface Mp4HeaderBoxes {
  mvhd: Mp4Box | null;
  tkhd: Mp4Box[];
  mdhd: Mp4Box[];
}

function collectMp4HeaderBoxes(
  bytes: Uint8Array,
  start: number,
  end: number,
  out: Mp4HeaderBoxes,
): void {
  let offset = start;
  while (offset < end) {
    const box = readMp4Box(bytes, offset, end);
    if (!box) return;
    if (box.type === 'mvhd') out.mvhd = box;
    else if (box.type === 'tkhd') out.tkhd.push(box);
    else if (box.type === 'mdhd') out.mdhd.push(box);
    if (MP4_CONTAINER_BOXES.has(box.type)) {
      collectMp4HeaderBoxes(
        bytes,
        box.contentStart,
        Math.min(end, box.start + box.size),
        out,
      );
    }
    offset += box.size;
  }
}

/**
 * Computes patches that set the mvhd/tkhd/mdhd durations of an MP4 header
 * to `durationMs`. mvhd/tkhd durations are expressed in the mvhd timescale;
 * each mdhd duration in that track's own media timescale. Chrome writes
 * version-1 (64-bit) boxes, but version-0 boxes are handled too.
 */
export function computeMp4DurationPatches(
  bytes: Uint8Array,
  durationMs: number,
): BytePatch[] {
  const boxes: Mp4HeaderBoxes = { mvhd: null, tkhd: [], mdhd: [] };
  collectMp4HeaderBoxes(bytes, 0, bytes.length, boxes);
  if (!boxes.mvhd) return [];

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const patches: BytePatch[] = [];

  const mvhdVersion = bytes[boxes.mvhd.contentStart];
  const mvhdTimescaleOffset = boxes.mvhd.contentStart + (mvhdVersion === 1 ? 20 : 12);
  const mvhdDurationOffset = mvhdTimescaleOffset + 4;
  const mvhdDurationSize = mvhdVersion === 1 ? 8 : 4;
  if (mvhdDurationOffset + mvhdDurationSize > bytes.length) return [];
  const movieTimescale = view.getUint32(mvhdTimescaleOffset, false);
  if (movieTimescale <= 0) return [];

  const movieUnits = (durationMs * movieTimescale) / 1000;
  patches.push({
    offset: mvhdDurationOffset,
    data: uintBytes(movieUnits, mvhdDurationSize),
  });

  for (const tkhd of boxes.tkhd) {
    const version = bytes[tkhd.contentStart];
    const durationOffset = tkhd.contentStart + (version === 1 ? 28 : 20);
    const durationSize = version === 1 ? 8 : 4;
    if (durationOffset + durationSize > bytes.length) continue;
    patches.push({ offset: durationOffset, data: uintBytes(movieUnits, durationSize) });
  }

  for (const mdhd of boxes.mdhd) {
    if (mdhd.contentStart >= bytes.length) continue;
    const version = bytes[mdhd.contentStart];
    if (version !== 0 && version !== 1) continue;
    const timescaleOffset = mdhd.contentStart + (version === 1 ? 20 : 12);
    const durationOffset = timescaleOffset + 4;
    const durationSize = version === 1 ? 8 : 4;
    if (durationOffset + durationSize > bytes.length) continue;
    const mediaTimescale = view.getUint32(timescaleOffset, false);
    if (mediaTimescale <= 0) continue;
    patches.push({
      offset: durationOffset,
      data: uintBytes((durationMs * mediaTimescale) / 1000, durationSize),
    });
  }

  return patches;
}

// ---------------------------------------------------------------------------
// WebM (EBML) Segment Info
// ---------------------------------------------------------------------------

const EBML_ID_INFO = 0x1549a966;
const EBML_ID_SEGMENT = 0x18538067;
const EBML_ID_CLUSTER = 0x1f43b675;
const EBML_ID_TIMECODE_SCALE = 0x2ad7b1;
const EBML_ID_DURATION = 0x4489;
const EBML_ID_TRACKS = 0x1654ae6b;
const EBML_ID_SEEK_HEAD = 0x114d9b74;
const EBML_ID_CUES = 0x1c53bb6b;
const DEFAULT_TIMECODE_SCALE = 1_000_000;

interface EbmlElement {
  id: number;
  /** Offset of the element ID. */
  start: number;
  /** Offset of the element's data (after ID + size). */
  dataStart: number;
  /** Declared data size, or -1 for unknown (Segment). */
  size: number;
  /** Total header length (ID + size fields). */
  headerSize: number;
  /** Byte length of the size field alone. */
  sizeFieldLength: number;
}

function readEbmlVint(
  bytes: Uint8Array,
  offset: number,
  stripMarker: boolean,
): { value: number; length: number } | null {
  if (offset >= bytes.length) return null;
  const first = bytes[offset];
  if (first === 0) return null;
  let length = 1;
  let mask = 0x80;
  while (length <= 8 && (first & mask) === 0) {
    mask >>= 1;
    length += 1;
  }
  if (length > 8 || offset + length > bytes.length) return null;
  let value = stripMarker ? first & (mask - 1) : first;
  for (let i = 1; i < length; i += 1) {
    value = value * 256 + bytes[offset + i];
  }
  return { value, length };
}

function readEbmlElement(bytes: Uint8Array, offset: number): EbmlElement | null {
  const id = readEbmlVint(bytes, offset, false);
  if (!id) return null;
  const size = readEbmlVint(bytes, offset + id.length, true);
  if (!size) return null;
  const maxSize = 2 ** (7 * size.length) - 1;
  const unknown = size.value === maxSize;
  return {
    id: id.value,
    start: offset,
    dataStart: offset + id.length + size.length,
    size: unknown ? -1 : size.value,
    headerSize: id.length + size.length,
    sizeFieldLength: size.length,
  };
}

function encodeEbmlSize(value: number, length: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(length);
  let remaining = value;
  for (let i = length - 1; i >= 0; i -= 1) {
    out[i] = remaining & 0xff;
    remaining = Math.floor(remaining / 256);
  }
  out[0] |= 1 << (8 - length);
  return out;
}

/**
 * Computes the patch that gives a WebM header a correct `Duration` element.
 * If the Segment Info already has a Duration element it is overwritten in
 * place; otherwise a new float64 Duration element is inserted at the end of
 * Info (and the Info size field rewritten to match), which the caller
 * applies either to an in-memory buffer or by rewriting the file.
 */
export function computeWebmDurationPatch(
  bytes: Uint8Array,
  durationMs: number,
): DurationPatchPlan {
  // Walk top-level elements until the Segment, then its children until Info.
  let offset = 0;
  let info: EbmlElement | null = null;
  let segmentHasFiniteSize = false;
  let sawIndexBeforeInfo = false;
  let guard = 0;
  while (offset < bytes.length && guard < 64) {
    guard += 1;
    const el = readEbmlElement(bytes, offset);
    if (!el) break;
    if (el.id === EBML_ID_SEGMENT) {
      segmentHasFiniteSize = el.size >= 0;
      const segmentEnd =
        el.size >= 0 ? Math.min(bytes.length, el.dataStart + el.size) : bytes.length;
      let childOffset = el.dataStart;
      let childGuard = 0;
      while (childOffset < segmentEnd && childGuard < 64) {
        childGuard += 1;
        const child = readEbmlElement(bytes, childOffset);
        if (!child) break;
        if (child.id === EBML_ID_INFO) {
          info = child;
          break;
        }
        if (child.id === EBML_ID_SEEK_HEAD || child.id === EBML_ID_CUES) {
          sawIndexBeforeInfo = true;
        }
        if (child.id === EBML_ID_CLUSTER || child.id === EBML_ID_TRACKS || child.size < 0) {
          break;
        }
        childOffset = child.dataStart + child.size;
      }
      break;
    }
    if (el.size < 0) break;
    offset = el.dataStart + el.size;
  }
  if (!info || info.size < 0) return EMPTY_PLAN;

  const infoDataEnd = info.dataStart + info.size;
  if (infoDataEnd > bytes.length) return EMPTY_PLAN;

  let timecodeScale = DEFAULT_TIMECODE_SCALE;
  let durationElement: EbmlElement | null = null;
  let childOffset = info.dataStart;
  let childGuard = 0;
  while (childOffset < infoDataEnd && childGuard < 256) {
    childGuard += 1;
    const child = readEbmlElement(bytes, childOffset);
    if (!child || child.size < 0 || child.dataStart + child.size > infoDataEnd) break;
    if (child.id === EBML_ID_TIMECODE_SCALE) {
      let value = 0;
      for (let i = 0; i < child.size && child.dataStart + i < bytes.length; i += 1) {
        value = value * 256 + bytes[child.dataStart + i];
      }
      if (value > 0) timecodeScale = value;
    } else if (child.id === EBML_ID_DURATION) {
      durationElement = child;
    }
    childOffset = child.dataStart + child.size;
  }

  // Duration is expressed in TimecodeScale ticks (1 tick = timecodeScale ns).
  const durationTicks = (durationMs * 1_000_000) / timecodeScale;

  if (durationElement) {
    if (durationElement.size !== 4 && durationElement.size !== 8) {
      return EMPTY_PLAN;
    }
    return {
      overwrites: [
        {
          offset: durationElement.dataStart,
          data: floatBytes(durationTicks, durationElement.size),
        },
      ],
      insertion: null,
    };
  }

  // Inserting a Duration element shifts everything after Info and grows
  // Segment; never break a finite-size Segment or an earlier SeekHead/Cues.
  if (segmentHasFiniteSize || sawIndexBeforeInfo) {
    return EMPTY_PLAN;
  }

  // Insert a new Duration element (ID 0x4489, 8-byte float) at the end of
  // Info, and rewrite the Info size. If the new size no longer fits the
  // existing size-field length, widen the field by one byte (the extra byte
  // becomes part of the insertion so all following offsets shift uniformly).
  const durationElementBytes = new Uint8Array(2 + 1 + 8);
  durationElementBytes[0] = 0x44;
  durationElementBytes[1] = 0x89;
  durationElementBytes[2] = 0x88; // size vint: 8 bytes follow
  durationElementBytes.set(floatBytes(durationTicks, 8), 3);

  const sizeFieldStart = info.dataStart - info.sizeFieldLength;
  const newInfoSize = info.size + durationElementBytes.length;
  const maxForLength = 2 ** (7 * info.sizeFieldLength) - 2; // all-ones is reserved
  if (newInfoSize > maxForLength) {
    // Widening the size field would require a second insertion inside the
    // element header; not attempted (Chrome's Info is far below capacity).
    return EMPTY_PLAN;
  }
  return {
    overwrites: [
      {
        offset: sizeFieldStart,
        data: encodeEbmlSize(newInfoSize, info.sizeFieldLength),
      },
    ],
    insertion: { offset: infoDataEnd, data: durationElementBytes },
  };
}

/** Dispatches on the recording's MIME type; unknown types yield no patches. */
export function computeDurationPatchPlan(
  bytes: Uint8Array,
  mimeType: string,
  durationMs: number,
): DurationPatchPlan {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return EMPTY_PLAN;
  if (mimeType.includes('mp4')) {
    return { overwrites: computeMp4DurationPatches(bytes, durationMs), insertion: null };
  }
  if (mimeType.includes('webm')) {
    return computeWebmDurationPatch(bytes, durationMs);
  }
  return EMPTY_PLAN;
}
