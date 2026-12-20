import { describe, expect, it } from 'vitest';
import {
  bytesToHex,
  hexToBytes,
  injectInBandParameterSets,
  isIdrPacket,
  iterateLengthPrefixedNals,
  parseAvcC,
  parseHvcC,
  toInBandCodecString,
} from './nalUtils';

function lenPrefix4(nal: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + nal.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, nal.length, false);
  out.set(nal, 4);
  return out;
}

describe('nalUtils', () => {
  it('parses valid avcC descriptor bytes and extracts SPS/PPS', () => {
    const sps = new Uint8Array([0x67, 0x64, 0x00, 0x28]);
    const pps = new Uint8Array([0x68, 0xee, 0x3c, 0x80]);
    const avcC = new Uint8Array([
      1, // configVersion
      0x64,
      0x00,
      0x28,
      0xff, // lengthSizeMinusOne = 3 -> lengthSize = 4
      0xe1, // numSps = 1
      0x00,
      sps.length,
      ...sps,
      1, // numPps = 1
      0x00,
      pps.length,
      ...pps,
    ]);

    const parsed = parseAvcC(avcC);
    expect(parsed).not.toBeNull();
    expect(parsed!.lengthSize).toBe(4);
    expect(parsed!.spsList).toHaveLength(1);
    expect(parsed!.ppsList).toHaveLength(1);
    expect(bytesToHex(parsed!.spsList[0])).toBe('67640028');
    expect(bytesToHex(parsed!.ppsList[0])).toBe('68ee3c80');
    expect(hexToBytes('68ee3c80')).toEqual(pps);

    expect(parseAvcC(new Uint8Array([1, 2, 3]))).toBeNull();
  });

  it('detects AVC and HEVC IDR NAL units accurately', () => {
    const idrSliceAvc = lenPrefix4(new Uint8Array([0x65, 0x88, 0x84])); // type 5
    const nonIdrAvc = lenPrefix4(new Uint8Array([0x41, 0x9a, 0x01])); // type 1
    expect(isIdrPacket(idrSliceAvc, 'avc', 4)).toBe(true);
    expect(isIdrPacket(nonIdrAvc, 'avc', 4)).toBe(false);

    const idrSliceHevc = lenPrefix4(new Uint8Array([19 << 1, 0x01, 0xaa])); // type 19
    const trailRHevc = lenPrefix4(new Uint8Array([1 << 1, 0x01, 0xaa])); // type 1
    expect(isIdrPacket(idrSliceHevc, 'hevc', 4)).toBe(true);
    expect(isIdrPacket(trailRHevc, 'hevc', 4)).toBe(false);
  });

  it('injects AVC SPS/PPS in-band while deduplicating pre-existing parameter sets', () => {
    const newSps = new Uint8Array([0x67, 0x64, 0x00, 0x28, 0xac]);
    const newPps = new Uint8Array([0x68, 0xeb, 0xe3]);
    const avcC = new Uint8Array([
      1, 0x64, 0x00, 0x28, 0xff,
      0xe1, 0x00, newSps.length, ...newSps,
      1, 0x00, newPps.length, ...newPps,
    ]);

    const oldSps = new Uint8Array([0x67, 0x42, 0x00, 0x1e]);
    const idrSlice = new Uint8Array([0x65, 0x88, 0x84, 0x21]);
    const rawPacket = new Uint8Array([
      ...lenPrefix4(oldSps),
      ...lenPrefix4(idrSlice),
    ]);

    const patched = injectInBandParameterSets(rawPacket, 'avc', avcC);
    const nals = iterateLengthPrefixedNals(patched, 4);
    expect(nals).not.toBeNull();
    expect(nals!.length).toBe(3); // newSps, newPps, idrSlice (oldSps stripped)
    expect(nals![0]).toEqual(newSps);
    expect(nals![1]).toEqual(newPps);
    expect(nals![2]).toEqual(idrSlice);
  });

  it('parses hvcC and injects VPS/SPS/PPS for HEVC packets', () => {
    const vps = new Uint8Array([0x40, 0x01, 0x0c]);
    const sps = new Uint8Array([0x42, 0x01, 0x01]);
    const pps = new Uint8Array([0x44, 0x01, 0xc0]);
    const hvcC = new Uint8Array(23 + 3 * (3 + 2 + 3));
    hvcC[21] = 0xff; // lengthSize = 4
    hvcC[22] = 3; // 3 arrays
    let off = 23;
    for (const [nalType, data] of [[32, vps], [33, sps], [34, pps]] as const) {
      hvcC[off++] = nalType & 0x3f;
      hvcC[off++] = 0;
      hvcC[off++] = 1;
      hvcC[off++] = 0;
      hvcC[off++] = data.length;
      hvcC.set(data, off);
      off += data.length;
    }

    const parsed = parseHvcC(hvcC);
    expect(parsed).not.toBeNull();
    expect(parsed!.vpsList).toHaveLength(1);
    expect(parsed!.spsList).toHaveLength(1);
    expect(parsed!.ppsList).toHaveLength(1);

    const idr = new Uint8Array([20 << 1, 0x01, 0x99]);
    const patched = injectInBandParameterSets(lenPrefix4(idr), 'hevc', hvcC);
    const nals = iterateLengthPrefixedNals(patched, 4)!;
    expect(nals).toHaveLength(4);
    expect(nals[0]).toEqual(vps);
    expect(nals[3]).toEqual(idr);
  });

  it('converts codec strings to in-band sample entry strings', () => {
    expect(toInBandCodecString('avc1.640028', 'avc')).toBe('avc3.640028');
    expect(toInBandCodecString('hvc1.1.6.L93.B0', 'hevc')).toBe('hev1.1.6.L93.B0');
    expect(toInBandCodecString('avc3.640028', 'avc')).toBe('avc3.640028');
  });

  it('preserves leading AUD NALs ahead of injected AVC SPS/PPS and HEVC VPS/SPS/PPS', () => {
    const audAvc = new Uint8Array([0x09, 0xf0]); // type 9
    const spsAvc = new Uint8Array([0x67, 0x64, 0x00, 0x28]);
    const ppsAvc = new Uint8Array([0x68, 0xee, 0x3c, 0x80]);
    const idrAvc = new Uint8Array([0x65, 0x88, 0x84]);
    const avcC = new Uint8Array([
      1, 0x64, 0x00, 0x28, 0xff,
      0xe1, 0x00, spsAvc.length, ...spsAvc,
      1, 0x00, ppsAvc.length, ...ppsAvc,
    ]);
    const rawAvc = new Uint8Array([...lenPrefix4(audAvc), ...lenPrefix4(idrAvc)]);
    const nalsAvc = iterateLengthPrefixedNals(
      injectInBandParameterSets(rawAvc, 'avc', avcC),
      4,
    )!;
    expect(nalsAvc).toEqual([audAvc, spsAvc, ppsAvc, idrAvc]);

    const audHevc = new Uint8Array([35 << 1, 0x01, 0x50]); // type 35
    const vps = new Uint8Array([0x40, 0x01, 0x0c]);
    const spsHevc = new Uint8Array([0x42, 0x01, 0x01]);
    const ppsHevc = new Uint8Array([0x44, 0x01, 0xc0]);
    const idrHevc = new Uint8Array([20 << 1, 0x01, 0x99]);
    const hvcC = new Uint8Array(23 + 3 * (3 + 2 + 3));
    hvcC[21] = 0xff;
    hvcC[22] = 3;
    let off = 23;
    for (const [nalType, data] of [[32, vps], [33, spsHevc], [34, ppsHevc]] as const) {
      hvcC[off++] = nalType & 0x3f;
      hvcC[off++] = 0;
      hvcC[off++] = 1;
      hvcC[off++] = 0;
      hvcC[off++] = data.length;
      hvcC.set(data, off);
      off += data.length;
    }
    const rawHevc = new Uint8Array([...lenPrefix4(audHevc), ...lenPrefix4(idrHevc)]);
    const nalsHevc = iterateLengthPrefixedNals(
      injectInBandParameterSets(rawHevc, 'hevc', hvcC),
      4,
    )!;
    expect(nalsHevc).toEqual([audHevc, vps, spsHevc, ppsHevc, idrHevc]);
  });
});
