import { AudioSample, AudioSampleSink, AudioSampleSource, InputAudioTrack } from 'mediabunny';
import { KeptInterval } from '../types/project';

export const TARGET_AUDIO_SAMPLE_RATE = 48000;
export const DEFAULT_CROSSFADE_MS = 4;
export const OUTPUT_CHUNK_FRAMES = 2048;

export function resampleAndMixPlanar(
  srcPlanes: Float32Array[],
  srcRate: number,
  dstChannels: number,
  dstRate: number,
): Float32Array[] {
  const srcChannels = srcPlanes.length;
  const srcFrames = srcChannels > 0 ? srcPlanes[0].length : 0;
  if (srcFrames === 0 || srcChannels === 0) {
    return Array.from({ length: dstChannels }, () => new Float32Array(0));
  }

  // First mix/expand channels at source rate
  const mixed: Float32Array[] = [];
  if (srcChannels === dstChannels) {
    for (let c = 0; c < dstChannels; c++) mixed.push(srcPlanes[c]);
  } else if (dstChannels === 1) {
    const mono = new Float32Array(srcFrames);
    const inv = 1 / srcChannels;
    for (let f = 0; f < srcFrames; f++) {
      let s = 0;
      for (let c = 0; c < srcChannels; c++) s += srcPlanes[c][f];
      mono[f] = s * inv;
    }
    mixed.push(mono);
  } else if (srcChannels === 1 && dstChannels === 2) {
    mixed.push(srcPlanes[0], srcPlanes[0]);
  } else {
    // Stereo/multi-channel downmix or copy first two channels
    for (let c = 0; c < dstChannels; c++) {
      mixed.push(srcPlanes[c < srcChannels ? c : 0]);
    }
  }

  if (srcRate === dstRate) {
    return mixed.map((arr) => new Float32Array(arr));
  }

  const dstFrames = Math.max(1, Math.round((srcFrames * dstRate) / srcRate));
  const ratio = srcRate / dstRate;
  return mixed.map((ch) => {
    const out = new Float32Array(dstFrames);
    for (let i = 0; i < dstFrames; i++) {
      const srcPos = i * ratio;
      const idx = Math.floor(srcPos);
      const frac = srcPos - idx;
      const a = ch[Math.min(idx, srcFrames - 1)];
      const b = ch[Math.min(idx + 1, srcFrames - 1)];
      out[i] = a + (b - a) * frac;
    }
    return out;
  });
}

export type PcmChunkEmitter = (
  planarInterleavedPlanes: Float32Array,
  frameCount: number,
  timestampSec: number,
) => Promise<void> | void;

/**
 * Memory-bounded streaming audio stitcher that maintains a 192-sample (4 ms)
 * tail buffer across segment cuts to apply smooth raised-cosine crossfades
 * and emits fixed-frame planar f32 chunks with exact cumulative timestamps.
 */
export class StreamingPcmCrossfader {
  readonly sampleRate: number;
  readonly channels: number;
  readonly crossfadeFrames: number;
  readonly chunkFrames: number;

  private prevTail: Float32Array[];
  private prevTailLen = 0;

  private holdTail: Float32Array[];
  private holdTailLen = 0;

  private stage: Float32Array[];
  private stageLen = 0;

  private atSegmentStart = true;
  private isFirstTimelineSegment = true;
  private initialFadeCursor = 0;
  private crossfadeTotalLen = 0;
  private crossfadeCursor = 0;
  private totalInputFrames = 0;
  private consumedOverlapFrames = 0;
  private emittedFrames = 0;

  constructor(
    sampleRate = TARGET_AUDIO_SAMPLE_RATE,
    channels = 2,
    crossfadeMs = DEFAULT_CROSSFADE_MS,
    chunkFrames = OUTPUT_CHUNK_FRAMES,
  ) {
    this.sampleRate = sampleRate;
    this.channels = channels;
    this.crossfadeFrames = Math.max(16, Math.round((sampleRate * crossfadeMs) / 1000));
    this.chunkFrames = chunkFrames;

    this.prevTail = Array.from({ length: channels }, () => new Float32Array(this.crossfadeFrames));
    this.holdTail = Array.from({ length: channels }, () => new Float32Array(this.crossfadeFrames));
    this.stage = Array.from({ length: channels }, () => new Float32Array(chunkFrames * 2));
  }

  get totalEmittedFrames(): number {
    return this.emittedFrames;
  }

  get pendingTailFrames(): number {
    return this.prevTailLen;
  }

  get netTimelineFrames(): number {
    return this.totalInputFrames - this.consumedOverlapFrames;
  }

  async beginSegment(emit: PcmChunkEmitter): Promise<void> {
    if (this.totalInputFrames > 0) {
      this.isFirstTimelineSegment = false;
    }
    // Flush any unconsumed prevTail if the prior segment had fewer samples than prevTail
    if (this.prevTailLen > 0) {
      const rem = this.prevTail.map((p) => p.slice(0, this.prevTailLen));
      await this.pushToStage(rem, this.prevTailLen, emit);
      this.prevTailLen = 0;
    }
    // Move holdTail from previous segment into prevTail for crossfade with incoming head
    if (this.holdTailLen > 0) {
      for (let c = 0; c < this.channels; c++) {
        this.prevTail[c].set(this.holdTail[c].subarray(0, this.holdTailLen), 0);
      }
      this.prevTailLen = this.holdTailLen;
      this.holdTailLen = 0;
    }
    this.crossfadeTotalLen = this.prevTailLen;
    this.crossfadeCursor = 0;
    this.atSegmentStart = true;
    await this.flushFullStageChunks(emit);
  }

  async pushSegmentFrames(
    planes: Float32Array[],
    emit: PcmChunkEmitter,
  ): Promise<void> {
    const incomingLen = planes[0]?.length ?? 0;
    if (incomingLen === 0) return;
    this.totalInputFrames += incomingLen;

    let offset = 0;

    // 1. Handle fade-in (first segment) or crossfade with prevTail (subsequent segments)
    if (this.atSegmentStart) {
      if (this.isFirstTimelineSegment) {
        const remainingFade = this.crossfadeFrames - this.initialFadeCursor;
        const fadeCount = Math.min(remainingFade, incomingLen);
        if (fadeCount > 0) {
          const totalFade = this.crossfadeFrames;
          const cursor = this.initialFadeCursor;
          const faded: Float32Array[] = planes.map((p) => {
            const slice = p.slice(0, fadeCount);
            for (let i = 0; i < fadeCount; i++) {
              const gain = 0.5 * (1 - Math.cos((Math.PI * (cursor + i + 0.5)) / totalFade));
              slice[i] *= gain;
            }
            return slice;
          });
          await this.appendHoldable(faded, fadeCount, emit);
          this.initialFadeCursor += fadeCount;
          offset = fadeCount;
        }
        if (this.initialFadeCursor >= this.crossfadeFrames) {
          this.isFirstTimelineSegment = false;
          this.atSegmentStart = false;
        }
      } else if (this.prevTailLen > 0) {
        const overlap = Math.min(this.prevTailLen, incomingLen);
        const totalCross = Math.max(this.crossfadeTotalLen, overlap);
        const cursor = this.crossfadeCursor;
        const mixed = planes.map((p, c) => {
          const out = new Float32Array(overlap);
          const prev = this.prevTail[c];
          for (let i = 0; i < overlap; i++) {
            const phase = (Math.PI * (cursor + i + 0.5)) / totalCross;
            const gOut = 0.5 * (1 + Math.cos(phase));
            const gIn = 0.5 * (1 - Math.cos(phase));
            out[i] = prev[i] * gOut + p[i] * gIn;
          }
          return out;
        });
        await this.pushToStage(mixed, overlap, emit);
        this.consumedOverlapFrames += overlap;
        this.crossfadeCursor += overlap;
        // If incoming chunk happened to be smaller than prevTail, shift remaining prevTail
        if (overlap < this.prevTailLen) {
          const rem = this.prevTailLen - overlap;
          for (let c = 0; c < this.channels; c++) {
            this.prevTail[c].copyWithin(0, overlap, this.prevTailLen);
          }
          this.prevTailLen = rem;
        } else {
          this.prevTailLen = 0;
          this.atSegmentStart = false;
        }
        offset = overlap;
      } else {
        this.atSegmentStart = false;
      }
    }

    if (offset < incomingLen) {
      const remLen = incomingLen - offset;
      const subPlanes = planes.map((p) => p.subarray(offset, incomingLen));
      await this.appendHoldable(subPlanes, remLen, emit);
    }
  }

  private async appendHoldable(
    planes: Float32Array[],
    len: number,
    emit: PcmChunkEmitter,
  ): Promise<void> {
    // Combine existing holdTail + incoming, emit everything except last crossfadeFrames
    const total = this.holdTailLen + len;
    if (total <= this.crossfadeFrames) {
      for (let c = 0; c < this.channels; c++) {
        this.holdTail[c].set(planes[c].subarray(0, len), this.holdTailLen);
      }
      this.holdTailLen = total;
      return;
    }

    const emitCount = total - this.crossfadeFrames;
    const toStage = Array.from({ length: this.channels }, (_, c) => {
      const arr = new Float32Array(emitCount);
      const fromHold = Math.min(emitCount, this.holdTailLen);
      if (fromHold > 0) {
        arr.set(this.holdTail[c].subarray(0, fromHold), 0);
      }
      const fromInc = emitCount - fromHold;
      if (fromInc > 0) {
        arr.set(planes[c].subarray(0, fromInc), fromHold);
      }
      return arr;
    });

    // Rebuild holdTail with the exact last crossfadeFrames
    const newHold = Array.from({ length: this.channels }, (_, c) => {
      const next = new Float32Array(this.crossfadeFrames);
      const holdKeep = Math.max(0, this.holdTailLen - emitCount);
      if (holdKeep > 0) {
        next.set(this.holdTail[c].subarray(emitCount, this.holdTailLen), 0);
      }
      const incStart = Math.max(0, emitCount - this.holdTailLen);
      next.set(planes[c].subarray(incStart, len), holdKeep);
      return next;
    });
    this.holdTail = newHold;
    this.holdTailLen = this.crossfadeFrames;

    await this.pushToStage(toStage, emitCount, emit);
  }

  private async pushToStage(
    planes: Float32Array[],
    len: number,
    emit: PcmChunkEmitter,
  ): Promise<void> {
    if (len === 0) return;
    if (this.stageLen + len > this.stage[0].length) {
      const nextCap = Math.max(this.stage[0].length * 2, this.stageLen + len + this.chunkFrames);
      this.stage = this.stage.map((buf) => {
        const next = new Float32Array(nextCap);
        next.set(buf.subarray(0, this.stageLen), 0);
        return next;
      });
    }
    for (let c = 0; c < this.channels; c++) {
      this.stage[c].set(planes[c].subarray(0, len), this.stageLen);
    }
    this.stageLen += len;
    await this.flushFullStageChunks(emit);
  }

  private async flushFullStageChunks(emit: PcmChunkEmitter): Promise<void> {
    while (this.stageLen >= this.chunkFrames) {
      await this.emitFromStage(this.chunkFrames, emit);
    }
  }

  private async emitFromStage(count: number, emit: PcmChunkEmitter): Promise<void> {
    const packed = new Float32Array(count * this.channels);
    for (let c = 0; c < this.channels; c++) {
      packed.set(this.stage[c].subarray(0, count), c * count);
      this.stage[c].copyWithin(0, count, this.stageLen);
    }
    this.stageLen -= count;
    const ts = this.emittedFrames / this.sampleRate;
    this.emittedFrames += count;
    await emit(packed, count, ts);
  }

  async finalize(emit: PcmChunkEmitter): Promise<void> {
    // Flush any remaining prevTail (if an empty segment followed) + holdTail with fade-out
    if (this.prevTailLen > 0) {
      const rem = this.prevTail.map((p) => p.slice(0, this.prevTailLen));
      await this.pushToStage(rem, this.prevTailLen, emit);
      this.prevTailLen = 0;
    }

    if (this.holdTailLen > 0) {
      const len = this.holdTailLen;
      const faded = this.holdTail.map((p) => {
        const out = p.slice(0, len);
        for (let i = 0; i < len; i++) {
          const gain = 0.5 * (1 + Math.cos((Math.PI * (i + 0.5)) / len));
          out[i] *= gain;
        }
        return out;
      });
      this.holdTailLen = 0;
      await this.pushToStage(faded, len, emit);
    }

    await this.flushFullStageChunks(emit);
    if (this.stageLen > 0) {
      await this.emitFromStage(this.stageLen, emit);
    }
  }
}

export interface StitchAudioJobItem {
  interval: KeptInterval;
  audioTrack: InputAudioTrack | null;
}

export async function stitchAudioIntervalsToSource(
  items: StitchAudioJobItem[],
  audioSource: AudioSampleSource,
  targetSampleRate = TARGET_AUDIO_SAMPLE_RATE,
  targetChannels = 2,
  signal?: AbortSignal,
  onProgress?: (fraction: number) => void,
): Promise<number> {
  const stitcher = new StreamingPcmCrossfader(targetSampleRate, targetChannels);

  const emitChunk: PcmChunkEmitter = async (planarData, _frameCount, timestampSec) => {
    const sample = new AudioSample({
      data: planarData,
      format: 'f32-planar',
      numberOfChannels: targetChannels,
      sampleRate: targetSampleRate,
      timestamp: timestampSec,
    });
    try {
      await audioSource.add(sample);
    } finally {
      sample.close();
    }
  };

  let totalDuration = 0;
  for (const item of items) {
    totalDuration += Math.max(0, item.interval.end - item.interval.start);
  }
  let processedDuration = 0;
  let cumulativeVideoSec = 0;

  for (const { interval, audioTrack } of items) {
    if (signal?.aborted) {
      throw new DOMException('Export canceled', 'AbortError');
    }
    await stitcher.beginSegment(emitChunk);

    const intervalLenSec = Math.max(0, interval.end - interval.start);
    cumulativeVideoSec += intervalLenSec;
    const overlapCompFrames = stitcher.pendingTailFrames;
    const targetCumulativeNetFrames = Math.round(cumulativeVideoSec * targetSampleRate);
    const expectedFrames = Math.max(
      0,
      targetCumulativeNetFrames - stitcher.netTimelineFrames + overlapCompFrames,
    );
    const overlapSec = overlapCompFrames / targetSampleRate;
    const preOverlapSec = Math.min(interval.start, overlapSec);
    const postOverlapSec = Math.max(0, overlapSec - preOverlapSec);
    const audioWindowStart = interval.start - preOverlapSec;
    const audioWindowEnd = interval.end + postOverlapSec;
    let pushedFrames = 0;

    if (audioTrack && expectedFrames > 0) {
      const preRoll = Math.max(0.08, (await audioTrack.getPreRollDuration()) ?? 0.05);
      const decodeStart = Math.max(0, audioWindowStart - preRoll);
      const sink = new AudioSampleSink(audioTrack);
      const iter = sink.samples(decodeStart, audioWindowEnd + 0.03);

      try {
        for await (const sample of iter) {
          try {
            if (signal?.aborted) {
              throw new DOMException('Export canceled', 'AbortError');
            }
            const sampleRate = sample.sampleRate;
            const chCount = sample.numberOfChannels;
            const totalFrames = sample.numberOfFrames;
            const sampleStart = sample.timestamp;
            const sampleEnd = sampleStart + totalFrames / sampleRate;

            if (sampleEnd <= audioWindowStart) continue;
            if (sampleStart >= audioWindowEnd) break;

            const frameOffset = Math.max(
              0,
              Math.floor((audioWindowStart - sampleStart) * sampleRate),
            );
            const endFrame = Math.min(
              totalFrames,
              Math.ceil((audioWindowEnd - sampleStart) * sampleRate),
            );
            const copyFrames = endFrame - frameOffset;
            if (copyFrames <= 0) continue;

            const planes: Float32Array[] = [];
            for (let c = 0; c < chCount; c++) {
              const plane = new Float32Array(copyFrames);
              sample.copyTo(plane, {
                planeIndex: c,
                format: 'f32-planar',
                frameOffset,
                frameCount: copyFrames,
              });
              planes.push(plane);
            }

            let resampled = resampleAndMixPlanar(
              planes,
              sampleRate,
              targetChannels,
              targetSampleRate,
            );
            const remainingBudget = expectedFrames - pushedFrames;
            if (remainingBudget <= 0) break;
            if ((resampled[0]?.length ?? 0) > remainingBudget) {
              resampled = resampled.map((p) => p.subarray(0, remainingBudget));
            }
            const actualLen = resampled[0]?.length ?? 0;
            if (actualLen > 0) {
              await stitcher.pushSegmentFrames(resampled, emitChunk);
              pushedFrames += actualLen;
            }
          } finally {
            sample.close();
          }
        }
      } finally {
        await iter.return?.(undefined);
      }
    }

    // Pad remaining sample budget with exact silence to lock A/V sync across 30+ cuts
    if (pushedFrames < expectedFrames) {
      let rem = expectedFrames - pushedFrames;
      while (rem > 0) {
        const block = Math.min(rem, OUTPUT_CHUNK_FRAMES);
        const silence = Array.from({ length: targetChannels }, () => new Float32Array(block));
        await stitcher.pushSegmentFrames(silence, emitChunk);
        rem -= block;
      }
    }

    processedDuration += intervalLenSec;
    if (totalDuration > 0) {
      onProgress?.(Math.min(1, processedDuration / totalDuration));
    }
  }

  await stitcher.finalize(emitChunk);
  return stitcher.totalEmittedFrames;
}
