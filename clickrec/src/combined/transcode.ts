/**
 * Closing a take: converting its WebM intermediate to the MP4 for
 * YouTube at the export preset (up to 1080p, constant 30 fps), in the
 * browser, with mediabunny — the same library the standalone ClickCut
 * fork's export worker is built on. Conversion re-encodes only where
 * the source does not already meet the preset (a 60 fps or oversized
 * source is down-converted; the frame-rate option resamples to a
 * constant 30 fps).
 *
 * Browser-only: this module is exercised by the production build and
 * by manual verification, not by unit tests (WebCodecs is unavailable
 * under vitest's node environment). The decision logic around it —
 * which files need closing, and whether a close verifies — lives in
 * `lifecycle.ts` and is unit-tested there.
 */

import {
  ALL_FORMATS,
  BlobSource,
  BufferTarget,
  Conversion,
  EncodedAudioPacketSource,
  EncodedPacket,
  EncodedPacketSink,
  EncodedVideoPacketSource,
  Input,
  Mp4OutputFormat,
  Output,
} from 'mediabunny';
import { EXPORT_PRESET, verifyClosedFile } from './lifecycle';
import { decodeTakeIdTag, encodeTakeIdTag } from './identity';

/** Reads the take identity embedded in a closed MP4's metadata tags. */
export async function readEmbeddedTakeId(blob: Blob): Promise<string | null> {
  try {
    const input = new Input({ source: new BlobSource(blob), formats: ALL_FORMATS });
    const tags = await input.getMetadataTags();
    return decodeTakeIdTag(tags);
  } catch {
    return null;
  }
}

export interface CloseResult {
  mp4: Blob;
  durationSec: number;
  verified: boolean;
  problems: string[];
}

/** Reads a media blob's duration via mediabunny metadata. */
export async function probeDurationSec(blob: Blob): Promise<number | null> {
  try {
    const input = new Input({ source: new BlobSource(blob), formats: ALL_FORMATS });
    const duration = await input.computeDuration();
    return Number.isFinite(duration) ? duration : null;
  } catch {
    return null;
  }
}

/**
 * Converts a WebM intermediate to a verified MP4. Throws when the
 * conversion itself fails; a conversion that completes but fails
 * verification returns `verified: false` with the problems named, and
 * the caller keeps the intermediate (the take is not marked closed).
 */
export async function closeIntermediateToMp4(
  intermediate: Blob,
  expectedDurationSec: number,
  takeId?: string,
): Promise<CloseResult> {
  const target = new BufferTarget();
  const output = new Output({ format: new Mp4OutputFormat(), target });
  const input = new Input({ source: new BlobSource(intermediate), formats: ALL_FORMATS });
  const conversion = await Conversion.init({
    input,
    output,
    // The take's identity is written into the MP4's own metadata, so a
    // file renamed outside the app is still recognised as this take.
    ...(takeId ? { tags: { comment: encodeTakeIdTag(takeId) } } : {}),
    video: {
      width: EXPORT_PRESET.width,
      height: EXPORT_PRESET.height,
      fit: 'contain',
      frameRate: EXPORT_PRESET.fps,
      codec: 'avc',
    },
    audio: { codec: 'aac' },
  });
  if (!conversion.isValid) {
    throw new Error('The recording could not be converted to MP4 (no usable tracks).');
  }
  await conversion.execute();
  const buffer = target.buffer;
  if (!buffer) throw new Error('The MP4 conversion produced no output.');
  const mp4 = new Blob([buffer], { type: 'video/mp4' });
  const durationSec = await probeDurationSec(mp4);
  const verification = verifyClosedFile(
    { sizeBytes: mp4.size, durationSec },
    expectedDurationSec,
  );
  return {
    mp4,
    durationSec: durationSec ?? 0,
    verified: verification.ok,
    problems: verification.problems,
  };
}

/** One kept range of an intermediate, in seconds (see monitoring.ts). */
export interface KeepRange {
  startSec: number;
  endSec: number;
}

const RANGE_AUDIO_SAMPLE_RATE = 48_000;
const RANGE_AUDIO_CHANNELS = 2;

/** Renders one keep-range of the intermediate to its own MP4 at the preset. */
async function renderRangeToMp4(intermediate: Blob, range: KeepRange): Promise<Blob> {
  const target = new BufferTarget();
  const output = new Output({ format: new Mp4OutputFormat(), target });
  const input = new Input({ source: new BlobSource(intermediate), formats: ALL_FORMATS });
  const conversion = await Conversion.init({
    input,
    output,
    trim: { start: range.startSec, end: range.endSec },
    copy: false,
    video: {
      width: EXPORT_PRESET.width,
      height: EXPORT_PRESET.height,
      fit: 'contain',
      frameRate: EXPORT_PRESET.fps,
      codec: 'avc',
    },
    audio: {
      codec: 'aac',
      sampleRate: RANGE_AUDIO_SAMPLE_RATE,
      numberOfChannels: RANGE_AUDIO_CHANNELS,
    },
  });
  if (!conversion.isValid) {
    throw new Error('One part of the recording could not be converted (no usable tracks).');
  }
  await conversion.execute();
  const buffer = target.buffer;
  if (!buffer) throw new Error('One part of the recording produced no output.');
  return new Blob([buffer], { type: 'video/mp4' });
}

/**
 * Joins range MP4s end to end by copying their encoded packets onto
 * one timeline, and stamps the take identity into the joined file's
 * metadata. Every part carries the same preset codecs/dimensions, so
 * one decoder configuration describes the joined track.
 */
async function joinRangeMp4s(parts: readonly Blob[], takeId?: string): Promise<Blob> {
  const inputs = parts.map(
    (part) => new Input({ source: new BlobSource(part), formats: ALL_FORMATS }),
  );
  const videoTracks = await Promise.all(inputs.map((i) => i.getPrimaryVideoTrack()));
  const audioTracks = await Promise.all(inputs.map((i) => i.getPrimaryAudioTrack()));

  const videoCodec = await videoTracks.find((t) => t)?.getCodec();
  if (!videoCodec) throw new Error('The parts of the recording have no picture track to join.');
  const audioCodec = await audioTracks.find((t) => t)?.getCodec();

  const target = new BufferTarget();
  const output = new Output({ format: new Mp4OutputFormat(), target });
  if (takeId) {
    output.setMetadataTags({ comment: encodeTakeIdTag(takeId) });
  }
  const videoSource = new EncodedVideoPacketSource(videoCodec);
  output.addVideoTrack(videoSource);
  const audioSource = audioCodec ? new EncodedAudioPacketSource(audioCodec) : null;
  if (audioSource) output.addAudioTrack(audioSource);
  await output.start();

  let offsetSec = 0;
  let videoMetaSent = false;
  let audioMetaSent = false;
  for (let i = 0; i < inputs.length; i += 1) {
    const input = inputs[i];
    const durationSec = await input.computeDuration();

    const videoTrack = videoTracks[i];
    if (videoTrack) {
      const firstTimestamp = await videoTrack.getFirstTimestamp();
      const decoderConfig = await videoTrack.getDecoderConfig();
      for await (const packet of new EncodedPacketSink(videoTrack).packets()) {
        const shifted = new EncodedPacket(
          packet.data,
          packet.type,
          packet.timestamp - firstTimestamp + offsetSec,
          packet.duration,
        );
        await videoSource.add(
          shifted,
          !videoMetaSent && decoderConfig ? { decoderConfig } : undefined,
        );
        videoMetaSent = true;
      }
    }

    const audioTrack = audioTracks[i];
    if (audioTrack && audioSource) {
      const firstTimestamp = await audioTrack.getFirstTimestamp();
      const decoderConfig = await audioTrack.getDecoderConfig();
      for await (const packet of new EncodedPacketSink(audioTrack).packets()) {
        const shifted = new EncodedPacket(
          packet.data,
          packet.type,
          packet.timestamp - firstTimestamp + offsetSec,
          packet.duration,
        );
        await audioSource.add(
          shifted,
          !audioMetaSent && decoderConfig ? { decoderConfig } : undefined,
        );
        audioMetaSent = true;
      }
    }

    offsetSec += durationSec;
  }

  await output.finalize();
  const buffer = target.buffer;
  if (!buffer) throw new Error('The joined recording produced no output.');
  return new Blob([buffer], { type: 'video/mp4' });
}

/**
 * Closes a monitored take's intermediate keeping only the given
 * ranges (the recorded spans, click tails already excluded by the
 * ranges themselves — see combined/monitoring.ts): each range is
 * rendered at the export preset and the parts are joined at the
 * packet level, with the take identity embedded. Verification is
 * against the ranges' total duration.
 */
export async function closeIntermediateRangesToMp4(
  intermediate: Blob,
  ranges: readonly KeepRange[],
  takeId?: string,
): Promise<CloseResult> {
  const usable = ranges.filter((r) => r.endSec > r.startSec);
  if (usable.length === 0) {
    throw new Error('The recording has no kept parts to close.');
  }
  const expectedDurationSec = usable.reduce((sum, r) => sum + (r.endSec - r.startSec), 0);
  const partBlobs: Blob[] = [];
  for (const range of usable) {
    partBlobs.push(await renderRangeToMp4(intermediate, range));
  }
  let mp4: Blob;
  if (partBlobs.length === 1) {
    // A single part still needs the identity tag the whole-file
    // close writes; re-stamp it through a packet-level copy.
    mp4 = takeId ? await joinRangeMp4s(partBlobs, takeId) : partBlobs[0];
  } else {
    mp4 = await joinRangeMp4s(partBlobs, takeId);
  }
  const durationSec = await probeDurationSec(mp4);
  const verification = verifyClosedFile(
    { sizeBytes: mp4.size, durationSec },
    expectedDurationSec,
  );
  return {
    mp4,
    durationSec: durationSec ?? 0,
    verified: verification.ok,
    problems: verification.problems,
  };
}
