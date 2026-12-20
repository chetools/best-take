/**
 * Waveform peaks extraction for display only: raw min/max peak pairs
 * (40 pairs/sec) for fast Canvas rendering of a take's waveform. No
 * detection of any kind is performed on this data.
 */

export const WAVEFORM_PEAKS_PER_SEC = 40;

class DynamicFloatBuffer {
  private buf: Float32Array;
  private len = 0;

  constructor(initialCapacity = 4096) {
    this.buf = new Float32Array(initialCapacity);
  }

  push(val: number): void {
    if (this.len === this.buf.length) {
      const next = new Float32Array(this.buf.length * 2);
      next.set(this.buf);
      this.buf = next;
    }
    this.buf[this.len++] = val;
  }

  toFloat32Array(): Float32Array {
    return this.buf.slice(0, this.len);
  }
}

/** Incrementally builds raw waveform min/max peak pairs. */
export class StreamingWaveformExtractor {
  readonly sampleRate: number;

  private readonly waveSamplesPerBin: number;

  private waveMin = 1;
  private waveMax = -1;
  private waveCount = 0;
  private readonly wavePeaks = new DynamicFloatBuffer(16384);

  private totalSamples = 0;

  constructor(sampleRate: number) {
    this.sampleRate = Math.max(8000, sampleRate);
    this.waveSamplesPerBin = Math.max(1, Math.round(this.sampleRate / WAVEFORM_PEAKS_PER_SEC));
  }

  pushMonoSamples(mono: Float32Array): void {
    for (let i = 0; i < mono.length; i++) {
      const s = mono[i];
      this.totalSamples++;

      if (s < this.waveMin) this.waveMin = s;
      if (s > this.waveMax) this.waveMax = s;
      this.waveCount++;
      if (this.waveCount >= this.waveSamplesPerBin) {
        this.wavePeaks.push(this.waveMin);
        this.wavePeaks.push(this.waveMax);
        this.waveMin = 1;
        this.waveMax = -1;
        this.waveCount = 0;
      }
    }
  }

  finalize(): {
    waveformPeaks: Float32Array;
    durationSec: number;
  } {
    if (this.waveCount > 0) {
      this.wavePeaks.push(this.waveMin);
      this.wavePeaks.push(this.waveMax);
      this.waveCount = 0;
    }

    return {
      waveformPeaks: this.wavePeaks.toFloat32Array(),
      durationSec: this.totalSamples / this.sampleRate,
    };
  }
}

/**
 * Downmix planar or interleaved AudioSample float channels into a single mono Float32Array.
 */
export function downmixInterleavedToMono(
  interleaved: Float32Array,
  channels: number,
  target?: Float32Array,
): Float32Array {
  if (channels <= 1) {
    if (target && target.length >= interleaved.length) {
      target.set(interleaved);
      return target.subarray(0, interleaved.length);
    }
    return interleaved;
  }
  const frames = Math.floor(interleaved.length / channels);
  const out = target && target.length >= frames ? target.subarray(0, frames) : new Float32Array(frames);
  const invCh = 1 / channels;
  for (let f = 0; f < frames; f++) {
    let sum = 0;
    const base = f * channels;
    for (let c = 0; c < channels; c++) {
      sum += interleaved[base + c];
    }
    out[f] = sum * invCh;
  }
  return out;
}
