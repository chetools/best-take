import { ButterworthHighPass4th } from './butterworth';
import type { ClickFeatures, ClickTemplate } from '../types/clickrec';

/**
 * Recorded-template click matching.
 *
 * The old trigger was a level/crest test on a high-passed signal: any
 * sound that is loud and spiky above 5 kHz — a spoken plosive, a loud
 * syllable — passes it. This module replaces the *criterion* (the DSP
 * plumbing around it is unchanged): calibration records the student's
 * own clicks and a sample of their own speech, extracts the same
 * feature set from both, and a candidate transient may toggle only if
 * its features match the click template on every axis:
 *
 *   - level:    peak inside the calibrated click level window
 *               (a floor at 45% of the median click peak, a ceiling
 *               above it) — rejects quiet room noise and far sounds;
 *   - spectrum: the fraction of energy at/above HIGH_BAND_HZ (3 kHz)
 *               at or above the template floor, and the spectral
 *               centroid at or above the template floor — speech is
 *               low-frequency dominant and fails both, at any volume;
 *   - shape:    crest factor and transient duration inside the
 *               template's transient envelope — sustained voiced
 *               sound fails the duration/crest shape even when it is
 *               loud and bright.
 *
 * Calibration refuses to produce a template when the student's own
 * speech sample would trip the same rule (see buildClickTemplate):
 * the separation check runs the exact match rule over the speech
 * capture's events and requires zero matches plus a spectral margin.
 *
 * Calibration also measures how long the click *rings* in the
 * student's room (see measureClickDecay): each prompted click is
 * recorded in isolation and its energy followed until it falls
 * back to the room's noise floor. The template carries that decay
 * so the monitoring session can discard a guarded interval around
 * every toggle — [onset − pre-guard, onset + decay] — and neither
 * the click nor its echo reaches the kept recording.
 */

/** Spectral split for the high-band energy fraction. */
export const HIGH_BAND_HZ = 3000;
/** Feature window length (samples at the analysis rate, before any
 *  rate adjustment): 1024 samples ≈ 21 ms at 48 kHz. */
export const FEATURE_WINDOW_SAMPLES = 1024;
/** Samples of the feature window that precede the peak. */
export const FEATURE_PRE_PEAK_SAMPLES = 128;

const FFT_SIZE = 1024;
const MIN_EVENT_SEPARATION_SEC = 0.15;
const SPEECH_GUARD_SEC = 0.3; // ignore the speech capture's first 300 ms

// ---------------------------------------------------------------------------
// Click decay (room ring) measurement
// ---------------------------------------------------------------------------

/** Longest decay the measurement will report (seconds). */
export const DECAY_MEASURE_MAX_SEC = 1.5;
/** Safety margin applied to the measured decay for the guard. */
export const DECAY_MARGIN_FACTOR = 1.25;
/** Fixed addition to the guarded decay (milliseconds). */
export const DECAY_MARGIN_MS = 25;
/** Cap on the guarded decay stored in a template (milliseconds). */
export const DECAY_GUARD_CAP_MS = 1500;

export interface ClickDecayMeasurement {
  /** Seconds from the click's peak until its energy settles. */
  decaySec: number;
  /** The room's noise floor (RMS of a 5 ms bin) in this capture. */
  noiseFloorRms: number;
  /** RMS of the loudest 5 ms bin at the click. */
  peakBinRms: number;
}

/**
 * How long a click rings in this room: the time from the click's
 * peak until the signal's 5 ms-bin RMS falls to the room's noise
 * floor — below max(2 × noise floor, 1% of the click's peak bin)
 * and stays there for 3 consecutive bins (15 ms). The noise floor
 * is the median bin RMS of the same capture, excluding the click's
 * own neighbourhood, so a quiet room and a noisy room are each
 * measured against themselves. `stopIdx` (a following click's
 * onset) bounds the walk: one click's decay is never credited with
 * another click's energy. If the energy has not settled by the
 * bound (or by DECAY_MEASURE_MAX_SEC), the bound is reported —
 * the conservative answer.
 */
export function measureClickDecay(
  pcm: Float32Array,
  sampleRate: number,
  peakIdx: number,
  options?: { maxSec?: number; stopIdx?: number },
): ClickDecayMeasurement {
  const safeRate = Math.max(8000, Number.isFinite(sampleRate) ? sampleRate : 48000);
  const maxSec = Math.min(
    DECAY_MEASURE_MAX_SEC,
    Math.max(0.05, options?.maxSec ?? DECAY_MEASURE_MAX_SEC),
  );
  const binSamples = Math.max(1, Math.round(safeRate * 0.005));
  const binCount = Math.floor(pcm.length / binSamples);
  const binRms = new Float64Array(binCount);
  for (let b = 0; b < binCount; b++) {
    let sumSq = 0;
    const base = b * binSamples;
    for (let i = 0; i < binSamples; i++) {
      const v = pcm[base + i];
      if (Number.isFinite(v)) sumSq += v * v;
    }
    binRms[b] = Math.sqrt(sumSq / binSamples);
  }
  const peakBin = Math.min(binCount - 1, Math.max(0, Math.floor(peakIdx / binSamples)));
  let peakBinRms = 0;
  for (let b = Math.max(0, peakBin - 1); b <= Math.min(binCount - 1, peakBin + 2); b++) {
    if (binRms[b] > peakBinRms) peakBinRms = binRms[b];
  }
  // Noise floor: median bin RMS outside the click's neighbourhood
  // [peak − 150 ms, peak + maxSec]. Fall back to the whole capture
  // when too little is left outside.
  const loBin = Math.max(0, Math.floor((peakIdx - 0.15 * safeRate) / binSamples));
  const hiBin = Math.min(
    binCount,
    Math.ceil((peakIdx + maxSec * safeRate) / binSamples),
  );
  const outside: number[] = [];
  for (let b = 0; b < binCount; b++) {
    if (b < loBin || b >= hiBin) outside.push(binRms[b]);
  }
  const noiseFloorRms =
    outside.length >= 10
      ? median(outside)
      : median([...binRms]);

  const threshold = Math.max(noiseFloorRms * 2, peakBinRms * 0.01);
  const stopSample = Math.min(
    pcm.length,
    peakIdx + Math.round(maxSec * safeRate),
    options?.stopIdx !== undefined && options.stopIdx > peakIdx
      ? options.stopIdx
      : Infinity,
  );
  const stopBin = Math.min(binCount, Math.ceil(stopSample / binSamples));
  let settleBin = stopBin;
  let belowRun = 0;
  for (let b = peakBin; b < stopBin; b++) {
    if (binRms[b] < threshold) {
      belowRun += 1;
      if (belowRun >= 3) {
        settleBin = b - 2;
        break;
      }
    } else {
      belowRun = 0;
    }
  }
  const decaySec = Math.max(0, (settleBin * binSamples - peakIdx) / safeRate);
  return { decaySec, noiseFloorRms, peakBinRms };
}

/** True when a template carries a measured decay (version 2+). */
export function templateHasDecay(
  template: ClickTemplate | null | undefined,
): boolean {
  return (
    !!template &&
    template.version >= 2 &&
    Number.isFinite(template.decayMs) &&
    template.decayMs > 0
  );
}

// ---------------------------------------------------------------------------
// Small numeric helpers
// ---------------------------------------------------------------------------

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

function mad(values: number[], med: number): number {
  return median(values.map((v) => Math.abs(v - med)));
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

// ---------------------------------------------------------------------------
// FFT (radix-2, iterative) over a Hann-windowed segment
// ---------------------------------------------------------------------------

function powerSpectrum(segment: Float32Array): Float64Array {
  const n = FFT_SIZE;
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  const len = Math.min(segment.length, n);
  for (let i = 0; i < len; i++) {
    const hann = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (n - 1)));
    re[i] = segment[i] * hann;
  }
  // Bit-reversal permutation
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i]; re[i] = re[j]; re[j] = tr;
      const ti = im[i]; im[i] = im[j]; im[j] = ti;
    }
  }
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1;
    const angle = (-2 * Math.PI) / size;
    const wRe = Math.cos(angle);
    const wIm = Math.sin(angle);
    for (let start = 0; start < n; start += size) {
      let curRe = 1;
      let curIm = 0;
      for (let k = 0; k < half; k++) {
        const a = start + k;
        const b = start + k + half;
        const vRe = re[b] * curRe - im[b] * curIm;
        const vIm = re[b] * curIm + im[b] * curRe;
        re[b] = re[a] - vRe;
        im[b] = im[a] - vIm;
        re[a] += vRe;
        im[a] += vIm;
        const nextRe = curRe * wRe - curIm * wIm;
        curIm = curRe * wIm + curIm * wRe;
        curRe = nextRe;
      }
    }
  }
  const power = new Float64Array(n / 2);
  for (let i = 0; i < n / 2; i++) {
    power[i] = re[i] * re[i] + im[i] * im[i];
  }
  return power;
}

// ---------------------------------------------------------------------------
// Feature extraction
// ---------------------------------------------------------------------------

/**
 * Features of one transient, from a window of raw PCM whose peak is at
 * `peakOffset` samples from the window start. The analysis segment for
 * the spectrum starts FEATURE_PRE_PEAK_SAMPLES before the peak.
 */
export function computeFeatures(
  window: Float32Array,
  peakOffset: number,
  sampleRate: number,
): ClickFeatures {
  const safeRate = Math.max(8000, Number.isFinite(sampleRate) ? sampleRate : 48000);
  let peak = 0;
  let sumSq = 0;
  let count = 0;
  for (let i = 0; i < window.length; i++) {
    const v = window[i];
    if (Number.isFinite(v)) {
      const a = Math.abs(v);
      if (a > peak) peak = a;
      sumSq += v * v;
      count++;
    }
  }
  const rms = count > 0 ? Math.sqrt(sumSq / count) : 0;
  const crestFactor = rms > 1e-9 ? peak / rms : 0;

  // Duration: span around the peak where 16-sample block maxima stay
  // above 20% of the peak (the transient's audible body).
  const block = 16;
  const blockMax = (start: number): number => {
    let m = 0;
    for (let i = Math.max(0, start); i < Math.min(window.length, start + block); i++) {
      const a = Math.abs(window[i]);
      if (a > m) m = a;
    }
    return m;
  };
  const thresh = peak * 0.2;
  let startIdx = peakOffset;
  for (let s = peakOffset - block; s >= 0; s -= block) {
    if (blockMax(s) >= thresh) startIdx = s;
    else break;
  }
  let endIdx = peakOffset;
  let belowRun = 0;
  for (let s = peakOffset; s < window.length; s += block) {
    if (blockMax(s) >= thresh) {
      endIdx = s + block;
      belowRun = 0;
    } else if (++belowRun >= 2) {
      break;
    }
  }
  const durationSec = Math.max(0, (endIdx - startIdx) / safeRate);

  // Spectrum over the segment beginning FEATURE_PRE_PEAK_SAMPLES
  // before the peak.
  const segStart = peakOffset - FEATURE_PRE_PEAK_SAMPLES;
  const segment = new Float32Array(FFT_SIZE);
  for (let i = 0; i < FFT_SIZE; i++) {
    const idx = segStart + i;
    segment[i] = idx >= 0 && idx < window.length ? window[idx] : 0;
  }
  const power = powerSpectrum(segment);
  const binHz = safeRate / FFT_SIZE;
  let total = 0;
  let high = 0;
  let weighted = 0;
  for (let bin = 1; bin < power.length; bin++) {
    const freq = bin * binHz;
    if (freq < 100) continue;
    const p = power[bin];
    total += p;
    weighted += freq * p;
    if (freq >= HIGH_BAND_HZ) high += p;
  }
  const highBandFraction = total > 1e-12 ? high / total : 0;
  const centroidHz = total > 1e-12 ? weighted / total : 0;

  // The feature window is far too short to judge sustain (it ends
  // ~20 ms after the peak); callers with a longer buffer fill this
  // in via computeSustainRatio. 0 = "not measurable here".
  return {
    peak,
    rms,
    crestFactor,
    durationSec,
    highBandFraction,
    centroidHz,
    sustainRatio: 0,
  };
}

/**
 * Sustain ratio at a peak in a longer buffer: RMS 40–90 ms after
 * the peak over RMS around the peak (−5 ms to +20 ms). A click —
 * even one ringing in an echoing room — has decayed well below its
 * body by 40–90 ms; speech, rustle and noise are still sounding.
 * Returns 0 when the buffer does not extend 90 ms past the peak
 * (sustain cannot be shown either way).
 */
export function computeSustainRatio(
  pcm: Float32Array,
  sampleRate: number,
  peakIdx: number,
): number {
  const safeRate = Math.max(8000, Number.isFinite(sampleRate) ? sampleRate : 48000);
  const bodyStart = Math.max(0, peakIdx - Math.round(0.005 * safeRate));
  const bodyEnd = Math.min(pcm.length, peakIdx + Math.round(0.02 * safeRate));
  const lateStart = peakIdx + Math.round(0.04 * safeRate);
  const lateEnd = peakIdx + Math.round(0.09 * safeRate);
  if (lateEnd > pcm.length || bodyEnd <= bodyStart) return 0;
  const rmsOf = (from: number, to: number): number => {
    let sumSq = 0;
    for (let i = from; i < to; i++) {
      const v = pcm[i];
      if (Number.isFinite(v)) sumSq += v * v;
    }
    return Math.sqrt(sumSq / Math.max(1, to - from));
  };
  const body = rmsOf(bodyStart, bodyEnd);
  if (body < 1e-6) return 0;
  return Math.min(1.5, rmsOf(lateStart, lateEnd) / body);
}

/**
 * Features for the transient whose peak is at `peakIdx` in a longer
 * PCM buffer (calibration analysis, where the whole capture exists).
 */
export function extractFeaturesAt(
  pcm: Float32Array,
  sampleRate: number,
  peakIdx: number,
): ClickFeatures {
  const start = peakIdx - FEATURE_PRE_PEAK_SAMPLES - 256;
  const length = FEATURE_WINDOW_SAMPLES + 512;
  const window = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    const idx = start + i;
    window[i] = idx >= 0 && idx < pcm.length ? pcm[idx] : 0;
  }
  const features = computeFeatures(window, peakIdx - start, sampleRate);
  features.sustainRatio = computeSustainRatio(pcm, sampleRate, peakIdx);
  return features;
}

// ---------------------------------------------------------------------------
// Transient event finding (calibration captures)
// ---------------------------------------------------------------------------

/**
 * Finds transient events in a raw capture: the capture is high-passed
 * at 3 kHz, reduced to 5 ms peak bins, and local maxima well above the
 * median bin level become events (refined to the raw peak sample).
 * Returns raw-sample indices of event peaks.
 */
export function findTransientEvents(
  pcm: Float32Array,
  sampleRate: number,
  options?: { minPeak?: number; skipStartSec?: number; band?: 'high' | 'raw' },
): number[] {
  const safeRate = Math.max(8000, Number.isFinite(sampleRate) ? sampleRate : 48000);
  if (pcm.length === 0) return [];
  // 'high' finds click-like transients in the high-passed signal.
  // 'raw' finds loud events (syllables, plosives) in the unfiltered
  // signal — speech is low-frequency dominant, so a high-passed
  // finder can see almost nothing of it and must not be used to
  // "prove" speech separation.
  let filtered: Float32Array;
  if (options?.band === 'raw') {
    filtered = pcm;
  } else {
    const hpf = new ButterworthHighPass4th(safeRate, HIGH_BAND_HZ);
    filtered = new Float32Array(pcm.length);
    hpf.processBuffer(pcm, filtered);
  }

  const binSamples = Math.max(1, Math.round(safeRate * 0.005));
  const binCount = Math.floor(filtered.length / binSamples);
  if (binCount < 4) return [];
  const binPeak = new Float64Array(binCount);
  for (let b = 0; b < binCount; b++) {
    let m = 0;
    const base = b * binSamples;
    for (let i = 0; i < binSamples; i++) {
      const a = Math.abs(filtered[base + i]);
      if (a > m) m = a;
    }
    binPeak[b] = m;
  }
  const noise = median([...binPeak]);
  const threshold = Math.max(
    options?.minPeak ?? 0.02,
    noise * (options?.band === 'raw' ? 2.5 : 6),
  );
  const minSeparationBins = Math.round(
    (MIN_EVENT_SEPARATION_SEC * safeRate) / binSamples,
  );
  const skipBins = Math.floor(((options?.skipStartSec ?? 0) * safeRate) / binSamples);

  const events: number[] = [];
  let lastEventBin = -Infinity;
  // Skip the first 20 ms: HPF startup settling.
  const startBin = Math.max(skipBins, Math.ceil((0.02 * safeRate) / binSamples));
  for (let b = startBin; b < binCount; b++) {
    if (binPeak[b] <= threshold) continue;
    if (b - lastEventBin < minSeparationBins) {
      // Same event: keep the larger bin as the event's centre.
      if (events.length > 0 && binPeak[b] > binPeak[lastEventBin]) {
        events[events.length - 1] = refinePeak(pcm, b, binSamples);
        lastEventBin = b;
      }
      continue;
    }
    // Local maximum over ±2 bins so one transient yields one event.
    let isMax = true;
    for (let o = -2; o <= 2; o++) {
      const j = b + o;
      if (j >= 0 && j < binCount && binPeak[j] > binPeak[b]) {
        isMax = false;
        break;
      }
    }
    if (!isMax) continue;
    events.push(refinePeak(pcm, b, binSamples));
    lastEventBin = b;
  }
  return events;
}

function refinePeak(pcm: Float32Array, bin: number, binSamples: number): number {
  const start = Math.max(0, bin * binSamples - binSamples);
  const end = Math.min(pcm.length, bin * binSamples + binSamples * 2);
  let best = bin * binSamples;
  let bestVal = 0;
  for (let i = start; i < end; i++) {
    const a = Math.abs(pcm[i]);
    if (a > bestVal) {
      bestVal = a;
      best = i;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// The match rule
// ---------------------------------------------------------------------------

export interface ClickMatchResult {
  match: boolean;
  /** Human-readable reasons for rejection (empty when match). */
  reasons: string[];
}

/**
 * The detection criterion with a template: every axis must pass.
 * `toleranceScale` (from the sensitivity control) widens (>1) or
 * narrows (<1) the spectral/level/shape tolerances around the
 * template — it never disables an axis.
 */
export function matchClickTemplate(
  features: ClickFeatures,
  template: ClickTemplate,
  toleranceScale = 1,
): ClickMatchResult {
  const scale = clamp(
    Number.isFinite(toleranceScale) ? toleranceScale : 1,
    0.4,
    2,
  );
  const reasons: string[] = [];

  const peakFloor = template.peakFloor / Math.sqrt(scale);
  if (features.peak < peakFloor) {
    reasons.push(
      `peak ${features.peak.toFixed(3)} below click level floor ${peakFloor.toFixed(3)}`,
    );
  }
  // The ceiling only ever relaxes with tolerance: narrowing the
  // tolerance must not push the ceiling below the clicks' own level
  // (a strong, clean calibration recommends a low sensitivity, and
  // the template must still accept the clicks it was built from).
  const peakCeiling = template.peakCeiling * Math.max(1, scale);
  if (features.peak > peakCeiling) {
    reasons.push(
      `peak ${features.peak.toFixed(3)} above click level ceiling ${peakCeiling.toFixed(3)}`,
    );
  }
  const highMin = template.highBandFractionMin - (scale - 1) * 0.05;
  if (features.highBandFraction < highMin) {
    reasons.push(
      `high-band fraction ${features.highBandFraction.toFixed(2)} below template floor ${highMin.toFixed(2)} (low-frequency dominant: speech-like)`,
    );
  }
  const centroidMin = template.centroidMinHz / Math.sqrt(scale);
  if (features.centroidHz < centroidMin) {
    reasons.push(
      `spectral centroid ${Math.round(features.centroidHz)} Hz below template floor ${Math.round(centroidMin)} Hz`,
    );
  }
  const crestMin = template.crestMin / Math.sqrt(scale);
  if (features.crestFactor < crestMin) {
    reasons.push(
      `crest factor ${features.crestFactor.toFixed(1)} below template floor ${crestMin.toFixed(1)} (sustained, not transient)`,
    );
  }
  const durationMax = template.durationMaxSec * scale;
  if (features.durationSec > durationMax) {
    reasons.push(
      `duration ${(features.durationSec * 1000).toFixed(0)} ms above template ceiling ${(durationMax * 1000).toFixed(0)} ms (sustained, not a click)`,
    );
  }
  // Sustain: a candidate that is still sounding 40–90 ms after its
  // peak is not a click, whatever its spectrum. This is the axis a
  // sustained sound's onset candidate (the only one it can produce
  // — the detector re-arms only after quiet) fails on.
  if (
    Number.isFinite(features.sustainRatio) &&
    features.sustainRatio > 0 &&
    Number.isFinite(template.sustainMaxRatio)
  ) {
    const sustainMax = Math.min(
      0.95,
      template.sustainMaxRatio * Math.sqrt(scale),
    );
    if (features.sustainRatio > sustainMax) {
      reasons.push(
        `sustain ratio ${features.sustainRatio.toFixed(2)} above template ceiling ${sustainMax.toFixed(2)} (still sounding after the peak: sustained, not a click)`,
      );
    }
  }
  return { match: reasons.length === 0, reasons };
}

// ---------------------------------------------------------------------------
// Template construction + separation check
// ---------------------------------------------------------------------------

export interface TemplateBuildResult {
  template: ClickTemplate | null;
  clickFeatures: ClickFeatures[];
  /** Per-click measured decay (seconds), parallel to clickFeatures. */
  clickDecaysSec: number[];
  /**
   * Sounds that were recorded but NOT used: captures whose sound
   * failed the click shape gate, and heard clicks excluded by the
   * consistency cluster. Disclosed to the student in the verdict.
   */
  excludedCount: number;
  speechFeatures: ClickFeatures[];
  /** True only when a template exists AND the speech sample cannot trip it. */
  separationOk: boolean;
  /** Plain-language verdict for the student (success summary or what to change). */
  separationMessage: string;
  speechMatches: number;
  speechPeakMax: number;
  speechHighBandMax: number;
}

const MIN_CLICKS = 4;

/** One prompted click's capture: the PCM of a single-click window. */
export interface ClickCapturePcm {
  pcm: Float32Array;
  sampleRate: number;
}

/**
 * The capture-time shape gate: the highest sustain ratio a
 * prompted capture may have and still count as a click. A
 * sustained sound — a rustle, a cough, speech — is still sounding
 * 40–90 ms after its peak and fails here, at capture time, so the
 * calibration re-prompts instead of storing it as a click.
 */
export const CAPTURE_SUSTAIN_MAX = 0.8;

export interface PromptClickAnalysis {
  /** A click-like sound was heard: an event that passes the shape gate. */
  heard: boolean;
  /** Any transient event was found (used for exclusion disclosure). */
  hadEvent: boolean;
  features: ClickFeatures | null;
  decaySec: number;
}

/**
 * Analyses one prompted click's capture: its first transient event
 * is the candidate click. (The event finder merges a physical
 * double snap within 150 ms.) The decay walk is bounded by the
 * next FULL-STRENGTH event, if any — the finder also reports the
 * click's own echo tail as weak later events, and those are the
 * ring being measured, not a bound on it. The candidate counts as
 * a click only if it is transient-shaped: crest, duration, level —
 * and NOT sustained (the sustain gate above).
 */
export function analysePromptCapture(
  capture: ClickCapturePcm,
): PromptClickAnalysis {
  const rate = Math.max(
    8000,
    Number.isFinite(capture.sampleRate) ? capture.sampleRate : 48000,
  );
  const events = findTransientEvents(capture.pcm, rate);
  if (events.length === 0) {
    return { heard: false, hadEvent: false, features: null, decaySec: 0 };
  }
  const peakIdx = events[0];
  const features = extractFeaturesAt(capture.pcm, rate, peakIdx);
  let stopIdx: number | undefined;
  for (const idx of events.slice(1)) {
    const later = extractFeaturesAt(capture.pcm, rate, idx);
    if (later.peak >= features.peak * 0.5) {
      stopIdx = idx;
      break;
    }
  }
  const decaySec = measureClickDecay(capture.pcm, rate, peakIdx, {
    stopIdx,
  }).decaySec;
  const heard =
    features.crestFactor >= 3 &&
    features.durationSec <= 0.12 &&
    features.peak >= 0.02 &&
    features.sustainRatio <= CAPTURE_SUSTAIN_MAX;
  return { heard, hadEvent: true, features, decaySec };
}

interface ClickPair {
  features: ClickFeatures;
  decaySec: number;
}

function pairMedians(pairs: ClickPair[]): {
  peak: number;
  highBandFraction: number;
  centroidHz: number;
  durationSec: number;
  decaySec: number;
} {
  return {
    peak: median(pairs.map((p) => p.features.peak)),
    highBandFraction: median(pairs.map((p) => p.features.highBandFraction)),
    centroidHz: median(pairs.map((p) => p.features.centroidHz)),
    durationSec: median(pairs.map((p) => p.features.durationSec)),
    decaySec: median(pairs.map((p) => p.decaySec)),
  };
}

/**
 * The consistency cluster: the clicks admitted to the template
 * must be mutually consistent as ONE clicker's clicks — level,
 * spectrum, duration and decay all near the group's medians. A
 * sound that is not the clicker (a rustle that slipped the shape
 * gate, a tap, a much softer click) sits outside the dominant
 * cluster on at least one axis and is excluded. One refinement
 * pass: medians are recomputed from the survivors and the full set
 * is re-tested against them.
 */
function dominantClickCluster(pairs: ClickPair[]): ClickPair[] {
  if (pairs.length === 0) return [];
  const consistentWith = (
    p: ClickPair,
    med: ReturnType<typeof pairMedians>,
  ): boolean =>
    p.features.peak >= med.peak * 0.45 &&
    p.features.peak <= med.peak * 2.2 &&
    p.features.highBandFraction >= med.highBandFraction - 0.18 &&
    p.features.centroidHz >= med.centroidHz * 0.55 &&
    p.features.centroidHz <= med.centroidHz * 1.8 &&
    p.features.durationSec <=
      Math.max(med.durationSec * 3, med.durationSec + 0.03) &&
    p.decaySec <= Math.max(med.decaySec * 2, med.decaySec + 0.25) &&
    p.decaySec >= med.decaySec * 0.25;
  let cluster = pairs.filter((p) => consistentWith(p, pairMedians(pairs)));
  if (cluster.length > 0 && cluster.length < pairs.length) {
    const refined = pairs.filter((p) => consistentWith(p, pairMedians(cluster)));
    if (refined.length >= cluster.length) cluster = refined;
  }
  return cluster;
}

export function buildClickTemplate(
  clickCaptures: ClickCapturePcm[],
  speechPcm: Float32Array | null,
): TemplateBuildResult {
  const safeRate = Math.max(
    8000,
    Number.isFinite(clickCaptures[0]?.sampleRate)
      ? (clickCaptures[0]?.sampleRate as number)
      : 48000,
  );

  const analyses = clickCaptures.map(analysePromptCapture);
  const soundedCaptures = analyses.filter((a) => a.hadEvent).length;
  const heardPairs: ClickPair[] = analyses
    .filter((a) => a.heard && a.features)
    .map((a) => ({ features: a.features as ClickFeatures, decaySec: a.decaySec }));
  const usablePairs = dominantClickCluster(heardPairs);
  const usable = usablePairs.map((p) => p.features);
  const usableDecays = usablePairs.map((p) => p.decaySec);
  const excludedCount = Math.max(0, soundedCaptures - usable.length);

  const speechEvents =
    speechPcm && speechPcm.length > 0
      ? findTransientEvents(speechPcm, safeRate, {
          minPeak: 0.015,
          skipStartSec: SPEECH_GUARD_SEC,
          band: 'raw',
        })
      : [];
  const speechFeatures = speechEvents.map((idx) =>
    extractFeaturesAt(speechPcm as Float32Array, safeRate, idx),
  );
  const speechPeakMax = speechFeatures.reduce((m, f) => Math.max(m, f.peak), 0);
  const speechHighBandMax = speechFeatures.reduce(
    (m, f) => Math.max(m, f.highBandFraction),
    0,
  );

  const base: TemplateBuildResult = {
    template: null,
    clickFeatures: usable,
    clickDecaysSec: usableDecays,
    excludedCount,
    speechFeatures,
    separationOk: false,
    separationMessage: '',
    speechMatches: 0,
    speechPeakMax,
    speechHighBandMax,
  };

  if (usable.length < MIN_CLICKS) {
    base.separationMessage =
      excludedCount > 0
        ? `Only ${usable.length} of the sounds recorded were consistent clicks of one clicker; ` +
          `${MIN_CLICKS} are needed. ${excludedCount} sound(s) were not used — they did not match ` +
          'your other clicks. Click firmly with the same clicker, once, each time ClickRec asks, ' +
          'and keep other sounds — rustling, tapping, speech — out of the click step.'
        : `Only ${usable.length} clear click(s) were heard; ${MIN_CLICKS} are needed. ` +
          'Hold the clicker at its normal distance and click firmly, once, each time ClickRec asks.';
    return base;
  }

  const peaks = usable.map((f) => f.peak);
  const highFracs = usable.map((f) => f.highBandFraction);
  const centroids = usable.map((f) => f.centroidHz);
  const crests = usable.map((f) => f.crestFactor);
  const durations = usable.map((f) => f.durationSec);

  const peakMedian = median(peaks);
  const highMedian = median(highFracs);
  const highMad = mad(highFracs, highMedian);
  const centroidMedian = median(centroids);
  const crestMedian = median(crests);
  const durationMedian = median(durations);

  // Decay: the guard must cover the LONGEST ring heard in this
  // room (a robust high statistic over the calibration clicks —
  // the maximum), plus a safety margin, capped.
  const decayMeasuredMs = Math.round(
    Math.max(0, ...usableDecays) * 1000,
  );
  const decayMs = Math.min(
    DECAY_GUARD_CAP_MS,
    Math.ceil(decayMeasuredMs * DECAY_MARGIN_FACTOR) + DECAY_MARGIN_MS,
  );
  // Sustain ceiling: the clicks' own worst sustain ratio, widened.
  const sustainMaxRatio = clamp(
    Math.max(0, ...usable.map((f) => f.sustainRatio)) * 1.35 + 0.08,
    0.4,
    0.85,
  );

  const template: ClickTemplate = {
    version: 2,
    clickCount: usable.length,
    peakMedian,
    peakFloor: Math.max(0.02, peakMedian * 0.45),
    peakCeiling: Math.min(1, peakMedian * 2.2 + 0.05),
    highBandFractionMedian: highMedian,
    highBandFractionMin: clamp(
      highMedian - Math.max(0.15, 4 * highMad),
      0.05,
      0.95,
    ),
    centroidMedianHz: centroidMedian,
    centroidMinHz: Math.max(800, centroidMedian * 0.55),
    crestMedian,
    crestMin: Math.max(3.5, crestMedian * 0.45),
    durationMedianSec: durationMedian,
    durationMaxSec: clamp(Math.max(0.03, durationMedian * 3), 0.03, 0.09),
    decayMeasuredMs,
    decayMs,
    sustainMaxRatio,
  };
  base.template = template;

  // --- Separation: the student's own speech must not trip the rule ---
  if (peakMedian < 0.05) {
    base.separationMessage =
      'Your clicks are very quiet (peak below −26 dB). Move the clicker closer to the microphone, ' +
      'or the microphone closer to you, and calibrate again — at this level your voice would compete with the click.';
    return base;
  }
  if (!speechPcm || speechPcm.length === 0) {
    base.separationMessage =
      'No speech sample was captured, so ClickRec cannot prove your voice will not trip the detector. ' +
      'Calibrate again and include the speech step.';
    return base;
  }

  if (speechFeatures.length === 0 || speechPeakMax < 0.08) {
    // A near-silent speech sample proves nothing: separation must be
    // demonstrated against the student's real voice, not against
    // an empty capture.
    base.separationMessage =
      'Your speech sample was too quiet to test against (peak ' +
      `${speechPeakMax.toFixed(2)}). Speak at your normal recording volume during the speech step, ` +
      'at the distance you will record from, and calibrate again.';
    return base;
  }

  let matches = 0;
  for (const f of speechFeatures) {
    if (matchClickTemplate(f, template, 1).match) matches++;
  }
  base.speechMatches = matches;

  // Spectral margin: the loudest speech events (those anywhere near
  // the click level floor) must stay clearly below the template's
  // high-band floor.
  const loudSpeech = speechFeatures.filter(
    (f) => f.peak >= template.peakFloor * 0.7,
  );
  const loudSpeechHighMax = loudSpeech.reduce(
    (m, f) => Math.max(m, f.highBandFraction),
    0,
  );
  if (matches > 0) {
    base.separationMessage =
      'Your voice can imitate your clicker under this calibration: ' +
      `${matches} sound(s) in your speech sample matched the click template. ` +
      'Move the clicker closer to the microphone (or the microphone closer to the clicker), ' +
      'keep your voice at its normal distance, and calibrate again.';
    return base;
  }
  if (loudSpeech.length > 0 && loudSpeechHighMax > template.highBandFractionMin - 0.08) {
    base.separationMessage =
      'Your voice comes too close to your clicker\u2019s spectrum: loud speech reaches a high-frequency ' +
      'share within 0.08 of the click floor. Move the clicker closer to the microphone, ' +
      'or speak farther from it, and calibrate again.';
    return base;
  }

  base.separationOk = true;
  base.separationMessage =
    `Calibration accepted: ${usable.length} clicks recorded; your speech sample ` +
    `(${speechFeatures.length} loud sound(s), peak ${speechPeakMax.toFixed(2)}) cannot match the click template. ` +
    `Your click rings for about ${decayMeasuredMs} ms in this room; while monitoring, that much ` +
    `sound after every click is discarded, so the click and its echo never reach your recording.` +
    (excludedCount > 0
      ? ` ${excludedCount} sound(s) were not used — they did not match your other clicks.`
      : '');
  return base;
}
