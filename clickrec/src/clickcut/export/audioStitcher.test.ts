import { describe, expect, it } from 'vitest';
import {
  OUTPUT_CHUNK_FRAMES,
  PcmChunkEmitter,
  resampleAndMixPlanar,
  StreamingPcmCrossfader,
} from './audioStitcher';

describe('resampleAndMixPlanar', () => {
  it('upmixes mono to stereo and linearly resamples 44.1 kHz to 48 kHz', () => {
    const mono = new Float32Array(441);
    for (let i = 0; i < mono.length; i++) {
      mono[i] = Math.sin((2 * Math.PI * 440 * i) / 44100);
    }
    const out = resampleAndMixPlanar([mono], 44100, 2, 48000);
    expect(out).toHaveLength(2);
    expect(out[0].length).toBe(480);
    expect(out[1].length).toBe(480);
    expect(out[0][100]).toBeCloseTo(out[1][100], 6);
  });
});

describe('StreamingPcmCrossfader', () => {
  it('applies smooth raised-cosine crossfades across cut discontinuities and emits monotonic chunk timestamps', async () => {
    const stitcher = new StreamingPcmCrossfader(48000, 2, 4, OUTPUT_CHUNK_FRAMES);
    const chunks: Array<{ data: Float32Array; frames: number; ts: number }> = [];

    const emit: PcmChunkEmitter = (data, frames, ts) => {
      chunks.push({ data: data.slice(), frames, ts });
    };

    // Segment 1: constant -0.8 across 3000 frames
    await stitcher.beginSegment(emit);
    await stitcher.pushSegmentFrames(
      [new Float32Array(3000).fill(-0.8), new Float32Array(3000).fill(-0.8)],
      emit,
    );

    // Segment 2: abrupt polarity flip to +0.8 across 3000 frames (would pop without crossfade!)
    await stitcher.beginSegment(emit);
    await stitcher.pushSegmentFrames(
      [new Float32Array(3000).fill(0.8), new Float32Array(3000).fill(0.8)],
      emit,
    );

    await stitcher.finalize(emit);

    expect(chunks.length).toBeGreaterThanOrEqual(2);

    // Reconstruct full left channel
    const totalFrames = chunks.reduce((sum, c) => sum + c.frames, 0);
    // 3000 + 3000 minus 192 crossfade overlap (4ms @ 48kHz = 192 frames)
    expect(totalFrames).toBe(3000 + 3000 - stitcher.crossfadeFrames);

    const left = new Float32Array(totalFrames);
    let pos = 0;
    for (let i = 0; i < chunks.length; i++) {
      const c = chunks[i];
      if (i > 0) {
        expect(c.ts).toBeGreaterThan(chunks[i - 1].ts);
      } else {
        expect(c.ts).toBe(0);
      }
      left.set(c.data.subarray(0, c.frames), pos);
      pos += c.frames;
    }

    // Verify no abrupt step jump between adjacent samples anywhere in the stitched stream
    let maxStep = 0;
    for (let i = 1; i < left.length; i++) {
      const diff = Math.abs(left[i] - left[i - 1]);
      if (diff > maxStep) maxStep = diff;
    }
    expect(maxStep).toBeLessThan(0.05);
    expect(Number.isFinite(maxStep)).toBe(true);
  });

  it('maintains smooth monotonic crossfade when incoming segment arrives in short 64-frame chunks', async () => {
    const stitcher = new StreamingPcmCrossfader(48000, 1, 4, OUTPUT_CHUNK_FRAMES);
    const chunks: Array<{ data: Float32Array; frames: number }> = [];
    const emit: PcmChunkEmitter = (data, frames) => {
      chunks.push({ data: data.slice(), frames });
    };

    await stitcher.beginSegment(emit);
    await stitcher.pushSegmentFrames([new Float32Array(1000).fill(-0.7)], emit);

    await stitcher.beginSegment(emit);
    const overlapFrames = stitcher.pendingTailFrames;
    expect(overlapFrames).toBe(stitcher.crossfadeFrames);
    // Feed 1000 + overlapFrames as small 64-frame packets across the 192-frame crossfade window
    const seg2Total = 1000 + overlapFrames;
    let pushed = 0;
    while (pushed < seg2Total) {
      const len = Math.min(64, seg2Total - pushed);
      await stitcher.pushSegmentFrames([new Float32Array(len).fill(0.7)], emit);
      pushed += len;
    }

    await stitcher.finalize(emit);
    expect(stitcher.totalEmittedFrames).toBe(2000);
    expect(stitcher.netTimelineFrames).toBe(2000);

    const out = new Float32Array(stitcher.totalEmittedFrames);
    let off = 0;
    for (const c of chunks) {
      out.set(c.data.subarray(0, c.frames), off);
      off += c.frames;
    }

    let maxStep = 0;
    for (let i = 1; i < out.length; i++) {
      maxStep = Math.max(maxStep, Math.abs(out[i] - out[i - 1]));
    }
    expect(maxStep).toBeLessThan(0.03);
  });
});
