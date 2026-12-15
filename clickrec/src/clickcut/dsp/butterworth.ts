/**
 * 4th-order Butterworth High-Pass Filter implemented as two cascaded
 * 2nd-order Direct Form II Transposed biquad sections via the bilinear transform.
 * Preserves filter state across streaming audio chunks so long OBS files can
 * be filtered incrementally in O(1) memory.
 */
interface BiquadCoeffs {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
}

function designHighPassBiquad(
  sampleRate: number,
  cutoffHz: number,
  q: number,
): BiquadCoeffs {
  const safeRate = Math.max(8000, sampleRate);
  const clampedCutoff = Math.min(safeRate * 0.45, Math.max(20, cutoffHz));
  const w0 = (2 * Math.PI * clampedCutoff) / safeRate;
  const cosW0 = Math.cos(w0);
  const sinW0 = Math.sin(w0);
  const alpha = sinW0 / (2 * q);
  const a0 = 1 + alpha;

  return {
    b0: (1 + cosW0) / (2 * a0),
    b1: -(1 + cosW0) / a0,
    b2: (1 + cosW0) / (2 * a0),
    a1: (-2 * cosW0) / a0,
    a2: (1 - alpha) / a0,
  };
}

export class ButterworthHighPass4th {
  readonly sampleRate: number;
  readonly cutoffHz: number;

  private readonly c1: BiquadCoeffs;
  private readonly c2: BiquadCoeffs;

  // Direct Form II Transposed state registers
  private s1z1 = 0;
  private s1z2 = 0;
  private s2z1 = 0;
  private s2z2 = 0;

  constructor(sampleRate: number, cutoffHz = 5000) {
    this.sampleRate = sampleRate;
    this.cutoffHz = cutoffHz;
    // 4th-order Butterworth pole Q factors: 1/(2*cos(3pi/8)) and 1/(2*cos(pi/8))
    const q1 = 1 / (2 * Math.cos((3 * Math.PI) / 8)); // ~0.5411961
    const q2 = 1 / (2 * Math.cos(Math.PI / 8)); // ~1.3065630
    this.c1 = designHighPassBiquad(sampleRate, cutoffHz, q1);
    this.c2 = designHighPassBiquad(sampleRate, cutoffHz, q2);
  }

  reset(): void {
    this.s1z1 = 0;
    this.s1z2 = 0;
    this.s2z1 = 0;
    this.s2z2 = 0;
  }

  processSample(x: number): number {
    // Stage 1
    const { b0: b0_1, b1: b1_1, b2: b2_1, a1: a1_1, a2: a2_1 } = this.c1;
    const y1 = b0_1 * x + this.s1z1;
    this.s1z1 = b1_1 * x - a1_1 * y1 + this.s1z2;
    this.s1z2 = b2_1 * x - a2_1 * y1;

    // Stage 2
    const { b0: b0_2, b1: b1_2, b2: b2_2, a1: a1_2, a2: a2_2 } = this.c2;
    const y2 = b0_2 * y1 + this.s2z1;
    this.s2z1 = b1_2 * y1 - a1_2 * y2 + this.s2z2;
    this.s2z2 = b2_2 * y1 - a2_2 * y2;

    return y2;
  }

  processInPlace(samples: Float32Array): Float32Array {
    for (let i = 0; i < samples.length; i++) {
      samples[i] = this.processSample(samples[i]);
    }
    return samples;
  }

  processBuffer(input: Float32Array, output?: Float32Array): Float32Array {
    const out = output ?? new Float32Array(input.length);
    for (let i = 0; i < input.length; i++) {
      out[i] = this.processSample(input[i]);
    }
    return out;
  }
}
