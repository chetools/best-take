import QRCode from 'qrcode';
import { describe, expect, it, vi } from 'vitest';
import {
  buildPhoneConnectUrl,
  CR0_PREFIX,
  CR1_PREFIX,
  decodeSdpPayload,
  encodeSdpPayload,
  generateQrDataUrl,
  parsePhoneConnectUrl,
  scanQrFromImageData,
} from './qrCodec';
import { parsePhoneStatusPacket } from './signaling';

const SAMPLE_OFFER_SDP = [
  'v=0',
  'o=- 5243198712345678901 2 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'a=group:BUNDLE 0 1 2',
  'a=extmap-allow-mixed',
  'a=msid-semantic: WMS',
  'm=video 9 UDP/TLS/RTP/SAVPF 96 97 98 99 100 101 102',
  'c=IN IP4 0.0.0.0',
  'a=rtcp:9 IN IP4 0.0.0.0',
  'a=candidate:2039485712 1 udp 2122260223 192.168.1.42 54321 typ host generation 0 ufrag abcd network-id 1',
  'a=candidate:3094857123 1 udp 1686052607 203.0.113.10 54321 typ srflx raddr 192.168.1.42 rport 54321 generation 0 ufrag abcd network-id 1',
  'a=ice-ufrag:abcd',
  'a=ice-pwd:supersecreticepassword1234567890',
  'a=ice-options:trickle',
  'a=fingerprint:sha-256 AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99',
  'a=setup:actpass',
  'a=mid:0',
  'a=recvonly',
  'a=rtcp-mux',
  'a=rtcp-rsize',
  'a=rtpmap:96 VP8/90000',
  'a=rtpmap:97 rtx/90000',
  'a=fmtp:97 apt=96',
  'a=rtpmap:98 VP9/90000',
  'a=rtpmap:99 rtx/90000',
  'a=fmtp:99 apt=98',
  'a=rtpmap:100 H264/90000',
  'a=fmtp:100 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42001f',
  'a=rtpmap:101 rtx/90000',
  'a=fmtp:101 apt=100',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111 103 104',
  'c=IN IP4 0.0.0.0',
  'a=rtcp:9 IN IP4 0.0.0.0',
  'a=ice-ufrag:abcd',
  'a=ice-pwd:supersecreticepassword1234567890',
  'a=fingerprint:sha-256 AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99',
  'a=setup:actpass',
  'a=mid:1',
  'a=recvonly',
  'a=rtcp-mux',
  'a=rtpmap:111 opus/48000/2',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
  'c=IN IP4 0.0.0.0',
  'a=ice-ufrag:abcd',
  'a=ice-pwd:supersecreticepassword1234567890',
  'a=fingerprint:sha-256 AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99',
  'a=setup:actpass',
  'a=mid:2',
  'a=sctp-port:5000',
  '',
].join('\r\n');

const SAMPLE_ANSWER_SDP = SAMPLE_OFFER_SDP.replace(/a=recvonly/g, 'a=sendonly').replace(
  /a=setup:actpass/g,
  'a=setup:active',
);

function encodeRawCr0(jsonString: string): string {
  const b64url = Buffer.from(jsonString, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
  return `${CR0_PREFIX}${b64url}`;
}

describe('encodeSdpPayload / decodeSdpPayload (CR1: deflate-raw + CR0: fallback)', () => {
  it('round-trips realistic offer and answer SDPs with CR1: deflate-raw + base64url', async () => {
    const encodedOffer = await encodeSdpPayload('offer', SAMPLE_OFFER_SDP);
    expect(encodedOffer.startsWith(CR1_PREFIX)).toBe(true);
    expect(encodedOffer.slice(CR1_PREFIX.length)).toMatch(/^[A-Za-z0-9_-]+$/);

    const decodedOffer = await decodeSdpPayload(`  ${encodedOffer}\n`);
    expect(decodedOffer).toEqual({ type: 'offer', sdp: SAMPLE_OFFER_SDP });

    const encodedAnswer = await encodeSdpPayload('answer', SAMPLE_ANSWER_SDP);
    expect(encodedAnswer.startsWith(CR1_PREFIX)).toBe(true);
    const decodedAnswer = await decodeSdpPayload(encodedAnswer);
    expect(decodedAnswer).toEqual({ type: 'answer', sdp: SAMPLE_ANSWER_SDP });
  });

  it('achieves meaningful compression size reduction on realistic multi-line WebRTC SDP', async () => {
    const compressed = await encodeSdpPayload('offer', SAMPLE_OFFER_SDP);

    const originalCompressionStream = globalThis.CompressionStream;
    let uncompressed: string;
    try {
      (globalThis as unknown as { CompressionStream: unknown }).CompressionStream = undefined;
      uncompressed = await encodeSdpPayload('offer', SAMPLE_OFFER_SDP);
    } finally {
      (globalThis as unknown as { CompressionStream: unknown }).CompressionStream =
        originalCompressionStream;
    }

    expect(compressed.startsWith(CR1_PREFIX)).toBe(true);
    expect(uncompressed.startsWith(CR0_PREFIX)).toBe(true);
    // Realistic WebRTC SDP has heavy repetition (ICE, fingerprints, rtpmaps) and compresses well.
    expect(compressed.length).toBeLessThan(uncompressed.length * 0.65);
    expect(compressed.length).toBeLessThan(SAMPLE_OFFER_SDP.length);
  });

  it('falls back to CR0: uncompressed encoding when CompressionStream is unavailable', async () => {
    const originalCompressionStream = globalThis.CompressionStream;
    const originalDecompressionStream = globalThis.DecompressionStream;

    try {
      (globalThis as unknown as { CompressionStream: unknown }).CompressionStream = undefined;
      (globalThis as unknown as { DecompressionStream: unknown }).DecompressionStream = undefined;

      const encoded = await encodeSdpPayload('answer', SAMPLE_ANSWER_SDP);
      expect(encoded.startsWith(CR0_PREFIX)).toBe(true);
      expect(encoded.slice(CR0_PREFIX.length)).toMatch(/^[A-Za-z0-9_-]+$/);

      const decoded = await decodeSdpPayload(encoded);
      expect(decoded).toEqual({ type: 'answer', sdp: SAMPLE_ANSWER_SDP });
    } finally {
      (globalThis as unknown as { CompressionStream: unknown }).CompressionStream =
        originalCompressionStream;
      (globalThis as unknown as { DecompressionStream: unknown }).DecompressionStream =
        originalDecompressionStream;
    }
  });

  it('rejects CR1: decoding cleanly when DecompressionStream is unavailable', async () => {
    const encoded = await encodeSdpPayload('offer', SAMPLE_OFFER_SDP);
    const originalDecompressionStream = globalThis.DecompressionStream;

    try {
      (globalThis as unknown as { DecompressionStream: unknown }).DecompressionStream = undefined;
      await expect(decodeSdpPayload(encoded)).rejects.toThrow(/DecompressionStream/i);
    } finally {
      (globalThis as unknown as { DecompressionStream: unknown }).DecompressionStream =
        originalDecompressionStream;
    }
  });

  it('strictly rejects empty, unknown-prefix, corrupt, and schema-invalid payloads', async () => {
    await expect(encodeSdpPayload('offer', '')).rejects.toThrow();
    await expect(encodeSdpPayload('offer', '   \n\t ')).rejects.toThrow();
    await expect(
      encodeSdpPayload('invalid' as unknown as 'offer', SAMPLE_OFFER_SDP),
    ).rejects.toThrow();

    await expect(decodeSdpPayload('')).rejects.toThrow(/empty/i);
    await expect(decodeSdpPayload('   ')).rejects.toThrow(/empty/i);
    await expect(decodeSdpPayload('CR2:abc123')).rejects.toThrow(/prefix/i);
    await expect(decodeSdpPayload('random-text')).rejects.toThrow(/prefix/i);
    await expect(decodeSdpPayload('CR1:')).rejects.toThrow(/base64url/i);
    await expect(decodeSdpPayload('CR0:')).rejects.toThrow(/base64url/i);
    await expect(decodeSdpPayload('CR0:invalid+chars/here=')).rejects.toThrow(/base64url/i);
    await expect(decodeSdpPayload('CR0:A')).rejects.toThrow(/base64url/i);

    // Corrupt deflate stream inside valid base64url
    await expect(decodeSdpPayload('CR1:AAAAAAAAAAAAAAAAAAAA')).rejects.toThrow(/decompress/i);

    // Valid CR0 base64url wrapping malformed JSON or invalid schema
    await expect(decodeSdpPayload(encodeRawCr0('not-json'))).rejects.toThrow(/JSON/i);
    await expect(decodeSdpPayload(encodeRawCr0('["array"]'))).rejects.toThrow(/object/i);
    await expect(decodeSdpPayload(encodeRawCr0(JSON.stringify({ t: 'x', s: 'v=0' })))).rejects.toThrow(
      /type/i,
    );
    await expect(decodeSdpPayload(encodeRawCr0(JSON.stringify({ t: 'o', s: '' })))).rejects.toThrow(
      /SDP/i,
    );
    await expect(decodeSdpPayload(encodeRawCr0(JSON.stringify({ t: 'o', s: 42 })))).rejects.toThrow(
      /SDP/i,
    );
  });
});

describe('buildPhoneConnectUrl & parsePhoneConnectUrl', () => {
  it('builds the full phone connect URL: ?mode=phone&peer=<id> for QR auto-connect', () => {
    const built = buildPhoneConnectUrl(
      'https://chetools.github.io/antigravity/clickrec/',
      'host-peer-123',
    );
    const parsedUrl = new URL(built);
    expect(parsedUrl.origin).toBe('https://chetools.github.io');
    expect(parsedUrl.pathname).toBe('/antigravity/clickrec/');
    expect(parsedUrl.searchParams.get('mode')).toBe('phone');
    expect(parsedUrl.searchParams.get('peer')).toBe('host-peer-123');
    expect([...parsedUrl.searchParams.keys()]).toEqual(['mode', 'peer']);

    expect(parsePhoneConnectUrl(built)).toEqual({
      isPhoneMode: true,
      peerId: 'host-peer-123',
    });
  });

  it('rejects an empty peer id', () => {
    expect(() =>
      buildPhoneConnectUrl('https://chetools.github.io/antigravity/clickrec/', '  '),
    ).toThrow(/non-empty/);
  });

  it('replaces stale peer params and strips stale custom-server params when none is given', () => {
    const built = buildPhoneConnectUrl(
      'https://chetools.github.io/antigravity/clickrec/?peer=old-id&ph=old.host&pp=9000&ppath=/sig&ps=0',
      'new-id',
    );
    const parsedUrl = new URL(built);
    expect([...parsedUrl.searchParams.keys()].sort()).toEqual(['mode', 'peer']);
    expect(parsePhoneConnectUrl(built)).toEqual({
      isPhoneMode: true,
      peerId: 'new-id',
    });
  });

  it('carries a custom PeerServer in the ph/pp/ppath/ps params when one is given', () => {
    const built = buildPhoneConnectUrl(
      'https://chetools.github.io/antigravity/clickrec/',
      'host-peer-123',
      { host: 'peer.school.edu', port: 9000, path: '/signal', secure: true },
    );
    expect(parsePhoneConnectUrl(built)).toEqual({
      isPhoneMode: true,
      peerId: 'host-peer-123',
      customServer: {
        host: 'peer.school.edu',
        port: 9000,
        path: '/signal',
        secure: true,
      },
    });
  });

  it('still parses legacy links that carry a peer parameter and custom server', () => {
    expect(
      parsePhoneConnectUrl(
        'https://chetools.github.io/antigravity/clickrec/?mode=phone&peer=clickrec-483916&ph=peer.school.edu&pp=9000&ppath=/signal&ps=1',
      ),
    ).toEqual({
      isPhoneMode: true,
      peerId: 'clickrec-483916',
      customServer: {
        host: 'peer.school.edu',
        port: 9000,
        path: '/signal',
        secure: true,
      },
    });
  });

  it('parses bare search strings and non-phone routes safely', () => {
    expect(parsePhoneConnectUrl('?mode=phone&peer=abc&ph=10.0.0.5&ps=0')).toEqual({
      isPhoneMode: true,
      peerId: 'abc',
      customServer: {
        host: '10.0.0.5',
        secure: false,
      },
    });

    expect(parsePhoneConnectUrl('?mode=studio')).toEqual({
      isPhoneMode: false,
      peerId: null,
    });
  });

  it('parses relative URLs containing a pathname and query string cleanly', () => {
    expect(parsePhoneConnectUrl('/antigravity/clickrec/?mode=phone&peer=abc')).toEqual({
      isPhoneMode: true,
      peerId: 'abc',
    });

    expect(
      parsePhoneConnectUrl(
        '/antigravity/clickrec/?mode=phone&peer=room-9&ph=peer.local&pp=9000&ppath=/sig&ps=1#tally',
      ),
    ).toEqual({
      isPhoneMode: true,
      peerId: 'room-9',
      customServer: {
        host: 'peer.local',
        port: 9000,
        path: '/sig',
        secure: true,
      },
    });

    expect(parsePhoneConnectUrl('/antigravity/clickrec/')).toEqual({
      isPhoneMode: false,
      peerId: null,
    });
  });

  it('ignores query-like strings inside hash fragments, rejects malformed scheme URLs and bare pathnames, and preserves bare query strings with path values', () => {
    // Hash preceding '?' in a relative URL must match equivalent full URL parsing.
    expect(
      parsePhoneConnectUrl('/antigravity/clickrec/#frag?mode=phone&peer=abc'),
    ).toEqual({
      isPhoneMode: false,
      peerId: null,
    });
    expect(
      parsePhoneConnectUrl('https://chetools.github.io/antigravity/clickrec/#frag?mode=phone&peer=abc'),
    ).toEqual({
      isPhoneMode: false,
      peerId: null,
    });
    expect(parsePhoneConnectUrl('#mode=phone&peer=abc')).toEqual({
      isPhoneMode: false,
      peerId: null,
    });

    // Malformed scheme-prefixed URLs must not throw uncaught TypeError.
    expect(() => parsePhoneConnectUrl('https://[::1')).not.toThrow();
    expect(parsePhoneConnectUrl('https://[::1')).toEqual({
      isPhoneMode: false,
      peerId: null,
    });

    // Bare pathnames containing '&' without '?' must not be parsed as query params.
    expect(parsePhoneConnectUrl('/antigravity/clickrec/foo&peer=abc&mode=phone')).toEqual({
      isPhoneMode: false,
      peerId: null,
    });
    expect(parsePhoneConnectUrl('antigravity/clickrec/foo&peer=abc&mode=phone')).toEqual({
      isPhoneMode: false,
      peerId: null,
    });

    // Bare query strings with '/' inside parameter values (e.g. ppath=/custom) must still parse.
    expect(
      parsePhoneConnectUrl('mode=phone&peer=abc&ph=example.com&ppath=/custom'),
    ).toEqual({
      isPhoneMode: true,
      peerId: 'abc',
      customServer: {
        host: 'example.com',
        path: '/custom',
      },
    });
  });
});

describe('generateQrDataUrl & scanQrFromImageData', () => {
  it('generates a PNG data URL for QR payloads', async () => {
    const dataUrl = await generateQrDataUrl('https://chetools.github.io/antigravity/clickrec/?mode=phone&peer=abc');
    expect(dataUrl.startsWith('data:image/png;base64,')).toBe(true);
    expect(dataUrl.length).toBeGreaterThan(100);
  });

  it('uses native BarcodeDetector when available and falls back to jsQR on error or absence', async () => {
    const blankImage = {
      data: new Uint8ClampedArray(64 * 64 * 4).fill(255),
      width: 64,
      height: 64,
      colorSpace: 'srgb',
    } as unknown as ImageData;

    // 1. Without BarcodeDetector -> falls back cleanly to jsQR (null on blank image)
    const originalDetector = (globalThis as unknown as { BarcodeDetector?: unknown })
      .BarcodeDetector;
    try {
      (globalThis as unknown as { BarcodeDetector?: unknown }).BarcodeDetector = undefined;
      expect(await scanQrFromImageData(blankImage)).toBeNull();

      // 2. With working BarcodeDetector -> returns native rawValue
      const detectSuccess = vi.fn().mockResolvedValue([{ rawValue: 'CR1:mockpayload' }]);
      (globalThis as unknown as { BarcodeDetector?: unknown }).BarcodeDetector = class {
        detect = detectSuccess;
      };
      expect(await scanQrFromImageData(blankImage)).toBe('CR1:mockpayload');
      expect(detectSuccess).toHaveBeenCalledTimes(1);

      // 3. With failing BarcodeDetector -> catches and falls back cleanly to jsQR
      const detectThrow = vi.fn().mockRejectedValue(new Error('Unsupported ImageData'));
      (globalThis as unknown as { BarcodeDetector?: unknown }).BarcodeDetector = class {
        detect = detectThrow;
      };
      expect(await scanQrFromImageData(blankImage)).toBeNull();
      expect(detectThrow).toHaveBeenCalledTimes(1);
    } finally {
      (globalThis as unknown as { BarcodeDetector?: unknown }).BarcodeDetector = originalDetector;
    }
  });

  it('decodes a real QR code matrix via jsQR fallback and round-trips CR1: SDP payload', async () => {
    const encodedOffer = await encodeSdpPayload('offer', SAMPLE_OFFER_SDP);
    const qr = QRCode.create(encodedOffer, { errorCorrectionLevel: 'M' });
    const moduleCount = qr.modules.size;
    const quietZone = 4;
    const scale = 4;
    const imgSize = (moduleCount + quietZone * 2) * scale;
    const rgba = new Uint8ClampedArray(imgSize * imgSize * 4).fill(255);

    for (let row = 0; row < moduleCount; row += 1) {
      for (let col = 0; col < moduleCount; col += 1) {
        if (!qr.modules.get(row, col)) continue;
        for (let dy = 0; dy < scale; dy += 1) {
          for (let dx = 0; dx < scale; dx += 1) {
            const x = (col + quietZone) * scale + dx;
            const y = (row + quietZone) * scale + dy;
            const offset = (y * imgSize + x) * 4;
            rgba[offset] = 0;
            rgba[offset + 1] = 0;
            rgba[offset + 2] = 0;
            rgba[offset + 3] = 255;
          }
        }
      }
    }

    const fakeImageData = {
      data: rgba,
      width: imgSize,
      height: imgSize,
      colorSpace: 'srgb',
    } as unknown as ImageData;

    const originalDetector = (globalThis as unknown as { BarcodeDetector?: unknown })
      .BarcodeDetector;
    try {
      (globalThis as unknown as { BarcodeDetector?: unknown }).BarcodeDetector = undefined;
      const scanned = await scanQrFromImageData(fakeImageData);
      expect(scanned).toBe(encodedOffer);
      const decoded = await decodeSdpPayload(scanned!);
      expect(decoded).toEqual({ type: 'offer', sdp: SAMPLE_OFFER_SDP });
    } finally {
      (globalThis as unknown as { BarcodeDetector?: unknown }).BarcodeDetector = originalDetector;
    }
  });
});

describe('parsePhoneStatusPacket', () => {
  it('accepts valid JSON string and object packets and rejects malformed inputs', () => {
    const valid = {
      type: 'status',
      recording: true,
      armed: true,
      mode: 'monitoring',
      elapsedMs: 12345,
      clipNumber: 3,
      markerCount: 0,
      timestamp: 1730000000000,
    } as const;

    expect(parsePhoneStatusPacket(valid)).toEqual(valid);
    expect(parsePhoneStatusPacket(JSON.stringify(valid))).toEqual(valid);
    expect(parsePhoneStatusPacket('{bad json')).toBeNull();
    expect(parsePhoneStatusPacket({ ...valid, type: 'other' })).toBeNull();
    expect(parsePhoneStatusPacket({ ...valid, mode: 'unknown' })).toBeNull();
    expect(parsePhoneStatusPacket({ ...valid, elapsedMs: Number.NaN })).toBeNull();
  });
});
