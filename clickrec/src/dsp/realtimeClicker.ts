import type {
  CalibrationResult,
  ClickerDetection,
  ClickerTelemetry,
  ClickTemplate,
  RealtimeClickerConfig,
} from '../types/clickrec';
import { ButterworthHighPass4th } from './butterworth';
import {
  computeFeatures,
  computeSustainRatio,
  matchClickTemplate,
} from './clickTemplate';

export const ENVELOPE_BIN_DURATION_SEC = 0.005;
export const DOUBLE_SNAP_REFRACTORY_SEC = 0.225;
export const CANDIDATE_HPF_CUTOFFS_HZ = [3000, 4000, 5000, 6000, 7500] as const;
export const DEFAULT_HPF_CUTOFF_HZ = 5000;
export const DEFAULT_CLICKER_SENSITIVITY = 0.55;

const RING_SIZE = 22;
const EXCLUDED_NEWEST_BINS = 2;
const MIN_WARMUP_BINS = 4;
const EPS = 1e-6;
const REFRACTORY_EPS_SEC = 1e-9;

// Template-match path (active once calibration has supplied a
// template): candidates are generated loosely and decided ~110 ms
// later, once enough of the transient has been captured to extract
// its features — including the sustain axis, which needs the
// 40–90 ms post-peak window — by matchClickTemplate. The raw ring
// holds ~170 ms at 48 kHz — comfortably more than a click plus its
// forward window. Span boundaries are computed from the click's
// onset time and the session's guard intervals, so the decision
// latency does not move any boundary.
// Candidate generation is ONSET-GATED: it re-arms only after the
// signal has sat below half the template's click floor for
// REARM_QUIET_BINS consecutive bins (~30 ms of quiet). A sustained
// sound can therefore produce at most ONE candidate — its onset —
// and that candidate then fails the sustain axis; the middle of a
// long noise burst can never generate fresh candidates.
const RAW_RING_SIZE = 8192;
const CANDIDATE_REFRACTORY_SEC = 0.09;
const CANDIDATE_MIN_CREST = 3;
const FEATURE_DELAY_SEC = 0.11;
const REARM_QUIET_BINS = 6;
const FEATURE_WINDOW_BACK_SAMPLES = 1200;
const FEATURE_WINDOW_LENGTH = 1536;

interface PendingCandidate {
  timeSec: number;
  sampleIdx: number;
  deadlineSample: number;
  localRms: number;
}

/** Sensitivity widens/narrows the template tolerances; it never
 *  disables an axis of the match. 0.55 (default) → scale 1. The
 *  band is deliberately modest (0.7–1.4): the sensitivity a
 *  calibration recommends describes the old level/crest trigger's
 *  operating point, and a strong clean click recommends a low
 *  sensitivity — that must not make the template match brittle. */
function toleranceScaleForSensitivity(sensitivity: number): number {
  return Math.min(1.4, Math.max(0.7, 1 + (sensitivity - 0.55) * 0.8));
}

function clampSensitivity(sensitivity: number): number {
  if (!Number.isFinite(sensitivity)) return DEFAULT_CLICKER_SENSITIVITY;
  return Math.min(1, Math.max(0, sensitivity));
}

function computeCrestThreshold(clampedSens: number): number {
  return 11.5 - clampedSens * 7.2;
}

function computeNoiseFloor(baselineRms: number, clampedSens: number): number {
  const safeBaseline = Number.isFinite(baselineRms) ? Math.max(0, baselineRms) : 0;
  const baseFloor = Math.max(0.012, safeBaseline * 3.0);
  return baseFloor * (1.8 - clampedSens * 1.25);
}

/**
 * Causal real-time dog-training clicker detector designed for streaming
 * 128-sample Web Audio render quanta with zero per-sample allocations.
 *
 * Uses a 4th-order Butterworth HPF, 5 ms peak/energy bins, a 22-bin past-only
 * circular ring buffer (excluding the newest 2 bins so a click transient does
 * not inflate its own local RMS background), and immediate onset triggering
 * with a 225 ms double-snap refractory merge window.
 */
export class RealtimeClickerDetector {
  readonly sampleRate: number;

  private cutoffHz: number;
  private sensitivity: number;
  private baselineRms: number;
  private crestThreshold: number;
  private noiseFloor: number;

  private hpf: ButterworthHighPass4th;
  private readonly envSamplesPerBin: number;

  // Partial 5 ms bin accumulators preserved across arbitrary chunk boundaries
  private envPeak = 0;
  private envSumSq = 0;
  private envCount = 0;

  // 22-bin circular ring buffer of past hpEnergy values (zero allocation)
  private readonly ringBuffer = new Float64Array(RING_SIZE);
  private ringIdx = 0;
  private ringCount = 0;

  // Continuous sample/time tracking, refractory, and mute gate
  private totalSamples = 0;
  private timeBaseOriginSec = 0;
  private timeBaseStartSample = 0;
  private currentTimeSec = 0;
  private hasTimeBase = false;
  private pendingMuteSec = 0;
  private lastTriggerTimeSec = -Infinity;
  private muteUntilSec = -Infinity;

  // Template-match state: the recorded template (null = legacy
  // level/crest trigger), the raw-sample ring used for feature
  // extraction, and at most one pending candidate awaiting its
  // forward window.
  private template: ClickTemplate | null;
  private templateTolerance: number;
  private readonly rawRing = new Float32Array(RAW_RING_SIZE);
  private pendingCandidate: PendingCandidate | null = null;
  // Onset gating for the template path: candidates may only be
  // generated while armed, and the detector arms only after
  // REARM_QUIET_BINS consecutive quiet bins. Generating a candidate
  // disarms until the signal falls quiet again.
  private candidateArmed = false;
  private quietBinCount = 0;
  private lastCandidateTimeSec = -Infinity;

  private lastTelemetry: ClickerTelemetry;

  constructor(config: RealtimeClickerConfig) {
    this.sampleRate = Math.max(
      8000,
      Number.isFinite(config.sampleRate) ? config.sampleRate : 48000,
    );
    this.cutoffHz =
      config.cutoffHz !== undefined && Number.isFinite(config.cutoffHz)
        ? config.cutoffHz
        : DEFAULT_HPF_CUTOFF_HZ;
    this.sensitivity = clampSensitivity(
      config.sensitivity ?? DEFAULT_CLICKER_SENSITIVITY,
    );
    this.baselineRms =
      config.baselineRms !== undefined && Number.isFinite(config.baselineRms)
        ? Math.max(0, config.baselineRms)
        : 0;
    this.crestThreshold = computeCrestThreshold(this.sensitivity);
    this.noiseFloor = computeNoiseFloor(this.baselineRms, this.sensitivity);
    this.template = config.template ?? null;
    this.templateTolerance = toleranceScaleForSensitivity(this.sensitivity);

    this.hpf = new ButterworthHighPass4th(this.sampleRate, this.cutoffHz);
    this.envSamplesPerBin = Math.max(
      1,
      Math.round(this.sampleRate * ENVELOPE_BIN_DURATION_SEC),
    );

    this.lastTelemetry = {
      peak: 0,
      crestFactor: 0,
      threshold: this.crestThreshold,
      noiseFloor: this.noiseFloor,
      muted: false,
    };
  }

  updateConfig(partial: Partial<Omit<RealtimeClickerConfig, 'sampleRate'>>): void {
    if (
      partial.cutoffHz !== undefined &&
      Number.isFinite(partial.cutoffHz) &&
      partial.cutoffHz !== this.cutoffHz
    ) {
      this.cutoffHz = partial.cutoffHz;
      this.hpf = new ButterworthHighPass4th(this.sampleRate, this.cutoffHz);
      // Clear partial bin and ring buffer on cutoff change so filter step
      // response and cross-cutoff energy mismatch cannot cause false triggers.
      this.envPeak = 0;
      this.envSumSq = 0;
      this.envCount = 0;
      this.ringBuffer.fill(0);
      this.ringIdx = 0;
      this.ringCount = 0;
    }
    if (partial.sensitivity !== undefined) {
      this.sensitivity = clampSensitivity(partial.sensitivity);
    }
    if (partial.baselineRms !== undefined) {
      this.baselineRms = Number.isFinite(partial.baselineRms)
        ? Math.max(0, partial.baselineRms)
        : 0;
    }
    if (partial.template !== undefined) {
      this.template = partial.template ?? null;
      // A new template invalidates any candidate gathered under the old one.
      this.pendingCandidate = null;
    }

    this.crestThreshold = computeCrestThreshold(this.sensitivity);
    this.noiseFloor = computeNoiseFloor(this.baselineRms, this.sensitivity);
    this.templateTolerance = toleranceScaleForSensitivity(this.sensitivity);
    this.lastTelemetry.threshold = this.crestThreshold;
    this.lastTelemetry.noiseFloor = this.noiseFloor;
  }

  /** Whether a recorded template currently gates detections. */
  hasTemplate(): boolean {
    return this.template !== null;
  }

  /**
   * Decides a pending candidate whose forward window has been
   * captured: extract the transient's features from the raw ring and
   * apply the template match. Emits into `detections` on a match.
   */
  private evaluatePendingCandidate(detections: ClickerDetection[]): void {
    const pending = this.pendingCandidate;
    if (!pending || !this.template) {
      this.pendingCandidate = null;
      return;
    }
    if (this.totalSamples < pending.deadlineSample) return;
    this.pendingCandidate = null;

    const startSample = pending.sampleIdx - FEATURE_WINDOW_BACK_SAMPLES;
    const window = new Float32Array(FEATURE_WINDOW_LENGTH);
    let peakOffset = 0;
    let peakVal = 0;
    for (let i = 0; i < FEATURE_WINDOW_LENGTH; i++) {
      const sampleIdx = startSample + i;
      let v = 0;
      if (
        sampleIdx >= 0 &&
        sampleIdx < this.totalSamples &&
        sampleIdx >= this.totalSamples - RAW_RING_SIZE
      ) {
        v = this.rawRing[sampleIdx % RAW_RING_SIZE];
      }
      window[i] = v;
      const a = Math.abs(v);
      if (a > peakVal) {
        peakVal = a;
        peakOffset = i;
      }
    }
    const features = computeFeatures(window, peakOffset, this.sampleRate);
    // Sustain axis: the feature window ends ~20 ms after the peak,
    // too early to judge sustain, so measure it from the raw ring
    // over the longer span around the candidate's peak sample.
    features.sustainRatio = this.sustainRatioAtPeak(
      startSample + peakOffset,
    );
    const verdict = matchClickTemplate(
      features,
      this.template,
      this.templateTolerance,
    );
    if (verdict.match) {
      this.lastTriggerTimeSec = pending.timeSec;
      detections.push({
        timeSec: pending.timeSec,
        peak: features.peak,
        crestFactor: features.crestFactor,
        localRms: pending.localRms,
      });
    }
  }

  /**
   * Sustain ratio around an absolute peak sample index, read from
   * the raw ring: assembles the span [peak − 30 ms, peak + 115 ms]
   * and defers to computeSustainRatio. The candidate deadline
   * (FEATURE_DELAY_SEC past the onset) guarantees the forward part
   * is already in the ring.
   */
  private sustainRatioAtPeak(peakSampleIdx: number): number {
    const back = Math.round(0.03 * this.sampleRate);
    const length = Math.round(0.145 * this.sampleRate);
    const startSample = peakSampleIdx - back;
    const snapshot = new Float32Array(length);
    for (let i = 0; i < length; i++) {
      const sampleIdx = startSample + i;
      if (
        sampleIdx >= 0 &&
        sampleIdx < this.totalSamples &&
        sampleIdx >= this.totalSamples - RAW_RING_SIZE
      ) {
        snapshot[i] = this.rawRing[sampleIdx % RAW_RING_SIZE];
      }
    }
    return computeSustainRatio(snapshot, this.sampleRate, back);
  }

  muteForSec(durationSec: number): void {
    if (!Number.isFinite(durationSec) || durationSec <= 0) {
      return;
    }
    if (!this.hasTimeBase) {
      if (durationSec > this.pendingMuteSec) {
        this.pendingMuteSec = durationSec;
      }
      this.lastTelemetry.muted = true;
      return;
    }
    const targetUntil = this.currentTimeSec + durationSec;
    if (targetUntil > this.muteUntilSec) {
      this.muteUntilSec = targetUntil;
    }
    this.lastTelemetry.muted = this.currentTimeSec < this.muteUntilSec;
  }

  getTelemetry(): ClickerTelemetry {
    return {
      peak: this.lastTelemetry.peak,
      crestFactor: this.lastTelemetry.crestFactor,
      threshold: this.lastTelemetry.threshold,
      noiseFloor: this.lastTelemetry.noiseFloor,
      muted: this.pendingMuteSec > 0 || this.currentTimeSec < this.muteUntilSec,
    };
  }

  reset(): void {
    this.hpf.reset();
    this.envPeak = 0;
    this.envSumSq = 0;
    this.envCount = 0;
    this.ringBuffer.fill(0);
    this.ringIdx = 0;
    this.ringCount = 0;
    this.totalSamples = 0;
    this.timeBaseOriginSec = 0;
    this.timeBaseStartSample = 0;
    this.currentTimeSec = 0;
    this.hasTimeBase = false;
    this.pendingMuteSec = 0;
    this.lastTriggerTimeSec = -Infinity;
    this.muteUntilSec = -Infinity;
    this.rawRing.fill(0);
    this.pendingCandidate = null;
    this.candidateArmed = false;
    this.quietBinCount = 0;
    this.lastCandidateTimeSec = -Infinity;
    this.lastTelemetry = {
      peak: 0,
      crestFactor: 0,
      threshold: this.crestThreshold,
      noiseFloor: this.noiseFloor,
      muted: false,
    };
  }

  processSamples(mono: Float32Array, startTimeSec?: number): ClickerDetection[] {
    const detections: ClickerDetection[] = [];
    const len = mono.length;
    const hasExplicitStart =
      startTimeSec !== undefined && Number.isFinite(startTimeSec);

    if (len === 0) {
      if (hasExplicitStart) {
        this.timeBaseOriginSec = startTimeSec;
        this.timeBaseStartSample = this.totalSamples;
        if (!this.hasTimeBase) {
          this.currentTimeSec = startTimeSec;
          this.hasTimeBase = true;
          if (this.pendingMuteSec > 0) {
            const targetUntil = startTimeSec + this.pendingMuteSec;
            if (targetUntil > this.muteUntilSec) {
              this.muteUntilSec = targetUntil;
            }
            this.pendingMuteSec = 0;
          }
        } else {
          this.currentTimeSec = startTimeSec;
        }
        this.lastTelemetry.muted = this.currentTimeSec < this.muteUntilSec;
      } else {
        this.lastTelemetry.muted =
          this.pendingMuteSec > 0 || this.currentTimeSec < this.muteUntilSec;
      }
      return detections;
    }

    if (hasExplicitStart) {
      this.timeBaseOriginSec = startTimeSec;
      this.timeBaseStartSample = this.totalSamples;
    }

    if (!this.hasTimeBase) {
      const baseTime = hasExplicitStart ? startTimeSec : 0;
      this.timeBaseOriginSec = baseTime;
      this.timeBaseStartSample = this.totalSamples;
      this.currentTimeSec = baseTime;
      this.hasTimeBase = true;
      if (this.pendingMuteSec > 0) {
        const targetUntil = baseTime + this.pendingMuteSec;
        if (targetUntil > this.muteUntilSec) {
          this.muteUntilSec = targetUntil;
        }
        this.pendingMuteSec = 0;
      }
    }

    for (let i = 0; i < len; i++) {
      this.rawRing[this.totalSamples % RAW_RING_SIZE] = mono[i];
      const y = this.hpf.processSample(mono[i]);
      const absY = y < 0 ? -y : y;
      if (absY > this.envPeak) {
        this.envPeak = absY;
      }
      this.envSumSq += y * y;
      this.envCount++;
      this.totalSamples++;

      if (this.envCount >= this.envSamplesPerBin) {
        const binPeak = this.envPeak;
        const binEnergy = this.envSumSq / this.envCount;
        const elapsedSinceOrigin = this.totalSamples - this.timeBaseStartSample;
        const binTimeSec =
          this.timeBaseOriginSec +
          (elapsedSinceOrigin - this.envCount) / this.sampleRate;
        const binEndTimeSec =
          this.timeBaseOriginSec + elapsedSinceOrigin / this.sampleRate;

        // Reset partial bin accumulators before evaluating
        this.envPeak = 0;
        this.envSumSq = 0;
        this.envCount = 0;

        // Push completed bin energy into circular ring buffer (even while muted
        // so filter and background state remain warm)
        this.ringBuffer[this.ringIdx] = binEnergy;
        this.ringIdx = (this.ringIdx + 1) % RING_SIZE;
        if (this.ringCount < RING_SIZE) {
          this.ringCount++;
        }

        // Compute causal local RMS over past bins excluding the newest 2 bins
        const bgCount = this.ringCount - EXCLUDED_NEWEST_BINS;
        let localRms = 0;
        if (bgCount > 0) {
          let bgEnergySum = 0;
          for (let offset = EXCLUDED_NEWEST_BINS + 1; offset <= this.ringCount; offset++) {
            const idx = (this.ringIdx - offset + RING_SIZE * 2) % RING_SIZE;
            bgEnergySum += this.ringBuffer[idx];
          }
          localRms = Math.sqrt(Math.max(0, bgEnergySum / bgCount));
        }

        const crestFactor = binPeak / (localRms + EPS);
        const isMuted = binTimeSec < this.muteUntilSec;

        this.currentTimeSec = binEndTimeSec;
        this.lastTelemetry.peak = binPeak;
        this.lastTelemetry.crestFactor = crestFactor;
        this.lastTelemetry.threshold = this.crestThreshold;
        this.lastTelemetry.noiseFloor = this.noiseFloor;
        this.lastTelemetry.muted = isMuted;

        if (this.template) {
          // Onset gating (re-arm): the detector arms only after
          // ~30 ms of quiet below half the click floor. Inside a
          // sustained sound there is no such quiet, so the sound
          // yields at most its onset as a candidate.
          if (binPeak < this.template.peakFloor * 0.5) {
            this.quietBinCount++;
            if (this.quietBinCount >= REARM_QUIET_BINS) {
              this.candidateArmed = true;
            }
          } else {
            this.quietBinCount = 0;
          }
          // Template path: loose candidate generation (the template
          // match, applied ~110 ms later in evaluatePendingCandidate,
          // is the criterion — not this crest/level pre-filter).
          if (
            !isMuted &&
            this.candidateArmed &&
            this.ringCount >= MIN_WARMUP_BINS &&
            !this.pendingCandidate &&
            binPeak > this.template.peakFloor * 0.8 &&
            crestFactor > CANDIDATE_MIN_CREST &&
            binTimeSec - this.lastCandidateTimeSec >
              CANDIDATE_REFRACTORY_SEC + REFRACTORY_EPS_SEC
          ) {
            this.candidateArmed = false;
            this.quietBinCount = 0;
            this.lastCandidateTimeSec = binTimeSec;
            this.pendingCandidate = {
              timeSec: binTimeSec,
              sampleIdx: this.totalSamples,
              deadlineSample:
                this.totalSamples +
                Math.round(FEATURE_DELAY_SEC * this.sampleRate),
              localRms,
            };
          }
          this.evaluatePendingCandidate(detections);
        } else if (
          !isMuted &&
          this.ringCount >= MIN_WARMUP_BINS &&
          binPeak > this.noiseFloor &&
          crestFactor > this.crestThreshold
        ) {
          if (
            binTimeSec - this.lastTriggerTimeSec >
            DOUBLE_SNAP_REFRACTORY_SEC + REFRACTORY_EPS_SEC
          ) {
            this.lastTriggerTimeSec = binTimeSec;
            detections.push({
              timeSec: binTimeSec,
              peak: binPeak,
              crestFactor,
              localRms,
            });
          }
        }
      }
    }

    // A candidate whose forward window completes between bins (or at
    // the end of a large chunk) is still decided in this call.
    if (this.template) {
      this.evaluatePendingCandidate(detections);
    }

    this.currentTimeSec =
      this.timeBaseOriginSec +
      (this.totalSamples - this.timeBaseStartSample) / this.sampleRate;
    this.lastTelemetry.muted = this.currentTimeSec < this.muteUntilSec;

    return detections;
  }
}

/**
 * Calibrates the clicker detector from a recorded raw mono PCM sample
 * (typically 3 seconds containing 1–2 test clicks) by sweeping candidate HPF
 * cutoffs and selecting the band that maximizes transient crest factor.
 */
export function calibrateFromPcm(
  pcm: Float32Array,
  sampleRate: number,
): CalibrationResult {
  const sampleCount = pcm.length;
  if (sampleCount === 0) {
    return {
      recommendedCutoffHz: DEFAULT_HPF_CUTOFF_HZ,
      recommendedSensitivity: DEFAULT_CLICKER_SENSITIVITY,
      baselineRms: 0,
      peakDbfs: -100,
      bestCrest: 0,
      sampleCount: 0,
    };
  }

  const safeRate = Math.max(8000, Number.isFinite(sampleRate) ? sampleRate : 48000);
  const guardSamples = Math.round(safeRate * 0.04); // ±40 ms guard band
  // Skip initial 20 ms HPF startup settling transient (matching MIN_WARMUP_BINS = 4)
  // on buffers longer than 50 ms so zero-state step responses on DC bias or ambient
  // speech cannot spoof clicks; preserve warmupSamples = 0 for ultra-short buffers.
  const warmupSamples =
    sampleCount > Math.round(safeRate * 0.05) ? Math.round(safeRate * 0.02) : 0;
  const filtered = new Float32Array(sampleCount);

  let bestCutoff: number = DEFAULT_HPF_CUTOFF_HZ;
  let bestCrest = -1;
  let bestPeak = 0;
  let bestBgRms = 0;

  for (const cutoff of CANDIDATE_HPF_CUTOFFS_HZ) {
    if (cutoff >= safeRate * 0.44) {
      continue;
    }

    const hpf = new ButterworthHighPass4th(safeRate, cutoff);
    hpf.processBuffer(pcm, filtered);

    let maxVal = 0;
    let maxIdx = warmupSamples;
    for (let i = warmupSamples; i < sampleCount; i++) {
      const v = filtered[i];
      const absV = v < 0 ? -v : v;
      if (Number.isFinite(absV) && absV > maxVal) {
        maxVal = absV;
        maxIdx = i;
      }
    }

    const guardStart = maxIdx - guardSamples;
    const guardEnd = maxIdx + guardSamples;
    let bgEnergy = 0;
    let bgCount = 0;
    for (let i = warmupSamples; i < sampleCount; i++) {
      if (i < guardStart || i > guardEnd) {
        const v = filtered[i];
        if (Number.isFinite(v)) {
          bgEnergy += v * v;
          bgCount++;
        }
      }
    }

    const rawBgRms = bgCount > 0 ? Math.sqrt(Math.max(0, bgEnergy / bgCount)) : 0;
    const crest = maxVal / Math.max(1e-5, rawBgRms);

    if (crest > bestCrest) {
      bestCrest = crest;
      bestCutoff = cutoff;
      bestPeak = maxVal;
      bestBgRms = rawBgRms;
    }
  }

  if (bestCrest < 0 || bestPeak <= 1e-5) {
    const fallbackCutoff =
      DEFAULT_HPF_CUTOFF_HZ < safeRate * 0.44
        ? DEFAULT_HPF_CUTOFF_HZ
        : bestCrest >= 0
          ? bestCutoff
          : Math.min(DEFAULT_HPF_CUTOFF_HZ, Math.round(safeRate * 0.4));
    return {
      recommendedCutoffHz: fallbackCutoff,
      recommendedSensitivity: DEFAULT_CLICKER_SENSITIVITY,
      baselineRms: Number(bestBgRms.toFixed(6)),
      peakDbfs: Number((20 * Math.log10(Math.max(1e-5, bestPeak))).toFixed(1)),
      bestCrest: Number(Math.max(0, bestCrest).toFixed(2)),
      sampleCount,
    };
  }

  const targetThreshold = Math.max(4.5, Math.min(10.8, bestCrest * 0.6));
  const crestSens = (11.5 - targetThreshold) / 7.2;
  let effectiveSens = crestSens;
  if (bestPeak > 1e-5 && bestCrest >= 4.5) {
    // Ensure closed-loop computeNoiseFloor(bestBgRms, recommendedSensitivity)
    // stays below bestPeak * 0.65 so clean quiet-room / distant clicks remain
    // detectable after applying calibration.
    const baseFloor = Math.max(0.012, bestBgRms * 3.0);
    const minFloorSens = (1.8 - (bestPeak * 0.65) / baseFloor) / 1.25;
    effectiveSens = Math.max(crestSens, minFloorSens);
  }
  const recommendedSensitivity = Number(
    Math.min(0.95, Math.max(0.15, effectiveSens)).toFixed(2),
  );
  const peakDbfs = Number(
    (20 * Math.log10(Math.max(1e-5, bestPeak))).toFixed(1),
  );

  return {
    recommendedCutoffHz: bestCutoff,
    recommendedSensitivity,
    baselineRms: Number(bestBgRms.toFixed(6)),
    peakDbfs,
    bestCrest: Number(bestCrest.toFixed(2)),
    sampleCount,
  };
}
