const CONTAINER_BOXES = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl']);

function readAscii4(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset],
    bytes[offset + 1],
    bytes[offset + 2],
    bytes[offset + 3],
  );
}

function writeAscii4(bytes: Uint8Array, offset: number, fourcc: string): void {
  bytes[offset] = fourcc.charCodeAt(0) & 0xff;
  bytes[offset + 1] = fourcc.charCodeAt(1) & 0xff;
  bytes[offset + 2] = fourcc.charCodeAt(2) & 0xff;
  bytes[offset + 3] = fourcc.charCodeAt(3) & 0xff;
}

function patchSampleEntriesInStsd(
  bytes: Uint8Array,
  payloadStart: number,
  payloadEnd: number,
  from: string,
  to: string,
): boolean {
  // stsd is a FullBox: 4 bytes version/flags + 4 bytes entry_count
  if (payloadStart + 8 > payloadEnd) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const entryCount = view.getUint32(payloadStart + 4, false);
  let offset = payloadStart + 8;
  let patched = false;

  for (let i = 0; i < entryCount && offset + 8 <= payloadEnd; i++) {
    const size = view.getUint32(offset, false);
    if (size < 8 || offset + size > payloadEnd) break;
    const entryType = readAscii4(bytes, offset + 4);
    if (entryType === from) {
      writeAscii4(bytes, offset + 4, to);
      patched = true;
    }
    offset += size;
  }
  return patched;
}

function walkAndPatchBoxes(
  bytes: Uint8Array,
  start: number,
  end: number,
  from: string,
  to: string,
): boolean {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = start;
  let patched = false;

  while (offset + 8 <= end) {
    const size32 = view.getUint32(offset, false);
    const boxType = readAscii4(bytes, offset + 4);
    let headerSize = 8;
    let boxSize = size32;

    if (size32 === 1) {
      if (offset + 16 > end) break;
      const hi = view.getUint32(offset + 8, false);
      const lo = view.getUint32(offset + 12, false);
      boxSize = hi * 2 ** 32 + lo;
      headerSize = 16;
    } else if (size32 === 0) {
      boxSize = end - offset;
    }

    if (boxSize < headerSize || offset + boxSize > end) {
      break;
    }

    const payloadStart = offset + headerSize;
    const boxEnd = offset + boxSize;

    if (boxType === 'stsd') {
      if (patchSampleEntriesInStsd(bytes, payloadStart, boxEnd, from, to)) {
        patched = true;
      }
    } else if (CONTAINER_BOXES.has(boxType)) {
      if (walkAndPatchBoxes(bytes, payloadStart, boxEnd, from, to)) {
        patched = true;
      }
    }

    offset = boxEnd;
  }

  return patched;
}

/**
 * Walks ISOBMFF boxes in-place (`moov -> trak -> mdia -> minf -> stbl -> stsd`)
 * to rewrite sample entry FourCC (`avc1` -> `avc3` or `hvc1` -> `hev1`) without
 * altering box byte sizes or chunk offsets (`stco`/`co64`).
 */
export function patchVideoSampleEntryFourCC(
  bufferOrMoov: Uint8Array,
  from: 'avc1' | 'hvc1',
  to: 'avc3' | 'hev1',
): boolean {
  if (bufferOrMoov.byteLength < 16) return false;
  return walkAndPatchBoxes(bufferOrMoov, 0, bufferOrMoov.byteLength, from, to);
}

export interface StreamWriteChunk {
  type: 'write';
  data: Uint8Array<ArrayBuffer>;
  position: number;
}

export interface CapturedMoovBox {
  data: Uint8Array | null;
  position: number;
}

export interface PatchSpec {
  from: 'avc1' | 'hvc1';
  to: 'avc3' | 'hev1';
}

/**
 * Wraps a FileSystemWritableFileStream (or seek-capable WritableStream) so that
 * when Mediabunny finishes writing `moov`, we can patch its `stsd` sample entry
 * FourCC in-place before closing/committing the file to disk.
 */
export function createPatchingWritableStream(
  targetWritable: FileSystemWritableFileStream,
  capturedMoov: CapturedMoovBox,
  patchSpec: PatchSpec | null,
): WritableStream<StreamWriteChunk> {
  const innerWriter = targetWritable.getWriter();
  return new WritableStream<StreamWriteChunk>({
    async write(chunk) {
      await innerWriter.write({
        type: 'write',
        position: chunk.position,
        data: chunk.data,
      });
    },
    async close() {
      if (patchSpec && capturedMoov.data) {
        const patched = new Uint8Array(capturedMoov.data);
        if (patchVideoSampleEntryFourCC(patched, patchSpec.from, patchSpec.to)) {
          await innerWriter.write({
            type: 'write',
            position: capturedMoov.position,
            data: patched,
          });
        }
      }
      await innerWriter.close();
    },
    async abort(reason) {
      await innerWriter.abort(reason);
    },
  });
}
