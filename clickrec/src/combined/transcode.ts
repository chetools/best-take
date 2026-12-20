/**
 * Closing a take: converting its WebM intermediate to the MP4 for
 * export at up to 1080p, constant 30 fps, in the browser with mediabunny.
 * Conversion preserves source dimensions when already <= 1080p (at even pixel
 * dimensions) and downscales larger sources to fit within 1920x1080 while
 * resampling to 30 fps.
 */

import {
  ALL_FORMATS,
  BlobSource,
  BufferTarget,
  Conversion,
  Input,
  Mp4OutputFormat,
  Output,
} from 'mediabunny';
import { EXPORT_PRESET, verifyClosedFile } from './lifecycle';
import { decodeTakeIdTag, encodeTakeIdTag } from './identity';
import type {
  TranscodeWorkerRequest,
  TranscodeWorkerResponse,
} from '../workers/transcode.worker';

function makeEven(n: number): number {
  const floored = Math.floor(n);
  return Math.max(2, floored - (floored % 2));
}

async function resolveTargetDims(input: Input): Promise<{
  width: number;
  height: number;
}> {
  const videoTrack = await input.getPrimaryVideoTrack();
  const srcW = videoTrack ? videoTrack.displayWidth || videoTrack.codedWidth || 0 : 0;
  const srcH = videoTrack ? videoTrack.displayHeight || videoTrack.codedHeight || 0 : 0;
  if (srcW <= 0 || srcH <= 0) {
    return {
      width: EXPORT_PRESET.width,
      height: EXPORT_PRESET.height,
    };
  }
  if (srcW <= EXPORT_PRESET.width && srcH <= EXPORT_PRESET.height) {
    return {
      width: makeEven(srcW),
      height: makeEven(srcH),
    };
  }
  const scale = Math.min(EXPORT_PRESET.width / srcW, EXPORT_PRESET.height / srcH);
  return {
    width: makeEven(srcW * scale),
    height: makeEven(srcH * scale),
  };
}

/** Reads the take identity embedded in a closed MP4's metadata tags. */
export async function readEmbeddedTakeId(blob: Blob): Promise<string | null> {
  const input = new Input({ source: new BlobSource(blob), formats: ALL_FORMATS });
  try {
    const tags = await input.getMetadataTags();
    return decodeTakeIdTag(tags);
  } catch {
    return null;
  } finally {
    input.dispose();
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
  const input = new Input({ source: new BlobSource(blob), formats: ALL_FORMATS });
  try {
    const duration = await input.computeDuration();
    return Number.isFinite(duration) ? duration : null;
  } catch {
    return null;
  } finally {
    input.dispose();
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
  try {
    const dims = await resolveTargetDims(input);
    const hasAudio = (await input.getAudioTracks()).length > 0;
    const conversion = await Conversion.init({
      input,
      output,
      // The take's identity is written into the MP4's own metadata, so a
      // file renamed outside the app is still recognised as this take.
      ...(takeId ? { tags: { comment: encodeTakeIdTag(takeId) } } : {}),
      video: {
        width: dims.width,
        height: dims.height,
        fit: 'contain',
        frameRate: EXPORT_PRESET.fps,
        codec: 'avc',
      },
      ...(hasAudio ? { audio: { codec: 'aac' } } : {}),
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
  } finally {
    input.dispose();
  }
}

let workerRequestSeq = 0;

/** Off-main-thread version of {@link closeIntermediateToMp4} (falls back cleanly when Worker is unavailable). */
export function closeIntermediateToMp4Async(
  intermediate: Blob,
  expectedDurationSec: number,
  takeId?: string,
): Promise<CloseResult> {
  if (typeof Worker === 'undefined') {
    return closeIntermediateToMp4(intermediate, expectedDurationSec, takeId);
  }

  workerRequestSeq += 1;
  const requestId = `transcode-${workerRequestSeq}`;
  const worker = new Worker(
    new URL('../workers/transcode.worker.ts', import.meta.url),
    { type: 'module' },
  );

  return new Promise<CloseResult>((resolve, reject) => {
    const cleanup = () => {
      worker.removeEventListener('message', onMessage);
      worker.removeEventListener('error', onError);
      worker.terminate();
    };
    const onMessage = (event: MessageEvent<TranscodeWorkerResponse>) => {
      const msg = event.data;
      if (!msg || msg.requestId !== requestId) return;
      cleanup();
      if (msg.type === 'TRANSCODE_RESULT') {
        resolve(msg.result);
      } else {
        reject(new Error(msg.error));
      }
    };
    const onError = (err: ErrorEvent) => {
      cleanup();
      reject(new Error(err.message || 'Background transcode worker failed.'));
    };
    worker.addEventListener('message', onMessage);
    worker.addEventListener('error', onError);
    worker.postMessage({
      type: 'CLOSE_WHOLE',
      requestId,
      intermediate,
      expectedDurationSec,
      takeId,
    } satisfies TranscodeWorkerRequest);
  });
}
