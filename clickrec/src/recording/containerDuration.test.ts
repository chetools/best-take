import { describe, expect, it } from 'vitest';
import {
  applyDurationPatchPlan,
  computeDurationPatchPlan,
  computeMp4DurationPatches,
  computeWebmDurationPatch,
} from './containerDuration';

// ---------------------------------------------------------------------------
// MP4 fixture helpers
// ---------------------------------------------------------------------------

function mp4Box(type: string, content: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + content.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, out.length, false);
  for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
  out.set(content, 8);
  return out;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function mvhdV1(timescale: number, duration: bigint): Uint8Array {
  const content = new Uint8Array(112);
  const view = new DataView(content.buffer);
  content[0] = 1; // version 1
  view.setBigUint64(4, 0n, false); // creation
  view.setBigUint64(12, 0n, false); // modification
  view.setUint32(20, timescale, false);
  view.setBigUint64(24, duration, false);
  return mp4Box('mvhd', content);
}

function tkhdV1(duration: bigint): Uint8Array {
  const content = new Uint8Array(96);
  const view = new DataView(content.buffer);
  content[0] = 1;
  view.setBigUint64(28, duration, false);
  return mp4Box('tkhd', content);
}

function mdhdV1(timescale: number, duration: bigint): Uint8Array {
  const content = new Uint8Array(36);
  const view = new DataView(content.buffer);
  content[0] = 1;
  view.setUint32(20, timescale, false);
  view.setBigUint64(24, duration, false);
  return mp4Box('mdhd', content);
}

function mdhdV0(timescale: number, duration: number): Uint8Array {
  const content = new Uint8Array(24);
  const view = new DataView(content.buffer);
  content[0] = 0; // version 0
  view.setUint32(4, 0, false); // creation_time (4 bytes)
  view.setUint32(8, 0, false); // modification_time (4 bytes)
  view.setUint32(12, timescale, false);
  view.setUint32(16, duration, false);
  return mp4Box('mdhd', content);
}

/** Mirrors the header Chrome's MediaRecorder MP4 muxer actually writes:
 * mvhd duration 0, tkhd/mdhd durations in milliseconds (3545) even though
 * the mdhd media timescale is 30000. True duration: 3612 ms. */
function chromeMp4Header(): Uint8Array {
  const mdia = mp4Box('mdia', concatBytes([mdhdV1(30000, 3545n), mp4Box('hdlr', new Uint8Array(12))]));
  const trak = mp4Box('trak', concatBytes([tkhdV1(3545n), mdia]));
  const moov = mp4Box('moov', concatBytes([mvhdV1(1000, 0n), trak]));
  const ftyp = mp4Box('ftyp', new Uint8Array(16));
  return concatBytes([ftyp, moov, mp4Box('mdat', new Uint8Array(64))]);
}

describe('computeMp4DurationPatches', () => {
  it('repairs mvhd (was 0), tkhd, and mdhd (was in ms) to the true duration', () => {
    const header = chromeMp4Header();
    const patches = computeMp4DurationPatches(header, 3612);
    expect(patches).toHaveLength(3);

    const patched = applyDurationPatchPlan(header, { overwrites: patches, insertion: null });
    const view = new DataView(patched.buffer, patched.byteOffset, patched.byteLength);

    // Re-locate boxes by scanning for their type tags in the small fixture.
    const find = (tag: string) => {
      for (let i = 0; i + 4 <= patched.length; i += 1) {
        if (String.fromCharCode(patched[i], patched[i + 1], patched[i + 2], patched[i + 3]) === tag) {
          return i + 4; // content start
        }
      }
      throw new Error(`box ${tag} not found`);
    };

    const mvhdContent = find('mvhd');
    expect(view.getUint32(mvhdContent + 20, false)).toBe(1000);
    expect(Number(view.getBigUint64(mvhdContent + 24, false))).toBe(3612);

    const tkhdContent = find('tkhd');
    expect(Number(view.getBigUint64(tkhdContent + 28, false))).toBe(3612);

    const mdhdContent = find('mdhd');
    expect(view.getUint32(mdhdContent + 20, false)).toBe(30000);
    // 3612 ms at timescale 30000 = 108360 units (was 3545, i.e. raw ms).
    expect(Number(view.getBigUint64(mdhdContent + 24, false))).toBe(108360);
  });

  it('reads timescale at offset +12 and patches duration at +16 for version-0 mdhd', () => {
    const mdia = mp4Box('mdia', concatBytes([mdhdV0(48000, 1000), mp4Box('hdlr', new Uint8Array(12))]));
    const trak = mp4Box('trak', concatBytes([tkhdV1(1000n), mdia]));
    const moov = mp4Box('moov', concatBytes([mvhdV1(1000, 0n), trak]));
    const ftyp = mp4Box('ftyp', new Uint8Array(16));
    const header = concatBytes([ftyp, moov, mp4Box('mdat', new Uint8Array(64))]);

    const patches = computeMp4DurationPatches(header, 2500);
    expect(patches).toHaveLength(3);
    const patched = applyDurationPatchPlan(header, { overwrites: patches, insertion: null });
    const view = new DataView(patched.buffer, patched.byteOffset, patched.byteLength);

    let mdhdContent = -1;
    for (let i = 0; i + 4 <= patched.length; i += 1) {
      if (String.fromCharCode(patched[i], patched[i + 1], patched[i + 2], patched[i + 3]) === 'mdhd') {
        mdhdContent = i + 4;
        break;
      }
    }
    expect(mdhdContent).toBeGreaterThan(0);
    expect(view.getUint32(mdhdContent + 8, false)).toBe(0); // modification_time untouched
    expect(view.getUint32(mdhdContent + 12, false)).toBe(48000);
    expect(view.getUint32(mdhdContent + 16, false)).toBe(120000); // 2.5s * 48000
  });

  it('returns no patches for a non-MP4 buffer', () => {
    expect(computeMp4DurationPatches(new Uint8Array(128), 3000)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// WebM fixture helpers
// ---------------------------------------------------------------------------

function ebmlId(bytes: number[]): Uint8Array {
  return new Uint8Array(bytes);
}

function ebmlSize1(value: number): Uint8Array {
  return new Uint8Array([0x80 | value]);
}

/** Mirrors Chrome's MediaRecorder WebM header: EBML header, Segment with
 * unknown size, Info (TimecodeScale=1000000, MuxingApp, WritingApp) with NO
 * Duration element, then Tracks and a Cluster stub. */
function chromeWebmHeader(withDuration = false): Uint8Array {
  const ebmlHeader = concatBytes([
    ebmlId([0x1a, 0x45, 0xdf, 0xa3]),
    ebmlSize1(8),
    new Uint8Array(8),
  ]);
  const timecodeScale = concatBytes([
    ebmlId([0x2a, 0xd7, 0xb1]),
    ebmlSize1(3),
    new Uint8Array([0x0f, 0x42, 0x40]), // 1_000_000
  ]);
  const muxingApp = concatBytes([ebmlId([0x4d, 0x80]), ebmlSize1(6), new TextEncoder().encode('Chrome')]);
  const writingApp = concatBytes([ebmlId([0x57, 0x41]), ebmlSize1(6), new TextEncoder().encode('Chrome')]);
  const durationEl = withDuration
    ? concatBytes([ebmlId([0x44, 0x89]), ebmlSize1(4), new Uint8Array([0, 0, 0, 0])])
    : new Uint8Array(0);
  const infoContent = concatBytes([timecodeScale, muxingApp, writingApp, durationEl]);
  const info = concatBytes([ebmlId([0x15, 0x49, 0xa9, 0x66]), ebmlSize1(infoContent.length), infoContent]);
  const segment = concatBytes([
    ebmlId([0x18, 0x53, 0x80, 0x67]),
    new Uint8Array([0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]), // unknown size
    info,
    ebmlId([0x16, 0x54, 0xae, 0x6b]),
    ebmlSize1(4),
    new Uint8Array(4),
    ebmlId([0x1f, 0x43, 0xb6, 0x75]),
    new Uint8Array([0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]),
    new Uint8Array(32),
  ]);
  return concatBytes([ebmlHeader, segment]);
}

function readInfoDurationTicks(bytes: Uint8Array): number | null {
  // Minimal re-parse: find the Duration element ID inside Info and read it.
  const idx = bytes.findIndex(
    (b, i) => b === 0x44 && bytes[i + 1] === 0x89 && i < 200,
  );
  if (idx < 0) return null;
  const sizeByte = bytes[idx + 2];
  const size = sizeByte & 0x7f;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (size === 8) return view.getFloat64(idx + 3, false);
  if (size === 4) return view.getFloat32(idx + 3, false);
  return null;
}

describe('computeWebmDurationPatch', () => {
  it('inserts a Duration element into a Chrome-style header that lacks one', () => {
    const header = chromeWebmHeader();
    expect(readInfoDurationTicks(header)).toBeNull();

    const plan = computeWebmDurationPatch(header, 3000);
    expect(plan.insertion).not.toBeNull();
    expect(plan.overwrites.length).toBeGreaterThan(0);

    const patched = applyDurationPatchPlan(header, plan);
    expect(patched.length).toBe(header.length + 11);
    // TimecodeScale is 1_000_000 (1 tick = 1 ms) so 3000 ms = 3000 ticks.
    expect(readInfoDurationTicks(patched)).toBe(3000);
  });

  it('overwrites an existing Duration element in place', () => {
    const header = chromeWebmHeader(true);
    const plan = computeWebmDurationPatch(header, 2500);
    expect(plan.insertion).toBeNull();
    expect(plan.overwrites).toHaveLength(1);
    const patched = applyDurationPatchPlan(header, plan);
    expect(patched.length).toBe(header.length);
    expect(readInfoDurationTicks(patched)).toBe(2500);
  });

  it('returns an empty plan for a non-WebM buffer', () => {
    const plan = computeWebmDurationPatch(new Uint8Array(64), 3000);
    expect(plan.overwrites).toEqual([]);
    expect(plan.insertion).toBeNull();
  });

  it('continues past 0-byte Info elements to find and overwrite Duration in place', () => {
    const ebmlHeader = concatBytes([ebmlId([0x1a, 0x45, 0xdf, 0xa3]), ebmlSize1(4), new Uint8Array(4)]);
    const timecodeScale = concatBytes([ebmlId([0x2a, 0xd7, 0xb1]), ebmlSize1(3), new Uint8Array([0x0f, 0x42, 0x40])]);
    const emptyTitle = concatBytes([ebmlId([0x7b, 0xa9]), ebmlSize1(0)]);
    const durationEl = concatBytes([ebmlId([0x44, 0x89]), ebmlSize1(8), new Uint8Array(8)]);
    const infoContent = concatBytes([timecodeScale, emptyTitle, durationEl]);
    const info = concatBytes([ebmlId([0x15, 0x49, 0xa9, 0x66]), ebmlSize1(infoContent.length), infoContent]);
    const segment = concatBytes([
      ebmlId([0x18, 0x53, 0x80, 0x67]),
      new Uint8Array([0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]),
      info,
    ]);
    const bytes = concatBytes([ebmlHeader, segment]);

    const plan = computeWebmDurationPatch(bytes, 4200);
    expect(plan.insertion).toBeNull();
    expect(plan.overwrites).toHaveLength(1);
    const patched = applyDurationPatchPlan(bytes, plan);
    expect(readInfoDurationTicks(patched)).toBe(4200);
  });

  it('skips Duration insertion when Segment is finite or preceded by SeekHead', () => {
    const ebmlHeader = concatBytes([ebmlId([0x1a, 0x45, 0xdf, 0xa3]), ebmlSize1(4), new Uint8Array(4)]);
    const timecodeScale = concatBytes([ebmlId([0x2a, 0xd7, 0xb1]), ebmlSize1(3), new Uint8Array([0x0f, 0x42, 0x40])]);
    const info = concatBytes([ebmlId([0x15, 0x49, 0xa9, 0x66]), ebmlSize1(timecodeScale.length), timecodeScale]);

    const finiteSegment = concatBytes([ebmlId([0x18, 0x53, 0x80, 0x67]), ebmlSize1(info.length), info]);
    expect(computeWebmDurationPatch(concatBytes([ebmlHeader, finiteSegment]), 3000)).toEqual({
      overwrites: [],
      insertion: null,
    });

    const seekHead = concatBytes([ebmlId([0x11, 0x4d, 0x9b, 0x74]), ebmlSize1(4), new Uint8Array(4)]);
    const indexedSegment = concatBytes([
      ebmlId([0x18, 0x53, 0x80, 0x67]),
      new Uint8Array([0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]),
      seekHead,
      info,
    ]);
    expect(computeWebmDurationPatch(concatBytes([ebmlHeader, indexedSegment]), 3000)).toEqual({
      overwrites: [],
      insertion: null,
    });
  });
});

describe('computeDurationPatchPlan dispatch', () => {
  it('routes mp4 and webm MIME types, ignores others and bad durations', () => {
    expect(
      computeDurationPatchPlan(chromeMp4Header(), 'video/mp4;codecs=avc1', 3612).overwrites,
    ).toHaveLength(3);
    expect(
      computeDurationPatchPlan(chromeWebmHeader(), 'video/webm;codecs=vp9,opus', 3000).insertion,
    ).not.toBeNull();
    expect(computeDurationPatchPlan(chromeMp4Header(), 'video/quicktime', 3612)).toEqual({
      overwrites: [],
      insertion: null,
    });
    expect(computeDurationPatchPlan(chromeMp4Header(), 'video/mp4', 0)).toEqual({
      overwrites: [],
      insertion: null,
    });
  });
});
