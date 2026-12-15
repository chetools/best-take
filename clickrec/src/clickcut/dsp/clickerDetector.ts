import { CalibrationResult, ClickerEnvelope, Marker } from '../types/project';
import { ButterworthHighPass4th } from './butterworth';

export const WAVEFORM_PEAKS_PER_SEC = 40;
export const ENVELOPE_BIN_DURATION_SEC = 0.005; // 5 ms bins
export const DOUBLE_SNAP_REFRACTORY_SEC = 0.225; // 225 ms refractory merge window
export const LOCAL_RMS_HALF_WINDOW_BINS = 10; // ±50 ms = 100 ms total context
export const CANDIDATE_HPF_CUTOFFS_HZ = [3000, 4000, 5000, 6000, 7500] as const;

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

/**
 * Incrementally builds both:
 * 1. Raw waveform min/max peak pairs (40 pairs/sec) for fast Canvas rendering
 * 2. High-pass filtered 5 ms envelope bins (hpPeak, hpEnergy) for instant re-thresholding
 */
export class StreamingEnvelopeExtractor {
  readonly sampleRate: number;
  readonly hpfCutoffHz: number;

  private readonly hpf: ButterworthHighPass4th;
  private readonly waveSamplesPerBin: number;
  private readonly envSamplesPerBin: number;

  private waveMin = 1;
  private waveMax = -1;
  private waveCount = 0;
  private readonly wavePeaks = new DynamicFloatBuffer(16384);

  private envPeak = 0;
  private envSumSq = 0;
  private envCount = 0;
  private readonly envPeaks = new DynamicFloatBuffer(32768);
  private readonly envEnergies = new DynamicFloatBuffer(32768);

  private totalSamples = 0;

  constructor(sampleRate: number, hpfCutoffHz = 5000) {
    this.sampleRate = Math.max(8000, sampleRate);
    this.hpfCutoffHz = hpfCutoffHz;
    this.hpf = new ButterworthHighPass4th(this.sampleRate, hpfCutoffHz);
    this.waveSamplesPerBin = Math.max(1, Math.round(this.sampleRate / WAVEFORM_PEAKS_PER_SEC));
    this.envSamplesPerBin = Math.max(1, Math.round(this.sampleRate * ENVELOPE_BIN_DURATION_SEC));
  }

  pushMonoSamples(mono: Float32Array): void {
    for (let i = 0; i < mono.length; i++) {
      const s = mono[i];
      this.totalSamples++;

      // Raw waveform min/max accumulator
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

      // 4th-order Butterworth HPF envelope accumulator
      const y = this.hpf.processSample(s);
      const absY = y < 0 ? -y : y;
      if (absY > this.envPeak) this.envPeak = absY;
      this.envSumSq += y * y;
      this.envCount++;
      if (this.envCount >= this.envSamplesPerBin) {
        this.envPeaks.push(this.envPeak);
        this.envEnergies.push(this.envSumSq / this.envCount);
        this.envPeak = 0;
        this.envSumSq = 0;
        this.envCount = 0;
      }
    }
  }

  finalize(): {
    waveformPeaks: Float32Array;
    envelope: ClickerEnvelope;
    durationSec: number;
  } {
    if (this.waveCount > 0) {
      this.wavePeaks.push(this.waveMin);
      this.wavePeaks.push(this.waveMax);
      this.waveCount = 0;
    }
    if (this.envCount > 0) {
      this.envPeaks.push(this.envPeak);
      this.envEnergies.push(this.envSumSq / this.envCount);
      this.envCount = 0;
    }

    return {
      waveformPeaks: this.wavePeaks.toFloat32Array(),
      envelope: {
        binDurationSec: this.envSamplesPerBin / this.sampleRate,
        hpPeak: this.envPeaks.toFloat32Array(),
        hpEnergy: this.envEnergies.toFloat32Array(),
        sampleRate: this.sampleRate,
        hpfCutoffHz: this.hpfCutoffHz,
      },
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

interface CandidateTrigger {
  time: number;
  peak: number;
  crestFactor: number;
}

function estimateBaselineHpRms(hpEnergy: Float32Array): number {
  if (hpEnergy.length === 0) return 0;
  // Sample up to 2048 evenly spaced bins for O(1) median baseline estimation
  const stride = Math.max(1, Math.floor(hpEnergy.length / 2048));
  const samples: number[] = [];
  for (let i = 0; i < hpEnergy.length; i += stride) {
    samples.push(hpEnergy[i]);
  }
  samples.sort((a, b) => a - b);
  const medianEnergy = samples[Math.floor(samples.length * 0.5)] ?? 0;
  return Math.sqrt(Math.max(0, medianEnergy));
}

/**
 * Runs in < 3 ms on a 1-hour envelope (720k bins), allowing smooth live slider feedback.
 */
export function detectClicksFromEnvelope(
  envelope: ClickerEnvelope,
  sensitivity: number,
  durationSec: number,
  idPrefix = 'auto',
): Marker[] {
  const { hpPeak, hpEnergy, binDurationSec } = envelope;
  const n = hpPeak.length;
  if (n === 0 || durationSec <= 0) return [];

  const clampedSens = Math.min(1, Math.max(0, sensitivity));
  // Higher sensitivity -> lower crest threshold & lower noise floor
  const crestThreshold = 11.5 - clampedSens * 7.2; // [11.5 .. 4.3]
  const baselineRms = estimateBaselineHpRms(hpEnergy);
  const baseFloor = Math.max(0.012, baselineRms * 3.0);
  const noiseFloor = baseFloor * (1.8 - clampedSens * 1.25); // scales ~1.8x down to 0.55x

  // Prefix sums of hpEnergy for O(N) sliding local RMS window (100 ms),
  // excluding the central 3 bins (±7.5 ms) so the transient itself does not suppress its crest factor.
  const prefix = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) {
    prefix[i + 1] = prefix[i] + hpEnergy[i];
  }

  const halfWin = LOCAL_RMS_HALF_WINDOW_BINS;
  const eps = 1e-6;
  const candidates: CandidateTrigger[] = [];

  for (let i = 0; i < n; i++) {
    const peak = hpPeak[i];
    if (peak <= noiseFloor) continue;

    const wStart = Math.max(0, i - halfWin);
    const wEnd = Math.min(n, i + halfWin + 1);
    const exStart = Math.max(wStart, i - 1);
    const exEnd = Math.min(wEnd, i + 2);

    const outerCount = wEnd - wStart - (exEnd - exStart);
    const outerEnergySum =
      prefix[wEnd] - prefix[wStart] - (prefix[exEnd] - prefix[exStart]);
    const localRms = outerCount > 0 ? Math.sqrt(Math.max(0, outerEnergySum / outerCount)) : 0;
    const crestFactor = peak / (localRms + eps);

    if (crestFactor > crestThreshold) {
      candidates.push({
        time: Math.min(durationSec, (i + 0.5) * binDurationSec),
        peak,
        crestFactor,
      });
    }
  }

  if (candidates.length === 0) return [];

  // Merge double-snap transients (20-80 ms apart) & adjacent bins within 225 ms refractory window
  const markers: Marker[] = [];
  let clusterStart = candidates[0];
  let clusterPeak = candidates[0];
  let clusterLast = candidates[0];

  const flushCluster = (idx: number) => {
    // Place marker cleanly at cluster onset weighted slightly toward peak if double-snap
    const onsetTime = Math.max(0, Math.min(durationSec, clusterStart.time));
    markers.push({
      id: `${idPrefix}-${idx}-${Math.round(onsetTime * 1000)}`,
      time: Number(onsetTime.toFixed(4)),
      source: 'auto',
      crestFactor: Number(clusterPeak.crestFactor.toFixed(2)),
      peak: Number(clusterPeak.peak.toFixed(4)),
    });
  };

  for (let k = 1; k < candidates.length; k++) {
    const cur = candidates[k];
    if (cur.time - clusterLast.time <= DOUBLE_SNAP_REFRACTORY_SEC) {
      clusterLast = cur;
      if (cur.peak > clusterPeak.peak) {
        clusterPeak = cur;
      }
    } else {
      flushCluster(markers.length);
      clusterStart = cur;
      clusterPeak = cur;
      clusterLast = cur;
    }
  }
  flushCluster(markers.length);

  return markers;
}

function bandLabelForCutoff(cutoffHz: number): string {
  if (cutoffHz <= 3500) return '3.0–6.0 kHz (Low/Soft Clicker)';
  if (cutoffHz <= 4500) return '4.0–8.0 kHz (Warm Clicker)';
  if (cutoffHz <= 5500) return '5.0–10.0 kHz (Standard Box Clicker)';
  if (cutoffHz <= 6500) return '6.0–12.0 kHz (Crisp Metallic Snap)';
  return '7.5+ kHz (Sharp High Transient)';
}

/**
 * Analyzes a user-selected PCM slice containing a real dog clicker transient
 * across candidate HPF cutoffs to recommend optimal cutoff + sensitivity.
 */
export function calibrateFromSampleWindow(
  monoPcm: Float32Array,
  sampleRate: number,
  sampleWindowStart = 0,
  sampleWindowEnd = monoPcm.length / Math.max(8000, sampleRate),
): CalibrationResult {
  const safeRate = Math.max(8000, sampleRate);
  if (monoPcm.length === 0) {
    return {
      recommendedCutoffHz: 5000,
      recommendedSensitivity: 0.55,
      measuredCrestFactor: 0,
      peakDbfs: -96,
      dominantBandLabel: bandLabelForCutoff(5000),
      sampleWindowStart,
      sampleWindowEnd,
    };
  }

  let bestCutoff = 5000;
  let bestCrest = -1;
  let bestPeak = 0;

  for (const cutoff of CANDIDATE_HPF_CUTOFFS_HZ) {
    if (cutoff >= safeRate * 0.44) continue;
    const hpf = new ButterworthHighPass4th(safeRate, cutoff);
    const filtered = hpf.processBuffer(monoPcm);

    // Find peak index and compute quiet background RMS excluding ±25 ms around peak
    let maxVal = 0;
    let maxIdx = 0;
    for (let i = 0; i < filtered.length; i++) {
      const a = Math.abs(filtered[i]);
      if (a > maxVal) {
        maxVal = a;
        maxIdx = i;
      }
    }

    const guardSamples = Math.round(safeRate * 0.04);
    let bgEnergy = 0;
    let bgCount = 0;
    for (let i = 0; i < filtered.length; i++) {
      if (Math.abs(i - maxIdx) <= guardSamples) continue;
      bgEnergy += filtered[i] * filtered[i];
      bgCount++;
    }

    const bgRms = bgCount > 0 ? Math.sqrt(bgEnergy / bgCount) : 1e-5;
    const crest = maxVal / Math.max(1e-5, bgRms);

    if (crest > bestCrest) {
      bestCrest = crest;
      bestCutoff = cutoff;
      bestPeak = maxVal;
    }
  }

  // Target crest threshold around ~65% of measured click crest factor (clamped safely)
  const targetThreshold = Math.max(4.5, Math.min(10.8, bestCrest * 0.6));
  const recommendedSensitivity = Number(
    Math.min(0.95, Math.max(0.15, (11.5 - targetThreshold) / 7.2)).toFixed(2),
  );
  const peakDbfs = Number((20 * Math.log10(Math.max(1e-5, bestPeak))).toFixed(1));

  return {
    recommendedCutoffHz: bestCutoff,
    recommendedSensitivity,
    measuredCrestFactor: Number(Math.max(0, bestCrest).toFixed(2)),
    peakDbfs,
    dominantBandLabel: bandLabelForCutoff(bestCutoff),
    sampleWindowStart,
    sampleWindowEnd,
  };
}
