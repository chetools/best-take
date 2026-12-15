import { describe, expect, it } from 'vitest';
import { ButterworthHighPass4th } from './butterworth';
import {
  calibrateFromPcm,
  CANDIDATE_HPF_CUTOFFS_HZ,
  DEFAULT_CLICKER_SENSITIVITY,
  DEFAULT_HPF_CUTOFF_HZ,
  DOUBLE_SNAP_REFRACTORY_SEC,
  RealtimeClickerDetector,
} from './realtimeClicker';

function measureRms(samples: Float32Array, startIdx = 0): number {
  let sumSq = 0;
  const count = samples.length - startIdx;
  if (count <= 0) return 0;
  for (let i = startIdx; i < samples.length; i++) {
    sumSq += samples[i] * samples[i];
  }
  return Math.sqrt(sumSq / count);
}

function injectClickerSnap(
  pcm: Float32Array,
  sampleRate: number,
  onsetSec: number,
  opts?: { amplitude?: number; freqHz?: number; decaySamples?: number; lengthSamples?: number },
): void {
  const amplitude = opts?.amplitude ?? 0.9;
  const freqHz = opts?.freqHz ?? 7200;
  const decaySamples = opts?.decaySamples ?? 45;
  const lengthSamples = opts?.lengthSamples ?? 240;
  const start = Math.round(onsetSec * sampleRate);

  for (let k = 0; k < lengthSamples; k++) {
    const idx = start + k;
    if (idx < 0 || idx >= pcm.length) break;
    const env = Math.exp(-k / decaySamples);
    pcm[idx] += amplitude * env * Math.sin((2 * Math.PI * freqHz * k) / sampleRate);
  }
}

describe('ButterworthHighPass4th', () => {
  it('defaults cutoff to 5000 Hz and strongly attenuates 150–200 Hz while passing 7–7.5 kHz', () => {
    const sampleRate = 48000;
    const len = 4800; // 100 ms
    const low150 = new Float32Array(len);
    const low200 = new Float32Array(len);
    const high7000 = new Float32Array(len);
    const high7500 = new Float32Array(len);

    for (let i = 0; i < len; i++) {
      const t = i / sampleRate;
      low150[i] = Math.sin(2 * Math.PI * 150 * t);
      low200[i] = Math.sin(2 * Math.PI * 200 * t);
      high7000[i] = Math.sin(2 * Math.PI * 7000 * t);
      high7500[i] = Math.sin(2 * Math.PI * 7500 * t);
    }

    const hpf150 = new ButterworthHighPass4th(sampleRate);
    expect(hpf150.sampleRate).toBe(sampleRate);
    expect(hpf150.cutoffHz).toBe(5000);

    const out150 = hpf150.processBuffer(low150);
    const out200 = new ButterworthHighPass4th(sampleRate, 5000).processBuffer(low200);
    const out7000 = new ButterworthHighPass4th(sampleRate, 5000).processBuffer(high7000);
    const out7500 = new ButterworthHighPass4th(sampleRate, 5000).processBuffer(high7500);

    // Steady-state RMS over second half (input sine RMS = 1/sqrt(2) ≈ 0.7071)
    expect(measureRms(out150, len / 2)).toBeLessThan(0.005);
    expect(measureRms(out200, len / 2)).toBeLessThan(0.005);
    expect(measureRms(out7000, len / 2)).toBeGreaterThan(0.62);
    expect(measureRms(out7500, len / 2)).toBeGreaterThan(0.65);
  });

  it('exhibits -3 dB magnitude response at the configured cutoff frequency', () => {
    const sampleRate = 48000;
    const cutoffHz = 5000;
    const len = 9600; // 200 ms
    const tone = new Float32Array(len);
    for (let i = 0; i < len; i++) {
      tone[i] = Math.sin((2 * Math.PI * cutoffHz * i) / sampleRate);
    }

    const out = new ButterworthHighPass4th(sampleRate, cutoffHz).processBuffer(tone);
    const inRms = measureRms(tone, len / 2);
    const outRms = measureRms(out, len / 2);
    const gain = outRms / inRms;

    // 4th-order Butterworth has |H(fc)| = 1/sqrt(2) ≈ 0.7071
    expect(gain).toBeCloseTo(Math.SQRT1_2, 2);
  });

  it('matches processInPlace, processBuffer (allocated & preallocated), and chunked streaming', () => {
    const sampleRate = 48000;
    const input = new Float32Array(1024);
    for (let i = 0; i < input.length; i++) {
      input[i] =
        0.4 * Math.sin(i * 0.25) +
        0.3 * Math.cos(i * 0.9) +
        (i % 131 === 0 ? 0.85 : 0);
    }
    const inputSnapshot = new Float32Array(input);

    const hpfBuf = new ButterworthHighPass4th(sampleRate, 5000);
    const bufOut = hpfBuf.processBuffer(input);
    // Input must remain unmodified by processBuffer
    expect(input).toEqual(inputSnapshot);

    // Preallocated output buffer matches allocated output
    const prealloc = new Float32Array(input.length);
    const hpfPre = new ButterworthHighPass4th(sampleRate, 5000);
    const returnedPre = hpfPre.processBuffer(input, prealloc);
    expect(returnedPre).toBe(prealloc);
    for (let i = 0; i < input.length; i++) {
      expect(prealloc[i]).toBeCloseTo(bufOut[i], 6);
    }

    // Undersized output buffer safely falls back to a fresh Float32Array
    const tinyOut = new Float32Array(16);
    const hpfTiny = new ButterworthHighPass4th(sampleRate, 5000);
    const fallbackOut = hpfTiny.processBuffer(input, tinyOut);
    expect(fallbackOut).not.toBe(tinyOut);
    expect(fallbackOut.length).toBe(input.length);
    for (let i = 0; i < input.length; i++) {
      expect(fallbackOut[i]).toBeCloseTo(bufOut[i], 6);
    }

    // processInPlace matches processBuffer
    const inPlace = new Float32Array(input);
    const hpfInPlace = new ButterworthHighPass4th(sampleRate, 5000);
    hpfInPlace.processInPlace(inPlace);
    for (let i = 0; i < input.length; i++) {
      expect(inPlace[i]).toBeCloseTo(bufOut[i], 6);
    }

    // 128-sample streaming chunks match contiguous pass
    const hpfStream = new ButterworthHighPass4th(sampleRate, 5000);
    for (let offset = 0; offset < input.length; offset += 128) {
      const chunkOut = hpfStream.processBuffer(input.subarray(offset, offset + 128));
      for (let j = 0; j < chunkOut.length; j++) {
        expect(chunkOut[j]).toBeCloseTo(bufOut[offset + j], 6);
      }
    }
  });

  it('reset() clears internal state and non-finite input does not poison state', () => {
    const signal = new Float32Array(256);
    for (let i = 0; i < signal.length; i++) {
      signal[i] = Math.sin(i * 0.7) * 0.6;
    }

    const hpf = new ButterworthHighPass4th(48000, 5000);
    const firstPass = hpf.processBuffer(signal);

    // Processing without reset produces different output due to non-zero filter state
    const secondPassNoReset = hpf.processBuffer(signal);
    expect(secondPassNoReset[0]).not.toBeCloseTo(firstPass[0], 4);

    // After reset(), output matches firstPass bit-for-bit
    hpf.reset();
    const afterReset = hpf.processBuffer(signal);
    for (let i = 0; i < signal.length; i++) {
      expect(afterReset[i]).toBe(firstPass[i]);
    }

    // Non-finite sample should not poison subsequent outputs with NaN
    const yBad = hpf.processSample(Number.NaN);
    expect(Number.isFinite(yBad)).toBe(true);
    const yNext = hpf.processSample(0.5);
    expect(Number.isFinite(yNext)).toBe(true);
  });

  it('stores clamped sampleRate and cutoffHz on public readonly properties and resists Float64 Number.MAX_VALUE overflow', () => {
    const clampedLow = new ButterworthHighPass4th(0, Number.NaN);
    expect(clampedLow.sampleRate).toBe(8000);
    expect(clampedLow.cutoffHz).toBe(3600); // min(8000 * 0.45, 5000)

    const clampedHighCutoff = new ButterworthHighPass4th(8000, 20000);
    expect(clampedHighCutoff.sampleRate).toBe(8000);
    expect(clampedHighCutoff.cutoffHz).toBe(3600);

    const clampedNanRate = new ButterworthHighPass4th(Number.NaN, -500);
    expect(clampedNanRate.sampleRate).toBe(48000);
    expect(clampedNanRate.cutoffHz).toBe(20);

    // Extreme Float64 Number.MAX_VALUE overflows b1 * x to -Infinity; filter must
    // reset safely, return 0, and never poison subsequent samples with NaN.
    const hpf = new ButterworthHighPass4th(48000, 3000);
    const yMax = hpf.processSample(Number.MAX_VALUE);
    expect(yMax).toBe(0);
    expect(Number.isFinite(yMax)).toBe(true);

    const fresh = new ButterworthHighPass4th(48000, 3000);
    for (const sample of [0.25, -0.5, 0.75, -0.1]) {
      const yRecovered = hpf.processSample(sample);
      const yFresh = fresh.processSample(sample);
      expect(Number.isFinite(yRecovered)).toBe(true);
      expect(yRecovered).toBeCloseTo(yFresh, 12);
    }
  });
});

describe('RealtimeClickerDetector', () => {
  it('produces identical detections across 128-sample chunks vs contiguous processing', () => {
    const sr = 48000;
    const durSec = 5;
    const totalSamples = sr * durSec;
    const pcm = new Float32Array(totalSamples);

    // Low-frequency classroom speech bed
    for (let i = 0; i < totalSamples; i++) {
      const t = i / sr;
      pcm[i] =
        0.07 * Math.sin(2 * Math.PI * 210 * t) +
        0.025 * Math.sin(2 * Math.PI * 430 * t);
    }

    // Place clicks at arbitrary positions that straddle 128-sample quantum boundaries
    injectClickerSnap(pcm, sr, 0.85, { amplitude: 0.9 });
    injectClickerSnap(pcm, sr, 2.317, { amplitude: 0.88 });
    injectClickerSnap(pcm, sr, 4.103, { amplitude: 0.92 });

    // Contiguous pass
    const detContiguous = new RealtimeClickerDetector({ sampleRate: sr });
    const contiguousHits = detContiguous.processSamples(pcm);

    // 128-sample chunked pass without explicit startTimeSec
    const detChunkedImplicit = new RealtimeClickerDetector({ sampleRate: sr });
    const chunkedImplicitHits = [];
    for (let offset = 0; offset < pcm.length; offset += 128) {
      const end = Math.min(pcm.length, offset + 128);
      chunkedImplicitHits.push(
        ...detChunkedImplicit.processSamples(pcm.subarray(offset, end)),
      );
    }

    // 128-sample chunked pass WITH explicit startTimeSec (as AudioWorkletProcessor does)
    const detChunkedExplicit = new RealtimeClickerDetector({ sampleRate: sr });
    const chunkedExplicitHits = [];
    for (let offset = 0; offset < pcm.length; offset += 128) {
      const end = Math.min(pcm.length, offset + 128);
      chunkedExplicitHits.push(
        ...detChunkedExplicit.processSamples(
          pcm.subarray(offset, end),
          offset / sr,
        ),
      );
    }

    expect(contiguousHits).toHaveLength(3);
    expect(chunkedImplicitHits).toHaveLength(3);
    expect(chunkedExplicitHits).toHaveLength(3);

    for (let i = 0; i < contiguousHits.length; i++) {
      expect(chunkedImplicitHits[i].timeSec).toBeCloseTo(contiguousHits[i].timeSec, 6);
      expect(chunkedImplicitHits[i].peak).toBeCloseTo(contiguousHits[i].peak, 6);
      expect(chunkedImplicitHits[i].crestFactor).toBeCloseTo(
        contiguousHits[i].crestFactor,
        6,
      );
      expect(chunkedImplicitHits[i].localRms).toBeCloseTo(
        contiguousHits[i].localRms,
        6,
      );

      expect(chunkedExplicitHits[i].timeSec).toBeCloseTo(contiguousHits[i].timeSec, 6);
      expect(chunkedExplicitHits[i].peak).toBeCloseTo(contiguousHits[i].peak, 6);
      expect(chunkedExplicitHits[i].crestFactor).toBeCloseTo(
        contiguousHits[i].crestFactor,
        6,
      );
    }

    // Verify timestamps match click onset times closely
    expect(contiguousHits[0].timeSec).toBeCloseTo(0.85, 2);
    expect(contiguousHits[1].timeSec).toBeCloseTo(2.317, 2);
    expect(contiguousHits[2].timeSec).toBeCloseTo(4.103, 2);

    // Final telemetry matches between contiguous and chunked passes
    expect(detChunkedImplicit.getTelemetry()).toEqual(detContiguous.getTelemetry());
  });

  it('merges mechanical double-snaps within 225 ms while separating clicks > 225 ms apart', () => {
    const sr = 48000;
    const pcm = new Float32Array(sr * 5);

    for (let i = 0; i < pcm.length; i++) {
      const t = i / sr;
      pcm[i] = 0.06 * Math.sin(2 * Math.PI * 200 * t);
    }

    // Mechanical press-and-release double-snap: 45 ms apart -> MUST merge into 1 detection
    injectClickerSnap(pcm, sr, 1.0, { amplitude: 0.92 });
    injectClickerSnap(pcm, sr, 1.045, { amplitude: 0.85 });

    // Second mechanical pair 200 ms apart (still <= 225 ms refractory) -> 1 detection
    injectClickerSnap(pcm, sr, 2.5, { amplitude: 0.9 });
    injectClickerSnap(pcm, sr, 2.7, { amplitude: 0.88 });

    // Distinct intentional human double-click: 300 ms apart (> 225 ms) -> 2 detections
    injectClickerSnap(pcm, sr, 3.8, { amplitude: 0.9 });
    injectClickerSnap(pcm, sr, 4.1, { amplitude: 0.9 });

    const detector = new RealtimeClickerDetector({ sampleRate: sr });
    const detections = [];
    for (let offset = 0; offset < pcm.length; offset += 128) {
      detections.push(
        ...detector.processSamples(
          pcm.subarray(offset, Math.min(pcm.length, offset + 128)),
        ),
      );
    }

    expect(DOUBLE_SNAP_REFRACTORY_SEC).toBe(0.225);
    expect(detections).toHaveLength(4);
    expect(detections[0].timeSec).toBeGreaterThanOrEqual(0.99);
    expect(detections[0].timeSec).toBeLessThanOrEqual(1.02);
    expect(detections[1].timeSec).toBeGreaterThanOrEqual(2.49);
    expect(detections[1].timeSec).toBeLessThanOrEqual(2.52);
    expect(detections[2].timeSec).toBeGreaterThanOrEqual(3.79);
    expect(detections[2].timeSec).toBeLessThanOrEqual(3.82);
    expect(detections[3].timeSec).toBeGreaterThanOrEqual(4.09);
    expect(detections[3].timeSec).toBeLessThanOrEqual(4.12);
    expect(detections[3].timeSec - detections[2].timeSec).toBeGreaterThan(
      DOUBLE_SNAP_REFRACTORY_SEC,
    );
  });

  it('merges exact 225 ms double-snaps deterministically across base onsets and AudioWorklet time offsets', () => {
    const sr = 48000;
    const baseOnsets = [0.2, 0.5, 1.0, 2.0, 5.0, 10.0];
    const workletOffsetSec = 37.123;

    for (const baseOnset of baseOnsets) {
      const durSec = baseOnset + 0.6;
      const pcm = new Float32Array(Math.ceil(durSec * sr));
      for (let i = 0; i < pcm.length; i++) {
        pcm[i] = 0.04 * Math.sin((2 * Math.PI * 200 * i) / sr);
      }

      // Two snaps separated by exactly 225.000 ms (45 x 5 ms bins at 48 kHz)
      injectClickerSnap(pcm, sr, baseOnset, { amplitude: 0.9 });
      injectClickerSnap(pcm, sr, baseOnset + 0.225, { amplitude: 0.9 });

      const contig = new RealtimeClickerDetector({ sampleRate: sr });
      const contigHits = contig.processSamples(pcm);

      const worklet = new RealtimeClickerDetector({ sampleRate: sr });
      const workletHits = [];
      for (let offset = 0; offset < pcm.length; offset += 128) {
        const end = Math.min(pcm.length, offset + 128);
        workletHits.push(
          ...worklet.processSamples(
            pcm.subarray(offset, end),
            workletOffsetSec + offset / sr,
          ),
        );
      }

      expect(contigHits, `contiguous @ baseOnset=${baseOnset}s`).toHaveLength(1);
      expect(workletHits, `worklet @ baseOnset=${baseOnset}s`).toHaveLength(1);
      expect(workletHits[0].timeSec - workletOffsetSec).toBeCloseTo(
        contigHits[0].timeSec,
        6,
      );
    }

    // Also confirm 224 ms merges even under AudioWorklet offset while 235 ms separates into 2 detections
    const pcm224 = new Float32Array(sr * 1.5);
    injectClickerSnap(pcm224, sr, 0.5, { amplitude: 0.9 });
    injectClickerSnap(pcm224, sr, 0.724, { amplitude: 0.9 });
    const det224 = new RealtimeClickerDetector({ sampleRate: sr });
    const hits224 = [];
    for (let offset = 0; offset < pcm224.length; offset += 128) {
      hits224.push(
        ...det224.processSamples(
          pcm224.subarray(offset, Math.min(pcm224.length, offset + 128)),
          workletOffsetSec + offset / sr,
        ),
      );
    }
    expect(hits224).toHaveLength(1);

    const pcm235 = new Float32Array(sr * 1.5);
    injectClickerSnap(pcm235, sr, 0.5, { amplitude: 0.9 });
    injectClickerSnap(pcm235, sr, 0.735, { amplitude: 0.9 });
    const det235 = new RealtimeClickerDetector({ sampleRate: sr });
    const hits235 = [];
    for (let offset = 0; offset < pcm235.length; offset += 128) {
      hits235.push(
        ...det235.processSamples(
          pcm235.subarray(offset, Math.min(pcm235.length, offset + 128)),
          workletOffsetSec + offset / sr,
        ),
      );
    }
    expect(hits235).toHaveLength(2);
  });

  it('advances smoothly from established explicit time base when subsequent chunks omit or pass non-finite startTimeSec', () => {
    const sr = 48000;
    const chunk1 = new Float32Array(sr); // 1.0 s covering [10.0, 11.0)
    const chunk2 = new Float32Array(sr); // 1.0 s covering [11.0, 12.0)
    const chunk3 = new Float32Array(sr); // 1.0 s covering [12.0, 13.0)

    injectClickerSnap(chunk1, sr, 0.5, { amplitude: 0.9 }); // t = 10.5 s
    injectClickerSnap(chunk2, sr, 0.5, { amplitude: 0.9 }); // t = 11.5 s
    injectClickerSnap(chunk3, sr, 0.5, { amplitude: 0.9 }); // t = 12.5 s

    const det = new RealtimeClickerDetector({ sampleRate: sr });
    const hits1 = det.processSamples(chunk1, 10.0);
    const hits2 = det.processSamples(chunk2, Number.NaN);
    const hits3 = det.processSamples(chunk3);

    expect(hits1).toHaveLength(1);
    expect(hits1[0].timeSec).toBeCloseTo(10.5, 2);
    expect(hits2).toHaveLength(1);
    expect(hits2[0].timeSec).toBeCloseTo(11.5, 2);
    expect(hits3).toHaveLength(1);
    expect(hits3[0].timeSec).toBeCloseTo(12.5, 2);
  });

  it('produces zero false positives on steady speech, continuous tones, and low-frequency thumps', () => {
    const sr = 48000;
    const durSec = 4;

    // 1) Steady multi-formant speech bed
    const speech = new Float32Array(sr * durSec);
    for (let i = 0; i < speech.length; i++) {
      const t = i / sr;
      speech[i] =
        0.18 * Math.sin(2 * Math.PI * 180 * t) +
        0.09 * Math.sin(2 * Math.PI * 620 * t) +
        0.04 * Math.sin(2 * Math.PI * 1250 * t) +
        0.005 * Math.sin(2 * Math.PI * 6000 * t);
    }
    const detSpeech = new RealtimeClickerDetector({ sampleRate: sr });
    expect(detSpeech.processSamples(speech)).toHaveLength(0);

    // 2) Continuous steady high-frequency tone (crest factor of sine ≈ sqrt(2) << threshold)
    const continuousTone = new Float32Array(sr * 2);
    for (let i = 0; i < continuousTone.length; i++) {
      const t = i / sr;
      // Smooth 40 ms fade-in so start-up is not an instantaneous impulse
      const ramp = Math.min(1, t / 0.04);
      continuousTone[i] = 0.25 * ramp * Math.sin(2 * Math.PI * 7200 * t);
    }
    const detTone = new RealtimeClickerDetector({ sampleRate: sr });
    expect(detTone.processSamples(continuousTone)).toHaveLength(0);

    // 3) Loud low-frequency thumps / desk bumps (120 Hz & 240 Hz bursts)
    const thumps = new Float32Array(sr * 3);
    for (const onset of [0.6, 1.5, 2.4]) {
      const start = Math.round(onset * sr);
      for (let k = 0; k < 2400; k++) {
        if (start + k >= thumps.length) break;
        // Raised-cosine attack + exponential decay at low frequency
        const attack = Math.min(1, k / 240);
        const env = attack * Math.exp(-k / 600);
        thumps[start + k] +=
          0.9 * env * Math.sin((2 * Math.PI * 140 * k) / sr) +
          0.4 * env * Math.sin((2 * Math.PI * 280 * k) / sr);
      }
    }
    const detThumps = new RealtimeClickerDetector({ sampleRate: sr });
    expect(detThumps.processSamples(thumps)).toHaveLength(0);
  });

  it('suppresses clicks during muteForSec while keeping filter/ring warm, then recovers cleanly', () => {
    const sr = 48000;
    const pcm = new Float32Array(sr * 2.5);
    for (let i = 0; i < pcm.length; i++) {
      pcm[i] = 0.04 * Math.sin((2 * Math.PI * 220 * i) / sr);
    }

    // Click 1 at 0.50 s (unmuted) -> should fire
    injectClickerSnap(pcm, sr, 0.5, { amplitude: 0.9 });
    // Click 2 at 1.15 s (inside 350 ms mute starting at 1.00 s) -> MUST be suppressed
    injectClickerSnap(pcm, sr, 1.15, { amplitude: 0.95 });
    // Click 3 at 1.60 s (after mute expires at 1.35 s) -> MUST fire
    injectClickerSnap(pcm, sr, 1.6, { amplitude: 0.9 });

    const detector = new RealtimeClickerDetector({ sampleRate: sr });
    const detections = [];
    let sawMutedTelemetry = false;
    let sawUnmutedAfterMute = false;
    let muteTriggered = false;

    for (let offset = 0; offset < pcm.length; offset += 128) {
      const chunkStartSec = offset / sr;
      if (!muteTriggered && chunkStartSec >= 1.0) {
        muteTriggered = true;
        detector.muteForSec(0.35);
        expect(detector.getTelemetry().muted).toBe(true);
      }

      const end = Math.min(pcm.length, offset + 128);
      detections.push(...detector.processSamples(pcm.subarray(offset, end), chunkStartSec));

      if (chunkStartSec >= 1.05 && chunkStartSec <= 1.3) {
        if (detector.getTelemetry().muted) {
          sawMutedTelemetry = true;
        }
      }
      if (chunkStartSec >= 1.4) {
        if (!detector.getTelemetry().muted) {
          sawUnmutedAfterMute = true;
        }
      }
    }

    expect(sawMutedTelemetry).toBe(true);
    expect(sawUnmutedAfterMute).toBe(true);
    expect(detections).toHaveLength(2);
    expect(detections[0].timeSec).toBeCloseTo(0.5, 2);
    expect(detections[1].timeSec).toBeCloseTo(1.6, 2);
  });

  it('honors muteForSec called before first chunk even with non-zero explicit startTimeSec', () => {
    const sr = 48000;
    const pcm = new Float32Array(sr * 1.2);
    for (let i = 0; i < pcm.length; i++) {
      pcm[i] = 0.03 * Math.sin((2 * Math.PI * 200 * i) / sr);
    }
    // Click at +0.15 s (should be muted) and +0.70 s (should trigger)
    injectClickerSnap(pcm, sr, 0.15, { amplitude: 0.92 });
    injectClickerSnap(pcm, sr, 0.7, { amplitude: 0.92 });

    const detector = new RealtimeClickerDetector({ sampleRate: sr });
    detector.muteForSec(0.35);
    expect(detector.getTelemetry().muted).toBe(true);

    const baseTimeSec = 12.5; // Simulates AudioWorklet currentTime > 0
    const detections = [];
    for (let offset = 0; offset < pcm.length; offset += 128) {
      const end = Math.min(pcm.length, offset + 128);
      detections.push(
        ...detector.processSamples(
          pcm.subarray(offset, end),
          baseTimeSec + offset / sr,
        ),
      );
    }

    expect(detections).toHaveLength(1);
    expect(detections[0].timeSec).toBeCloseTo(baseTimeSec + 0.7, 2);
    expect(detector.getTelemetry().muted).toBe(false);
  });

  it('does not latch time base or consume pending mute on empty chunk without startTimeSec', () => {
    const sr = 48000;
    const pcm = new Float32Array(sr * 1.2);
    for (let i = 0; i < pcm.length; i++) {
      pcm[i] = 0.03 * Math.sin((2 * Math.PI * 200 * i) / sr);
    }
    // Click at +0.15 s (must still be muted once real audio starts at 20.0 s) and +0.70 s (must trigger)
    injectClickerSnap(pcm, sr, 0.15, { amplitude: 0.92 });
    injectClickerSnap(pcm, sr, 0.7, { amplitude: 0.92 });

    const detector = new RealtimeClickerDetector({ sampleRate: sr });
    detector.muteForSec(0.35);
    expect(detector.getTelemetry().muted).toBe(true);

    // Empty chunk without explicit startTimeSec must not latch hasTimeBase=true at t=0
    expect(detector.processSamples(new Float32Array(0))).toEqual([]);
    expect(detector.getTelemetry().muted).toBe(true);

    const baseTimeSec = 20.0;
    const detections = [];
    for (let offset = 0; offset < pcm.length; offset += 128) {
      const end = Math.min(pcm.length, offset + 128);
      detections.push(
        ...detector.processSamples(
          pcm.subarray(offset, end),
          baseTimeSec + offset / sr,
        ),
      );
    }

    expect(detections).toHaveLength(1);
    expect(detections[0].timeSec).toBeCloseTo(baseTimeSec + 0.7, 2);
    expect(detector.getTelemetry().muted).toBe(false);
  });

  it('reports live telemetry, respects updateConfig formulas, and resets cleanly', () => {
    const sr = 48000;
    const detector = new RealtimeClickerDetector({
      sampleRate: sr,
      cutoffHz: 5000,
      sensitivity: 0.55,
      baselineRms: 0,
    });

    const t0 = detector.getTelemetry();
    expect(t0.threshold).toBeCloseTo(11.5 - 0.55 * 7.2, 6);
    expect(t0.noiseFloor).toBeCloseTo(0.012 * (1.8 - 0.55 * 1.25), 6);
    expect(t0.peak).toBe(0);
    expect(t0.crestFactor).toBe(0);
    expect(t0.muted).toBe(false);

    // Returned telemetry is a snapshot; mutating it must not mutate detector internals
    t0.peak = 999;
    expect(detector.getTelemetry().peak).toBe(0);

    // Update sensitivity & baselineRms without resetting cutoff
    detector.updateConfig({ sensitivity: 0.8, baselineRms: 0.02 });
    const t1 = detector.getTelemetry();
    expect(t1.threshold).toBeCloseTo(11.5 - 0.8 * 7.2, 6);
    expect(t1.noiseFloor).toBeCloseTo(0.02 * 3.0 * (1.8 - 0.8 * 1.25), 6);

    // Changing cutoffHz during steady 200 Hz audio must not create a false click
    const steady = new Float32Array(sr);
    for (let i = 0; i < steady.length; i++) {
      steady[i] = 0.25 * Math.sin((2 * Math.PI * 200 * i) / sr);
    }
    expect(detector.processSamples(steady.subarray(0, sr / 2))).toHaveLength(0);
    detector.updateConfig({ cutoffHz: 3000, baselineRms: 0, sensitivity: 0.55 });
    expect(detector.processSamples(steady.subarray(sr / 2))).toHaveLength(0);

    // Process a buffer with a clicker transient -> verify live telemetry reflects peak & crest
    const clickBuf = new Float32Array(sr * 0.5);
    injectClickerSnap(clickBuf, sr, 0.2, { amplitude: 0.9, freqHz: 7500 });
    const detForClick = new RealtimeClickerDetector({ sampleRate: sr });
    let maxPeakSeen = 0;
    let maxCrestSeen = 0;
    for (let offset = 0; offset < clickBuf.length; offset += 240) {
      detForClick.processSamples(
        clickBuf.subarray(offset, Math.min(clickBuf.length, offset + 240)),
      );
      const tel = detForClick.getTelemetry();
      maxPeakSeen = Math.max(maxPeakSeen, tel.peak);
      maxCrestSeen = Math.max(maxCrestSeen, tel.crestFactor);
    }
    expect(maxPeakSeen).toBeGreaterThan(0.3);
    expect(maxCrestSeen).toBeGreaterThan(10);

    // reset() restores initial clean state so reprocessing produces identical detections
    const freshDet = new RealtimeClickerDetector({ sampleRate: sr });
    const hits1 = freshDet.processSamples(clickBuf);
    expect(hits1).toHaveLength(1);

    freshDet.muteForSec(5.0);
    expect(freshDet.getTelemetry().muted).toBe(true);

    freshDet.reset();
    expect(freshDet.getTelemetry().muted).toBe(false);
    expect(freshDet.getTelemetry().peak).toBe(0);
    const hits2 = freshDet.processSamples(clickBuf);
    expect(hits2).toEqual(hits1);
  });
});

describe('calibrateFromPcm', () => {
  it('selects a higher cutoff for a crisp 8.2 kHz metallic click over 3.5 kHz background', () => {
    const sr = 48000;
    const pcm = new Float32Array(sr * 3); // 3-second calibration sample

    for (let i = 0; i < pcm.length; i++) {
      const t = i / sr;
      pcm[i] =
        0.05 * Math.sin(2 * Math.PI * 200 * t) +
        0.04 * Math.sin(2 * Math.PI * 3500 * t);
    }
    injectClickerSnap(pcm, sr, 1.5, {
      amplitude: 0.88,
      freqHz: 8200,
      decaySamples: 35,
      lengthSamples: 200,
    });

    const cal = calibrateFromPcm(pcm, sr);
    expect(CANDIDATE_HPF_CUTOFFS_HZ).toContain(cal.recommendedCutoffHz);
    expect(cal.recommendedCutoffHz).toBeGreaterThanOrEqual(5000);
    expect(cal.bestCrest).toBeGreaterThan(10);
    expect(cal.recommendedSensitivity).toBeGreaterThanOrEqual(0.15);
    expect(cal.recommendedSensitivity).toBeLessThanOrEqual(0.95);
    expect(cal.baselineRms).toBeGreaterThanOrEqual(0);
    expect(cal.peakDbfs).toBeGreaterThan(-25);
    expect(cal.peakDbfs).toBeLessThanOrEqual(0);
    expect(cal.sampleCount).toBe(pcm.length);

    // Closed-loop check: detector configured with calibration output detects the same click
    const detector = new RealtimeClickerDetector({
      sampleRate: sr,
      cutoffHz: cal.recommendedCutoffHz,
      sensitivity: cal.recommendedSensitivity,
      baselineRms: cal.baselineRms,
    });
    const hits = detector.processSamples(pcm);
    expect(hits).toHaveLength(1);
    expect(hits[0].timeSec).toBeCloseTo(1.5, 2);
  });

  it('selects 3000 Hz for a lower-pitched 3.8 kHz clicker over low-frequency noise', () => {
    const sr = 48000;
    const pcm = new Float32Array(sr * 2);

    for (let i = 0; i < pcm.length; i++) {
      const t = i / sr;
      pcm[i] = 0.06 * Math.sin(2 * Math.PI * 180 * t);
    }
    injectClickerSnap(pcm, sr, 1.0, {
      amplitude: 0.85,
      freqHz: 3800,
      decaySamples: 55,
      lengthSamples: 260,
    });

    const cal = calibrateFromPcm(pcm, sr);
    expect(cal.recommendedCutoffHz).toBe(3000);
    expect(cal.bestCrest).toBeGreaterThan(10);
    expect(cal.sampleCount).toBe(pcm.length);
  });

  it('skips cutoffs above 0.44 * sampleRate at lower sample rates', () => {
    const sr = 16000; // 0.44 * 16000 = 7040 Hz -> 7500 Hz must be skipped
    const pcm = new Float32Array(sr * 2);
    injectClickerSnap(pcm, sr, 1.0, {
      amplitude: 0.85,
      freqHz: 6500,
      decaySamples: 25,
      lengthSamples: 100,
    });

    const cal = calibrateFromPcm(pcm, sr);
    expect(cal.recommendedCutoffHz).toBeLessThan(sr * 0.44);
    expect(CANDIDATE_HPF_CUTOFFS_HZ).toContain(cal.recommendedCutoffHz);
    expect(cal.bestCrest).toBeGreaterThan(5);
  });

  it('handles empty, silent, and ultra-short PCM buffers without NaN or errors', () => {
    // Empty buffer
    const emptyCal = calibrateFromPcm(new Float32Array(0), 48000);
    expect(emptyCal.recommendedCutoffHz).toBe(DEFAULT_HPF_CUTOFF_HZ);
    expect(emptyCal.recommendedSensitivity).toBe(DEFAULT_CLICKER_SENSITIVITY);
    expect(emptyCal.baselineRms).toBe(0);
    expect(emptyCal.bestCrest).toBe(0);
    expect(emptyCal.peakDbfs).toBe(-100);
    expect(emptyCal.sampleCount).toBe(0);

    // Pure silence (3 s of zeros)
    const silence = new Float32Array(48000 * 3);
    const silentCal = calibrateFromPcm(silence, 48000);
    expect(silentCal.recommendedCutoffHz).toBe(DEFAULT_HPF_CUTOFF_HZ);
    expect(silentCal.recommendedSensitivity).toBe(DEFAULT_CLICKER_SENSITIVITY);
    expect(silentCal.baselineRms).toBe(0);
    expect(silentCal.bestCrest).toBe(0);
    expect(silentCal.peakDbfs).toBe(-100);
    expect(silentCal.sampleCount).toBe(silence.length);

    // Ultra-short buffer (< 80 ms guard window so bgCount === 0)
    const shortBuf = new Float32Array(480); // 10 ms at 48 kHz
    injectClickerSnap(shortBuf, 48000, 0.002, {
      amplitude: 0.7,
      freqHz: 7000,
      decaySamples: 30,
      lengthSamples: 150,
    });
    const shortCal = calibrateFromPcm(shortBuf, 48000);
    expect(Number.isFinite(shortCal.recommendedCutoffHz)).toBe(true);
    expect(Number.isFinite(shortCal.recommendedSensitivity)).toBe(true);
    expect(Number.isFinite(shortCal.baselineRms)).toBe(true);
    expect(Number.isFinite(shortCal.peakDbfs)).toBe(true);
    expect(Number.isFinite(shortCal.bestCrest)).toBe(true);
    expect(shortCal.recommendedSensitivity).toBeGreaterThanOrEqual(0.15);
    expect(shortCal.recommendedSensitivity).toBeLessThanOrEqual(0.95);
    expect(shortCal.sampleCount).toBe(shortBuf.length);
  });

  it('skips HPF startup transient on DC bias and clickless speech and calibrates realistic classroom clicks cleanly', () => {
    const sr = 48000;
    const len = sr * 3;

    // 1) Pure constant DC bias (no clicks) MUST fall into silence fallback
    for (const dc of [0.005, 0.05, 0.5]) {
      const dcPcm = new Float32Array(len).fill(dc);
      const cal = calibrateFromPcm(dcPcm, sr);
      expect(cal.recommendedCutoffHz).toBe(DEFAULT_HPF_CUTOFF_HZ);
      expect(cal.recommendedSensitivity).toBe(DEFAULT_CLICKER_SENSITIVITY);
      expect(cal.bestCrest).toBe(0);
      expect(cal.peakDbfs).toBe(-100);
    }

    // 2) Pure low-frequency classroom speech/hum (zero clicks, non-zero cosine start)
    const speechOnly = new Float32Array(len);
    for (let i = 0; i < len; i++) {
      const t = i / sr;
      speechOnly[i] =
        0.25 * Math.cos(2 * Math.PI * 180 * t) +
        0.08 * Math.cos(2 * Math.PI * 420 * t);
    }
    const speechCal = calibrateFromPcm(speechOnly, sr);
    expect(speechCal.bestCrest).toBeLessThan(3);

    // 3) Realistic classroom: DC + 180 Hz speech + broadband hiss + real 3.8 kHz click at 1.5 s
    const classroom = new Float32Array(len);
    let seed = 0x12345678;
    const nextRand = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0xffffffff - 0.5;
    };
    for (let i = 0; i < len; i++) {
      const t = i / sr;
      classroom[i] =
        0.04 + 0.3 * Math.cos(2 * Math.PI * 180 * t) + 0.015 * nextRand();
    }
    injectClickerSnap(classroom, sr, 1.5, {
      amplitude: 0.1,
      freqHz: 3800,
      decaySamples: 55,
      lengthSamples: 260,
    });

    const classCal = calibrateFromPcm(classroom, sr);
    expect(classCal.recommendedCutoffHz).toBe(3000);
    expect(classCal.bestCrest).toBeGreaterThan(5);
    expect(classCal.bestCrest).toBeLessThan(20);

    const detector = new RealtimeClickerDetector({
      sampleRate: sr,
      cutoffHz: classCal.recommendedCutoffHz,
      sensitivity: classCal.recommendedSensitivity,
      baselineRms: classCal.baselineRms,
    });
    const hits = detector.processSamples(classroom);
    expect(hits).toHaveLength(1);
    expect(hits[0].timeSec).toBeCloseTo(1.5, 2);
  });

  it('maintains closed-loop detection on quiet-room distant clicks without background false positives', () => {
    const sr = 48000;
    const len = sr * 3;

    for (const amp of [0.015, 0.018]) {
      let seed = amp === 0.015 ? 0x2468ace1 : 0x13579bdf;
      const nextRand = (): number => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed / 0xffffffff - 0.5;
      };

      const bgOnly = new Float32Array(len);
      for (let i = 0; i < len; i++) {
        const t = i / sr;
        bgOnly[i] = 0.02 * Math.sin(2 * Math.PI * 180 * t) + 0.0008 * nextRand();
      }

      const pcm = new Float32Array(bgOnly);
      injectClickerSnap(pcm, sr, 1.5, {
        amplitude: amp,
        freqHz: 5500,
        decaySamples: 45,
        lengthSamples: 240,
      });

      const cal = calibrateFromPcm(pcm, sr);
      expect(cal.bestCrest).toBeGreaterThan(20);

      const det = new RealtimeClickerDetector({
        sampleRate: sr,
        cutoffHz: cal.recommendedCutoffHz,
        sensitivity: cal.recommendedSensitivity,
        baselineRms: cal.baselineRms,
      });
      // Noise floor must stay below click peak
      expect(det.getTelemetry().noiseFloor).toBeLessThan(amp);

      const hits = det.processSamples(pcm);
      expect(hits, `closed-loop amp=${amp}`).toHaveLength(1);
      expect(hits[0].timeSec).toBeCloseTo(1.5, 2);

      // Background-only pass must produce 0 false positives
      const bgDet = new RealtimeClickerDetector({
        sampleRate: sr,
        cutoffHz: cal.recommendedCutoffHz,
        sensitivity: cal.recommendedSensitivity,
        baselineRms: cal.baselineRms,
      });
      expect(bgDet.processSamples(bgOnly)).toHaveLength(0);
    }
  });
});
