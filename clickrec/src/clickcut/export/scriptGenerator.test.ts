import { describe, expect, it } from 'vitest';
import { buildSegmentsFromMarkers, DEFAULT_SETTINGS, parseObsTimestamp } from '../core/timeline';
import {
  buildCutlistDocument,
  crc32,
  createUncompressedZip,
  generateMacLinuxScript,
  generateScriptBundle,
  generateWindowsPowerShellScript,
} from './scriptGenerator';
import { StreamInfo, Take } from '../types/project';

function makeTakeForScript(): Take {
  const filename = "2026-12-04 10-00-05 John's Demo.mkv";
  const markers = [
    { id: 'm1', time: 2.0, source: 'auto' as const },
    { id: 'm2', time: 8.0, source: 'auto' as const },
  ];
  const streamInfo: StreamInfo = {
    videoCodec: 'hevc',
    videoCodecString: 'hev1.1.6.L93.B0',
    width: 1920,
    height: 1080,
    fps: 60,
    rotation: 0,
    descriptionHex: '',
    audioCodec: 'aac',
    sampleRate: 48000,
    channels: 2,
    audioTracks: [
      { trackIndex: 0, id: 1, codec: 'aac', sampleRate: 48000, channels: 2, language: null, name: 'Track 1' },
      { trackIndex: 1, id: 2, codec: 'aac', sampleRate: 48000, channels: 2, language: null, name: 'Track 2' },
    ],
  };

  return {
    id: 'take-s1',
    file: new File(['x'], filename, { type: 'video/x-matroska' }),
    filename,
    fileSize: 4096,
    container: 'mkv',
    duration: 12,
    obsTimestamp: parseObsTimestamp(filename),
    lastModified: 1000,
    streamInfo,
    selectedAudioTrackIndex: 1,
    sensitivity: 0.55,
    hpfCutoffHz: 5000,
    clickPaddingSec: 0.25,
    markers,
    segments: buildSegmentsFromMarkers(12, markers, 'bookends'),
    waveformPeaks: new Float32Array(0),
    envelope: null,
    scanStatus: 'ready',
    scanProgress: 1,
  };
}

describe('scriptGenerator & uncompressed ZIP packager', () => {
  it('generates cutlist, safely escaped macOS/Linux & PowerShell scripts, and valid ZIP bundle', () => {
    const take = makeTakeForScript();
    const doc = buildCutlistDocument([take], DEFAULT_SETTINGS, 'final_output.mp4');
    expect(doc.takes).toHaveLength(1);
    expect(doc.takes[0].audioTrackIndex).toBe(1);
    expect(doc.takes[0].keptIntervals).toEqual([{ start: 2.25, end: 7.75 }]);

    const bash = generateMacLinuxScript(doc);
    expect(bash).toContain('#!/usr/bin/env bash');
    expect(bash).toContain('-map "0:a:${audio_idx}?"');
    expect(bash).toContain(`cut_segment '2026-12-04 10-00-05 John'"'"'s Demo.mkv' 2.2500 7.7500 1`);

    const ps1 = generateWindowsPowerShellScript(doc);
    expect(ps1).toContain(`'2026-12-04 10-00-05 John''s Demo.mkv'`);
    expect(ps1).toContain('ffmpeg');

    // Standard CRC-32 test vector for "123456789" === 0xCBF43926
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);

    const bundle = generateScriptBundle([take], DEFAULT_SETTINGS, 'final_output.mp4');
    expect(bundle.zipBytes[0]).toBe(0x50); // 'P'
    expect(bundle.zipBytes[1]).toBe(0x4b); // 'K'
    expect(bundle.zipBytes[2]).toBe(0x03);
    expect(bundle.zipBytes[3]).toBe(0x04);

    // Check EOCD record at the tail (last 22 bytes)
    const eocdOffset = bundle.zipBytes.byteLength - 22;
    const view = new DataView(bundle.zipBytes.buffer, bundle.zipBytes.byteOffset, bundle.zipBytes.byteLength);
    expect(view.getUint32(eocdOffset, true)).toBe(0x06054b50);
    expect(view.getUint16(eocdOffset + 10, true)).toBe(3);

    const singleZip = createUncompressedZip([{ name: 'hello.txt', content: 'hello' }]);
    expect(singleZip.byteLength).toBeGreaterThan(22 + 30 + 46);
  });
});
