import { describe, expect, it } from 'vitest';
import {
  CapturedMoovBox,
  createPatchingWritableStream,
  patchVideoSampleEntryFourCC,
} from './isobmffPatcher';

function makeBox(type: string, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + payload.byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, out.byteLength, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(payload, 8);
  return out;
}

function makeSampleEntry(fourcc: string): Uint8Array {
  // Minimal 16-byte sample entry box for FourCC test
  return makeBox(fourcc, new Uint8Array([0, 0, 0, 0, 0, 0, 0, 1]));
}

function makeSyntheticMoov(videoFourcc: string): Uint8Array {
  // stsd FullBox: 4 bytes version/flags + 4 bytes entry_count (= 2: video + mp4a)
  const videoEntry = makeSampleEntry(videoFourcc);
  const audioEntry = makeSampleEntry('mp4a');
  const stsdPayload = new Uint8Array(8 + videoEntry.byteLength + audioEntry.byteLength);
  const sv = new DataView(stsdPayload.buffer);
  sv.setUint32(4, 2, false);
  stsdPayload.set(videoEntry, 8);
  stsdPayload.set(audioEntry, 8 + videoEntry.byteLength);

  const stsd = makeBox('stsd', stsdPayload);
  const stbl = makeBox('stbl', stsd);
  const minf = makeBox('minf', stbl);
  const mdia = makeBox('mdia', minf);
  const trak = makeBox('trak', mdia);
  return makeBox('moov', trak);
}

describe('isobmffPatcher', () => {
  it('rewrites avc1 -> avc3 and hvc1 -> hev1 inside nested moov stsd without mutating audio boxes or size', () => {
    const moovAvc = makeSyntheticMoov('avc1');
    const origLen = moovAvc.byteLength;
    expect(patchVideoSampleEntryFourCC(moovAvc, 'avc1', 'avc3')).toBe(true);
    expect(moovAvc.byteLength).toBe(origLen);

    const ascii = new TextDecoder().decode(moovAvc);
    expect(ascii).toContain('avc3');
    expect(ascii).not.toContain('avc1');
    expect(ascii).toContain('mp4a');

    const moovHevc = makeSyntheticMoov('hvc1');
    expect(patchVideoSampleEntryFourCC(moovHevc, 'hvc1', 'hev1')).toBe(true);
    const hevcAscii = new TextDecoder().decode(moovHevc);
    expect(hevcAscii).toContain('hev1');
    expect(hevcAscii).not.toContain('hvc1');
  });

  it('patches captured moov box at its recorded position when stream closes', async () => {
    const moov = makeSyntheticMoov('hvc1');
    const diskBuf = new Uint8Array(64 + moov.byteLength);
    diskBuf.set(moov, 32);

    const fakeWritable = {
      getWriter() {
        return {
          async write(chunk: { type: 'write'; position: number; data: Uint8Array }) {
            diskBuf.set(chunk.data, chunk.position);
          },
          async close() {},
          async abort() {},
        };
      },
    } as unknown as FileSystemWritableFileStream;

    const captured: CapturedMoovBox = {
      data: moov.slice(),
      position: 32,
    };

    const patchingStream = createPatchingWritableStream(fakeWritable, captured, {
      from: 'hvc1',
      to: 'hev1',
    });

    const writer = patchingStream.getWriter();
    await writer.write({
      type: 'write',
      position: 0,
      data: new Uint8Array([0, 0, 0, 16, 0x66, 0x74, 0x79, 0x70]) as Uint8Array<ArrayBuffer>,
    });
    await writer.close();

    const diskAscii = new TextDecoder().decode(diskBuf.subarray(32, 32 + moov.byteLength));
    expect(diskAscii).toContain('hev1');
    expect(diskAscii).not.toContain('hvc1');
  });
});
