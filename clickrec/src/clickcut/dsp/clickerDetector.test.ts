import { describe, expect, it } from 'vitest';
import { ButterworthHighPass4th } from './butterworth';
import {
  calibrateFromSampleWindow,
  detectClicksFromEnvelope,
  downmixInterleavedToMono,
  StreamingEnvelopeExtractor,
} from './clickerDetector';

describe('ButterworthHighPass4th', () => {
  it('strongly attenuates 150 Hz voice while passing 7 kHz click energy', () => {
    const sampleRate = 48000;
    const len = 4800; // 100 ms
    const lowWave = new Float32Array(len);
    const highWave = new Float32Array(len);
    for (let i = 0; i < len; i++) {
      const t = i / sampleRate;
      lowWave[i] = Math.sin(2 * Math.PI * 150 * t);
      highWave[i] = Math.sin(2 * Math.PI * 7000 * t);
    }

    const hpfLow = new ButterworthHighPass4th(sampleRate, 5000);
    const hpfHigh = new ButterworthHighPass4th(sampleRate, 5000);
    const lowOut = hpfLow.processBuffer(lowWave);
    const highOut = hpfHigh.processBuffer(highWave);

    // Measure steady-state RMS in second half
    const rms = (arr: Float32Array, start: number) => {
      let sum = 0;
      for (let i = start; i < arr.length; i++) sum += arr[i] * arr[i];
      return Math.sqrt(sum / (arr.length - start));
    };

    const lowRms = rms(lowOut, len / 2);
    const highRms = rms(highOut, len / 2);
    expect(lowRms).toBeLessThan(0.01);
    expect(highRms).toBeGreaterThan(0.6);
  });

  it('produces identical output across chunked streaming calls vs single pass', () => {
    const signal = new Float32Array(1000);
    for (let i = 0; i < signal.length; i++) {
      signal[i] = Math.sin(i * 0.4) * 0.5 + (i % 97 === 0 ? 0.9 : 0);
    }
    const single = new ButterworthHighPass4th(48000, 5000).processBuffer(signal);

    const streamed = new ButterworthHighPass4th(48000, 5000);
    const out1 = streamed.processBuffer(signal.subarray(0, 333));
    const out2 = streamed.processBuffer(signal.subarray(333, 777));
    const out3 = streamed.processBuffer(signal.subarray(777));

    for (let i = 0; i < 333; i++) expect(out1[i]).toBeCloseTo(single[i], 6);
    for (let i = 333; i < 777; i++) expect(out2[i - 333]).toBeCloseTo(single[i], 6);
    for (let i = 777; i < 1000; i++) expect(out3[i - 777]).toBeCloseTo(single[i], 6);
  });
});

describe('clickerDetector', () => {
  it('downmixes interleaved stereo and multi-channel audio accurately', () => {
    const interleaved = new Float32Array([0.2, 0.6, -0.4, 0.4, 1.0, 0.0]);
    const mono = downmixInterleavedToMono(interleaved, 2);
    expect(mono.length).toBe(3);
    expect(mono[0]).toBeCloseTo(0.4, 5);
    expect(mono[1]).toBeCloseTo(0.0, 5);
    expect(mono[2]).toBeCloseTo(0.5, 5);
  });

  it('detects isolated dog clicker snaps and merges double-snap clicks within 225 ms', () => {
    const sr = 48000;
    const durSec = 6;
    const totalSamples = sr * durSec;
    const pcm = new Float32Array(totalSamples);

    // Speech-like low-frequency bed (200 Hz) + gentle room floor
    for (let i = 0; i < totalSamples; i++) {
      const t = i / sr;
      pcm[i] = 0.08 * Math.sin(2 * Math.PI * 220 * t) + 0.02 * Math.sin(2 * Math.PI * 440 * t);
    }

    const injectClick = (centerSec: number, amplitude = 0.9) => {
      const start = Math.round(centerSec * sr);
      for (let k = 0; k < 240; k++) {
        if (start + k >= totalSamples) break;
        const env = Math.exp(-k / 45);
        pcm[start + k] += amplitude * env * Math.sin((2 * Math.PI * 7200 * k) / sr);
      }
    };

    // Double-snap mechanical click at 1.20s + 1.245s -> should merge into 1 marker
    injectClick(1.2, 0.92);
    injectClick(1.245, 0.85);

    // Separate ending click at 4.50s
    injectClick(4.5, 0.9);

    const extractor = new StreamingEnvelopeExtractor(sr, 5000);
    // Feed in uneven chunks to verify streaming boundary safety
    let offset = 0;
    while (offset < pcm.length) {
      const end = Math.min(pcm.length, offset + 4096);
      extractor.pushMonoSamples(pcm.subarray(offset, end));
      offset = end;
    }

    const { waveformPeaks, envelope, durationSec } = extractor.finalize();
    expect(durationSec).toBeCloseTo(durSec, 3);
    expect(waveformPeaks.length).toBeGreaterThanOrEqual(durSec * 40 * 2 - 4);

    const markers = detectClicksFromEnvelope(envelope, 0.55, durationSec, 'test');
    expect(markers).toHaveLength(2);
    expect(markers[0].time).toBeGreaterThan(1.15);
    expect(markers[0].time).toBeLessThan(1.28);
    expect(markers[1].time).toBeGreaterThan(4.45);
    expect(markers[1].time).toBeLessThan(4.55);
    expect(markers[0].source).toBe('auto');
    expect(markers[0].crestFactor).toBeGreaterThan(4);
  });

  it('produces zero false positives on steady speech without clicker transients', () => {
    const sr = 48000;
    const durSec = 4;
    const pcm = new Float32Array(sr * durSec);
    for (let i = 0; i < pcm.length; i++) {
      const t = i / sr;
      pcm[i] =
        0.15 * Math.sin(2 * Math.PI * 180 * t) +
        0.07 * Math.sin(2 * Math.PI * 620 * t) +
        0.005 * Math.sin(2 * Math.PI * 6000 * t);
    }

    const extractor = new StreamingEnvelopeExtractor(sr, 5000);
    extractor.pushMonoSamples(pcm);
    const { envelope, durationSec } = extractor.finalize();
    const markers = detectClicksFromEnvelope(envelope, 0.55, durationSec);
    expect(markers).toHaveLength(0);
  });

  it('calibrates high-frequency transient sample window cleanly', () => {
    const sr = 48000;
    const slice = new Float32Array(sr); // 1.0 s window
    for (let i = 0; i < slice.length; i++) {
      const t = i / sr;
      slice[i] = 0.04 * Math.sin(2 * Math.PI * 200 * t);
    }
    // Sharp metallic snap around 0.50s
    const start = Math.round(0.5 * sr);
    for (let k = 0; k < 200; k++) {
      slice[start + k] += 0.85 * Math.exp(-k / 35) * Math.sin((2 * Math.PI * 8200 * k) / sr);
    }

    const cal = calibrateFromSampleWindow(slice, sr, 2.0, 3.0);
    expect(cal.measuredCrestFactor).toBeGreaterThan(5);
    expect(cal.recommendedCutoffHz).toBeGreaterThanOrEqual(3000);
    expect(cal.recommendedSensitivity).toBeGreaterThanOrEqual(0.15);
    expect(cal.recommendedSensitivity).toBeLessThanOrEqual(0.95);
    expect(cal.sampleWindowStart).toBe(2.0);
    expect(cal.sampleWindowEnd).toBe(3.0);
  });
});
