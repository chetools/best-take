export interface AvcConfigRecord {
  configurationVersion: number;
  profileIndication: number;
  profileCompatibility: number;
  levelIndication: number;
  lengthSize: number;
  spsList: Uint8Array[];
  ppsList: Uint8Array[];
}

export interface HevcConfigRecord {
  lengthSize: number;
  vpsList: Uint8Array[];
  spsList: Uint8Array[];
  ppsList: Uint8Array[];
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim();
  if (!clean) return new Uint8Array(0);
  const out = new Uint8Array(Math.floor(clean.length / 2));
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export function parseAvcC(description: Uint8Array): AvcConfigRecord | null {
  if (description.byteLength < 7) return null;
  const view = new DataView(description.buffer, description.byteOffset, description.byteLength);
  const configurationVersion = view.getUint8(0);
  const profileIndication = view.getUint8(1);
  const profileCompatibility = view.getUint8(2);
  const levelIndication = view.getUint8(3);
  const lengthSize = (view.getUint8(4) & 0x03) + 1;
  const numSps = view.getUint8(5) & 0x1f;
  let offset = 6;

  const spsList: Uint8Array[] = [];
  for (let i = 0; i < numSps; i++) {
    if (offset + 2 > description.byteLength) return null;
    const len = view.getUint16(offset, false);
    offset += 2;
    if (offset + len > description.byteLength) return null;
    spsList.push(description.slice(offset, offset + len));
    offset += len;
  }

  if (offset >= description.byteLength) return null;
  const numPps = view.getUint8(offset++);
  const ppsList: Uint8Array[] = [];
  for (let i = 0; i < numPps; i++) {
    if (offset + 2 > description.byteLength) return null;
    const len = view.getUint16(offset, false);
    offset += 2;
    if (offset + len > description.byteLength) return null;
    ppsList.push(description.slice(offset, offset + len));
    offset += len;
  }

  return {
    configurationVersion,
    profileIndication,
    profileCompatibility,
    levelIndication,
    lengthSize,
    spsList,
    ppsList,
  };
}

export function parseHvcC(description: Uint8Array): HevcConfigRecord | null {
  if (description.byteLength < 23) return null;
  const view = new DataView(description.buffer, description.byteOffset, description.byteLength);
  const lengthSize = (view.getUint8(21) & 0x03) + 1;
  const numOfArrays = view.getUint8(22);
  let offset = 23;

  const vpsList: Uint8Array[] = [];
  const spsList: Uint8Array[] = [];
  const ppsList: Uint8Array[] = [];

  for (let i = 0; i < numOfArrays; i++) {
    if (offset + 3 > description.byteLength) return null;
    const nalType = view.getUint8(offset) & 0x3f;
    const numNalus = view.getUint16(offset + 1, false);
    offset += 3;
    for (let j = 0; j < numNalus; j++) {
      if (offset + 2 > description.byteLength) return null;
      const len = view.getUint16(offset, false);
      offset += 2;
      if (offset + len > description.byteLength) return null;
      const nalu = description.slice(offset, offset + len);
      offset += len;
      if (nalType === 32) vpsList.push(nalu);
      else if (nalType === 33) spsList.push(nalu);
      else if (nalType === 34) ppsList.push(nalu);
    }
  }

  return { lengthSize, vpsList, spsList, ppsList };
}

function readLength(data: Uint8Array, offset: number, lengthSize: number): number {
  let len = 0;
  for (let i = 0; i < lengthSize; i++) {
    len = (len << 8) | data[offset + i];
  }
  return len >>> 0;
}

function writeLength(data: Uint8Array, offset: number, length: number, lengthSize: number): void {
  for (let i = lengthSize - 1; i >= 0; i--) {
    data[offset + i] = length & 0xff;
    length >>>= 8;
  }
}

export function iterateLengthPrefixedNals(
  packetData: Uint8Array,
  lengthSize = 4,
): Uint8Array[] | null {
  if (lengthSize < 1 || lengthSize > 4 || packetData.byteLength < lengthSize) {
    return null;
  }
  const nals: Uint8Array[] = [];
  let offset = 0;
  while (offset + lengthSize <= packetData.byteLength) {
    const len = readLength(packetData, offset, lengthSize);
    offset += lengthSize;
    if (len === 0 || offset + len > packetData.byteLength) {
      return null;
    }
    nals.push(packetData.subarray(offset, offset + len));
    offset += len;
  }
  return offset === packetData.byteLength ? nals : null;
}

export function isIdrPacket(
  packetData: Uint8Array,
  codec: 'avc' | 'hevc',
  lengthSize = 4,
): boolean {
  const nals = iterateLengthPrefixedNals(packetData, lengthSize);
  if (!nals) return false;
  for (const nal of nals) {
    if (nal.byteLength === 0) continue;
    if (codec === 'avc') {
      const nalType = nal[0] & 0x1f;
      if (nalType === 5) return true;
    } else {
      const nalType = (nal[0] >> 1) & 0x3f;
      if (nalType === 19 || nalType === 20 || nalType === 21) return true;
    }
  }
  return false;
}

/**
 * Prepends SPS/PPS (AVC) or VPS/SPS/PPS (HEVC) from decoderConfig.description
 * in-band before the IDR slice NALs, stripping duplicate parameter set NALs already present
 * so strict decoders (QuickTime, Safari, iOS Photos) cleanly switch configs at splice points.
 */
export function injectInBandParameterSets(
  packetData: Uint8Array,
  codec: 'avc' | 'hevc',
  description: Uint8Array,
  sourceLengthSize?: number,
): Uint8Array {
  let paramNals: Uint8Array[] = [];
  let recordLengthSize = 4;

  if (codec === 'avc') {
    const parsed = parseAvcC(description);
    if (!parsed) return packetData;
    recordLengthSize = parsed.lengthSize;
    paramNals = [...parsed.spsList, ...parsed.ppsList];
  } else {
    const parsed = parseHvcC(description);
    if (!parsed) return packetData;
    recordLengthSize = parsed.lengthSize;
    paramNals = [...parsed.vpsList, ...parsed.spsList, ...parsed.ppsList];
  }

  if (paramNals.length === 0) return packetData;

  const inLengthSize = sourceLengthSize ?? recordLengthSize;
  const parsedNals =
    iterateLengthPrefixedNals(packetData, inLengthSize) ??
    (inLengthSize !== 4 ? iterateLengthPrefixedNals(packetData, 4) : null);
  if (!parsedNals) {
    return packetData;
  }

  const leadingAudNals: Uint8Array[] = [];
  const filteredPayloadNals: Uint8Array[] = [];
  for (const nal of parsedNals) {
    if (nal.byteLength === 0) continue;
    if (codec === 'avc') {
      const nalType = nal[0] & 0x1f;
      if (nalType === 7 || nalType === 8) continue;
      if (nalType === 9 && filteredPayloadNals.length === 0) {
        leadingAudNals.push(nal);
        continue;
      }
    } else {
      const nalType = (nal[0] >> 1) & 0x3f;
      if (nalType === 32 || nalType === 33 || nalType === 34) continue;
      if (nalType === 35 && filteredPayloadNals.length === 0) {
        leadingAudNals.push(nal);
        continue;
      }
    }
    filteredPayloadNals.push(nal);
  }

  const outLengthSize = recordLengthSize;
  const allNals = [...leadingAudNals, ...paramNals, ...filteredPayloadNals];
  let totalBytes = 0;
  for (const nal of allNals) {
    totalBytes += outLengthSize + nal.byteLength;
  }

  const output = new Uint8Array(totalBytes);
  let offset = 0;
  for (const nal of allNals) {
    writeLength(output, offset, nal.byteLength, outLengthSize);
    offset += outLengthSize;
    output.set(nal, offset);
    offset += nal.byteLength;
  }
  return output;
}

/**
 * Converts an `avc1.xxxxxx` codec parameter string to `avc3.xxxxxx` so ISOBMFF muxers
 * signal in-band parameter sets directly on the track sample entry.
 */
export function toInBandCodecString(codecString: string, codec: string): string {
  if (codec === 'avc' && codecString.startsWith('avc1.')) {
    return `avc3.${codecString.slice(5)}`;
  }
  if (codec === 'hevc' && codecString.startsWith('hvc1.')) {
    return `hev1.${codecString.slice(5)}`;
  }
  return codecString;
}
