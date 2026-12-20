import QRCode from 'qrcode';
import type {
  CustomPeerServerConfig,
  SdpPayload,
  SdpPayloadType,
} from '../types/clickrec';

const MAX_DECOMPRESSED_BYTES = 64 * 1024;

export type PeerServerConfig = CustomPeerServerConfig;

export const CR1_PREFIX = 'CR1:';
export const CR0_PREFIX = 'CR0:';

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const CHUNK_SIZE = 0x8000;

interface BarcodeDetectorLike {
  detect(source: ImageBitmapSource): Promise<Array<{ rawValue?: string }>>;
}

interface BarcodeDetectorConstructor {
  new (options?: { formats?: string[] }): BarcodeDetectorLike;
}

interface CompactSdpEnvelope {
  t: 'o' | 'a';
  s: string;
}

export interface ParsedPhoneConnectUrl {
  isPhoneMode: boolean;
  peerId: string | null;
  customServer?: CustomPeerServerConfig;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    const chunk = bytes.subarray(i, Math.min(i + CHUNK_SIZE, bytes.length));
    let part = '';
    for (let j = 0; j < chunk.length; j += 1) {
      part += String.fromCharCode(chunk[j]);
    }
    binary += part;
  }

  return btoa(binary)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function base64UrlToBytes(encoded: string): Uint8Array<ArrayBuffer> {
  if (!encoded || encoded.length % 4 === 1 || !BASE64URL_PATTERN.test(encoded)) {
    throw new Error('Invalid base64url characters in SDP payload.');
  }

  const standard = encoded.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (standard.length % 4)) % 4;
  const padded = standard + '='.repeat(padLen);

  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    throw new Error('Corrupt base64url data in SDP payload.');
  }

  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

async function readAllBytes(
  readable: ReadableStream<Uint8Array<ArrayBuffer>>,
  maxBytes = MAX_DECOMPRESSED_BYTES,
): Promise<Uint8Array<ArrayBuffer>> {
  const reader = readable.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let totalLength = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalLength += value.byteLength;
        if (totalLength > maxBytes) {
          await reader.cancel('SDP payload exceeds maximum size').catch(() => {});
          throw new Error('Decompressed SDP payload exceeds maximum allowed size.');
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }

  const result = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

async function compressDeflateRaw(
  bytes: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
  const cs = new CompressionStream('deflate-raw');
  const writer = cs.writable.getWriter();
  const writePromise = (async () => {
    try {
      await writer.write(bytes);
      await writer.close();
    } finally {
      writer.releaseLock();
    }
  })();
  const readPromise = readAllBytes(cs.readable);
  const [, compressed] = await Promise.all([writePromise, readPromise]);
  return compressed;
}

async function decompressDeflateRaw(
  bytes: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
  const ds = new DecompressionStream('deflate-raw');
  const writer = ds.writable.getWriter();
  const writePromise = (async () => {
    try {
      await writer.write(bytes);
      await writer.close();
    } finally {
      writer.releaseLock();
    }
  })();
  const readPromise = readAllBytes(ds.readable, MAX_DECOMPRESSED_BYTES);
  const [, decompressed] = await Promise.all([writePromise, readPromise]);
  return decompressed;
}

/**
 * Encodes a WebRTC SDP offer/answer into a compact QR-friendly string.
 * Uses `CR1:` (`deflate-raw` + base64url) when CompressionStream is available,
 * falling back to uncompressed `CR0:` (UTF-8 + base64url) otherwise.
 */
export async function encodeSdpPayload(
  type: SdpPayloadType,
  sdp: string,
): Promise<string> {
  if (type !== 'offer' && type !== 'answer') {
    throw new Error(`Invalid SDP payload type: ${String(type)}`);
  }
  if (typeof sdp !== 'string' || sdp.trim().length === 0) {
    throw new Error('Cannot encode an empty SDP string.');
  }

  const envelope: CompactSdpEnvelope = {
    t: type === 'offer' ? 'o' : 'a',
    s: sdp,
  };
  const utf8Bytes = new TextEncoder().encode(JSON.stringify(envelope));

  if (typeof CompressionStream === 'function') {
    try {
      const compressed = await compressDeflateRaw(utf8Bytes);
      return `${CR1_PREFIX}${bytesToBase64Url(compressed)}`;
    } catch {
      // Fall back to uncompressed CR0: if deflate-raw is unsupported in this runtime.
    }
  }

  return `${CR0_PREFIX}${bytesToBase64Url(utf8Bytes)}`;
}

/**
 * Decodes a `CR1:` or `CR0:` SDP QR string back into `{ type, sdp }`.
 */
export async function decodeSdpPayload(encoded: string): Promise<SdpPayload> {
  if (typeof encoded !== 'string') {
    throw new Error('SDP payload must be a string.');
  }

  const trimmed = encoded.trim();
  if (!trimmed) {
    throw new Error('SDP payload is empty.');
  }

  let jsonBytes: Uint8Array<ArrayBuffer>;
  if (trimmed.startsWith(CR1_PREFIX)) {
    const body = trimmed.slice(CR1_PREFIX.length);
    const compressed = base64UrlToBytes(body);
    if (typeof DecompressionStream !== 'function') {
      throw new Error(
        'Cannot decode CR1: payload because DecompressionStream is unavailable in this browser.',
      );
    }
    try {
      jsonBytes = await decompressDeflateRaw(compressed);
    } catch {
      throw new Error('Failed to decompress CR1: SDP payload (corrupt deflate stream).');
    }
  } else if (trimmed.startsWith(CR0_PREFIX)) {
    const body = trimmed.slice(CR0_PREFIX.length);
    jsonBytes = base64UrlToBytes(body);
  } else {
    throw new Error(
      `Unsupported SDP QR payload prefix. Expected "${CR1_PREFIX}" or "${CR0_PREFIX}".`,
    );
  }

  let parsed: unknown;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(jsonBytes);
    parsed = JSON.parse(text);
  } catch {
    throw new Error('Decoded SDP payload is not valid JSON.');
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Decoded SDP payload must be a JSON object.');
  }

  const record = parsed as Record<string, unknown>;
  let type: SdpPayloadType;
  if (record.t === 'o' || record.t === 'offer') {
    type = 'offer';
  } else if (record.t === 'a' || record.t === 'answer') {
    type = 'answer';
  } else {
    throw new Error('Decoded SDP payload has an invalid type field.');
  }

  if (typeof record.s !== 'string' || record.s.trim().length === 0) {
    throw new Error('Decoded SDP payload is missing a non-empty SDP string.');
  }

  return { type, sdp: record.s };
}

/**
 * Builds the full phone connect URL encoded into the desktop QR code:
 * the app URL with `?mode=phone&peer=<host PeerJS id>`, so scanning the
 * QR opens the phone page and auto-connects to the host. When a custom
 * PeerServer is supplied it is carried in the ph/pp/ppath/ps params;
 * otherwise any stale params on the base URL are stripped.
 */
export function buildPhoneConnectUrl(
  baseUrl: string,
  peerId: string,
  customServer?: CustomPeerServerConfig,
): string {
  const cleanPeerId = peerId.trim();
  if (!cleanPeerId) {
    throw new Error('Peer ID must be a non-empty string.');
  }

  const url = new URL(baseUrl);
  url.search = '';
  url.hash = '';
  url.searchParams.set('mode', 'phone');
  url.searchParams.set('peer', cleanPeerId);

  if (customServer?.host && customServer.host.trim().length > 0) {
    url.searchParams.set('ph', customServer.host.trim());
    if (customServer.port !== undefined && Number.isFinite(customServer.port)) {
      url.searchParams.set('pp', String(customServer.port));
    }
    if (customServer.path && customServer.path.trim().length > 0) {
      url.searchParams.set('ppath', customServer.path.trim());
    }
    if (customServer.secure !== undefined) {
      url.searchParams.set('ps', customServer.secure ? '1' : '0');
    }
  }

  return url.toString();
}

/**
 * Parses phone mode query parameters from a full URL, relative path+query, or search string.
 */
export function parsePhoneConnectUrl(urlOrSearch: string): ParsedPhoneConnectUrl {
  const trimmed = urlOrSearch.trim();
  if (!trimmed) {
    return { isPhoneMode: false, peerId: null };
  }

  let params: URLSearchParams;
  if (/^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(trimmed)) {
    try {
      params = new URL(trimmed).searchParams;
    } catch {
      return { isPhoneMode: false, peerId: null };
    }
  } else {
    const hashIdx = trimmed.indexOf('#');
    const withoutHash = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
    const queryStart = withoutHash.indexOf('?');
    if (queryStart >= 0) {
      params = new URLSearchParams(withoutHash.slice(queryStart + 1));
    } else {
      const slashIdx = withoutHash.indexOf('/');
      const eqIdx = withoutHash.indexOf('=');
      if (
        !withoutHash ||
        withoutHash.startsWith('/') ||
        (slashIdx >= 0 && (eqIdx < 0 || slashIdx < eqIdx))
      ) {
        return { isPhoneMode: false, peerId: null };
      }
      params = new URLSearchParams(withoutHash);
    }
  }

  const isPhoneMode = params.get('mode') === 'phone';
  const rawPeer = params.get('peer')?.trim() ?? '';
  const peerId = rawPeer.length > 0 ? rawPeer : null;

  const host = params.get('ph')?.trim() ?? '';
  if (!host) {
    return { isPhoneMode, peerId };
  }

  const customServer: CustomPeerServerConfig = { host };
  const rawPort = params.get('pp');
  if (rawPort !== null && rawPort.trim().length > 0) {
    const parsedPort = Number(rawPort);
    if (Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535) {
      customServer.port = parsedPort;
    }
  }
  const path = params.get('ppath')?.trim();
  if (path) {
    customServer.path = path;
  }
  const rawSecure = params.get('ps');
  if (rawSecure === '1' || rawSecure === 'true') {
    customServer.secure = true;
  } else if (rawSecure === '0' || rawSecure === 'false') {
    customServer.secure = false;
  }

  return { isPhoneMode, peerId, customServer };
}

/**
 * Renders a QR code PNG data URL for any text payload.
 */
export async function generateQrDataUrl(
  text: string,
  options?: { width?: number; margin?: number; errorCorrectionLevel?: 'L' | 'M' | 'Q' | 'H' },
): Promise<string> {
  return QRCode.toDataURL(text, {
    width: options?.width ?? 280,
    margin: options?.margin ?? 2,
    errorCorrectionLevel: options?.errorCorrectionLevel ?? 'M',
  });
}

/**
 * Scans a QR code from canvas ImageData using native BarcodeDetector when
 * available, falling back cleanly to dynamically loaded jsQR.
 */
export async function scanQrFromImageData(imageData: ImageData): Promise<string | null> {
  const DetectorCtor = (
    globalThis as unknown as { BarcodeDetector?: BarcodeDetectorConstructor }
  ).BarcodeDetector;

  if (typeof DetectorCtor === 'function') {
    try {
      const detector = new DetectorCtor({ formats: ['qr_code'] });
      const results = await detector.detect(imageData);
      for (const item of results) {
        if (typeof item.rawValue === 'string' && item.rawValue.length > 0) {
          return item.rawValue;
        }
      }
    } catch {
      // Fall through to jsQR if BarcodeDetector fails or is unsupported for ImageData.
    }
  }

  const { default: jsQR } = await import('jsqr');
  const decoded = jsQR(imageData.data, imageData.width, imageData.height, {
    inversionAttempts: 'attemptBoth',
  });
  return decoded?.data ?? null;
}
