import { describe, expect, it } from 'vitest';
import {
  analysePromptCapture,
  buildClickTemplate,
  extractFeaturesAt,
  findTransientEvents,
  matchClickTemplate,
  measureClickDecay,
  templateHasDecay,
  type ClickCapturePcm,
} from './clickTemplate';
import { RealtimeClickerDetector } from './realtimeClicker';
import type { ClickTemplate } from '../types/clickrec';

const SR = 48000;

// Deterministic pseudo-noise so the suite never flakes on Math.random.
function makeNoise(seedStart: number): () => number {
  let state = seedStart >>> 0 || 1;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000 - 0.5;
  };
}

/** A recorded-style clicker click: a short broadband noise burst with
 *  a fast decay — most of its energy above 3 kHz. */
function synthClick(
  pcm: Float32Array,
  atSec: number,
  amplitude = 0.8,
  seed = 7,
): void {
  const noise = makeNoise(seed);
  const start = Math.round(atSec * SR);
  const length = Math.round(0.04 * SR);
  const tau = 0.0025 * SR;
  for (let k = 0; k < length; k++) {
    const idx = start + k;
    if (idx < 0 || idx >= pcm.length) break;
    pcm[idx] += amplitude * Math.exp(-k / tau) * noise() * 2;
  }
}

/** A muffled click: the same burst low-passed hard (~800 Hz), so its
 *  spectrum is speech-like. */
function synthMuffledClick(
  pcm: Float32Array,
  atSec: number,
  amplitude = 0.8,
  seed = 11,
): void {
  const noise = makeNoise(seed);
  const start = Math.round(atSec * SR);
  const length = Math.round(0.06 * SR);
  const tau = 0.004 * SR;
  const alpha = 1 - Math.exp(-1 / (0.000212 * SR)); // ~800 Hz one-pole
  let lp = 0;
  let peak = 0;
  const raw: number[] = [];
  for (let k = 0; k < length; k++) {
    lp += alpha * (noise() * 2 - lp);
    const v = Math.exp(-k / tau) * lp;
    raw.push(v);
    peak = Math.max(peak, Math.abs(v));
  }
  const scale = peak > 1e-6 ? amplitude / peak : 0;
  for (let k = 0; k < length; k++) {
    const idx = start + k;
    if (idx < 0 || idx >= pcm.length) break;
    pcm[idx] += raw[k] * scale;
  }
}

/** Sustained voiced speech: a 120 Hz harmonic stack with a syllabic
 *  amplitude envelope, scaled to the requested peak. Low-frequency
 *  dominant, long duration, low crest — everything a click is not. */
function synthVoiced(
  pcm: Float32Array,
  startSec: number,
  durSec: number,
  peak: number,
): void {
  const start = Math.round(startSec * SR);
  const length = Math.round(durSec * SR);
  let rawPeak = 0;
  const raw = new Float32Array(length);
  for (let k = 0; k < length; k++) {
    const t = k / SR;
    // Syllabic envelope: ~3.5 syllables per second.
    const env = 0.55 + 0.45 * Math.sin(2 * Math.PI * 3.5 * t);
    let v = 0;
    for (let h = 1; h <= 40; h++) {
      v += (1 / h) * Math.sin(2 * Math.PI * 120 * h * t);
    }
    raw[k] = v * env;
    rawPeak = Math.max(rawPeak, Math.abs(raw[k]));
  }
  const scale = rawPeak > 1e-6 ? peak / rawPeak : 0;
  for (let k = 0; k < length; k++) {
    const idx = start + k;
    if (idx < 0 || idx >= pcm.length) break;
    pcm[idx] += raw[k] * scale;
  }
}

/** A loud plosive: a short burst of low-passed noise (~400 Hz) with a
 *  fast attack — the speech sound most likely to fool a level/crest
 *  detector — followed by a vowel. */
function synthPlosive(
  pcm: Float32Array,
  atSec: number,
  peak: number,
  seed = 23,
): void {
  const noise = makeNoise(seed);
  const start = Math.round(atSec * SR);
  const length = Math.round(0.09 * SR);
  const alpha = 1 - Math.exp(-1 / (0.0004 * SR)); // ~400 Hz one-pole
  let lp = 0;
  let rawPeak = 0;
  const raw: number[] = [];
  for (let k = 0; k < length; k++) {
    lp += alpha * (noise() * 2 - lp);
    const attack = Math.min(1, k / (0.004 * SR));
    const decay = Math.exp(-k / (0.03 * SR));
    const v = lp * attack * decay;
    raw.push(v);
    rawPeak = Math.max(rawPeak, Math.abs(v));
  }
  const scale = rawPeak > 1e-6 ? peak / rawPeak : 0;
  for (let k = 0; k < length; k++) {
    const idx = start + k;
    if (idx < 0 || idx >= pcm.length) break;
    pcm[idx] += raw[k] * scale;
  }
  synthVoiced(pcm, atSec + 0.09, 0.35, peak * 0.7);
}

function clickCapture(amplitude = 0.8): Float32Array {
  const pcm = new Float32Array(6 * SR);
  [0.9, 2.0, 3.1, 4.2, 5.3].forEach((t, i) =>
    synthClick(pcm, t, amplitude, 100 + i),
  );
  return pcm;
}

/** The prompted calibration's shape: one capture per click, the
 *  click at 0.8 s in a 2.5 s window, the room quiet around it. */
function clickCaptures(amplitude = 0.8, count = 5): ClickCapturePcm[] {
  return Array.from({ length: count }, (_, i) => {
    const pcm = new Float32Array(2.5 * SR);
    synthClick(pcm, 0.8, amplitude, 100 + i);
    return { pcm, sampleRate: SR };
  });
}

/** A click with a room echo: the same broadband burst, but its
 *  envelope decays with the given time constant (plus a fast
 *  direct component), so it audibly rings for several τ. */
function synthEchoClick(
  pcm: Float32Array,
  atSec: number,
  amplitude = 0.8,
  tauSec = 0.12,
  seed = 7,
): void {
  const noise = makeNoise(seed);
  const start = Math.round(atSec * SR);
  const length = Math.round(1.2 * SR);
  const tau = tauSec * SR;
  const fastTau = 0.0025 * SR;
  for (let k = 0; k < length; k++) {
    const idx = start + k;
    if (idx < 0 || idx >= pcm.length) break;
    const env =
      Math.exp(-k / fastTau) * 0.7 + Math.exp(-k / tau) * 0.45;
    pcm[idx] += amplitude * env * noise() * 2;
  }
}

/** A rustle: 0.3 s of broadband Gaussian noise at RMS 0.2 with
 *  softened edges — paper/clothing-like. Loud and bright like a
 *  click, but SUSTAINED: it does not decay. */
function synthRustle(pcm: Float32Array, atSec: number, seed = 99): void {
  const noise = makeNoise(seed);
  const start = Math.round(atSec * SR);
  const length = Math.round(0.3 * SR);
  const raw = new Float32Array(length);
  let sumSq = 0;
  for (let k = 0; k < length; k++) {
    raw[k] = noise() * 2;
    sumSq += raw[k] * raw[k];
  }
  const scale = 0.2 / Math.sqrt(sumSq / length);
  const edge = Math.round(0.03 * SR);
  for (let k = 0; k < length; k++) {
    const idx = start + k;
    if (idx < 0 || idx >= pcm.length) break;
    const env =
      Math.min(1, k / edge) * Math.min(1, (length - k) / edge);
    pcm[idx] += raw[k] * scale * Math.sqrt(Math.max(0, env));
  }
}

function rustleCapture(seed = 99): ClickCapturePcm {
  const pcm = new Float32Array(2.5 * SR);
  synthRustle(pcm, 0.8, seed);
  return { pcm, sampleRate: SR };
}

function echoClickCaptures(tauSec = 0.12, count = 5): ClickCapturePcm[] {
  return Array.from({ length: count }, (_, i) => {
    const pcm = new Float32Array(2.5 * SR);
    synthEchoClick(pcm, 0.8, 0.8, tauSec, 300 + i);
    return { pcm, sampleRate: SR };
  });
}

function speechCapture(peak = 0.5): Float32Array {
  const pcm = new Float32Array(4 * SR);
  synthVoiced(pcm, 0.2, 3.6, peak);
  synthPlosive(pcm, 1.4, peak * 1.1, 31);
  synthPlosive(pcm, 2.6, peak, 47);
  return pcm;
}

function calibratedTemplate(): ClickTemplate {
  const built = buildClickTemplate(clickCaptures(), speechCapture());
  if (!built.template) throw new Error('expected a template');
  return built.template;
}

function feedInChunks(
  detector: RealtimeClickerDetector,
  pcm: Float32Array,
): { timeSec: number }[] {
  const out: { timeSec: number }[] = [];
  for (let i = 0; i < pcm.length; i += 128) {
    out.push(...detector.processSamples(pcm.subarray(i, i + 128)));
  }
  return out;
}

describe('buildClickTemplate', () => {
  it('builds a template from five recorded clicks and proves speech separation', () => {
    const built = buildClickTemplate(clickCaptures(), speechCapture());
    expect(built.template).not.toBeNull();
    expect(built.clickFeatures.length).toBeGreaterThanOrEqual(4);
    expect(built.separationOk).toBe(true);
    expect(built.speechMatches).toBe(0);
    const t = built.template as ClickTemplate;
    expect(t.version).toBe(2);
    expect(t.peakMedian).toBeGreaterThan(0.5);
    expect(t.peakFloor).toBeCloseTo(t.peakMedian * 0.45, 2);
    expect(t.highBandFractionMedian).toBeGreaterThan(0.6);
    expect(t.centroidMedianHz).toBeGreaterThan(4000);
    expect(templateHasDecay(t)).toBe(true);
  });

  it('refuses a template when the clicks are too quiet to separate from voice', () => {
    const built = buildClickTemplate(clickCaptures(0.04), speechCapture(0.6));
    expect(built.separationOk).toBe(false);
    expect(built.separationMessage).toMatch(/quiet/i);
  });

  it('refuses a template when muffled clicks are spectrally speech-like', () => {
    const captures: ClickCapturePcm[] = Array.from({ length: 5 }, (_, i) => {
      const pcm = new Float32Array(2.5 * SR);
      synthMuffledClick(pcm, 0.8, 0.85, 200 + i);
      return { pcm, sampleRate: SR };
    });
    const built = buildClickTemplate(captures, speechCapture(0.7));
    expect(built.separationOk).toBe(false);
    expect(built.template).not.toBeNull(); // built, but never accepted
  });

  it('refuses when too few clicks are heard', () => {
    const built = buildClickTemplate(clickCaptures(0.8, 2), speechCapture());
    expect(built.template).toBeNull();
    expect(built.separationOk).toBe(false);
    expect(built.separationMessage).toMatch(/Only 2/);
  });

  it('refuses when no speech sample was captured', () => {
    const built = buildClickTemplate(clickCaptures(), null);
    expect(built.template).not.toBeNull();
    expect(built.separationOk).toBe(false);
    expect(built.separationMessage).toMatch(/speech sample/i);
  });

  it('a capture with no click in it is skipped, not counted', () => {
    const captures = clickCaptures();
    captures[2] = { pcm: new Float32Array(2.5 * SR), sampleRate: SR };
    const built = buildClickTemplate(captures, speechCapture());
    expect(built.clickFeatures.length).toBe(4);
    expect(built.separationOk).toBe(true);
  });

  it('sets a sustain ceiling from the clicks themselves', () => {
    const built = buildClickTemplate(clickCaptures(), speechCapture());
    const t = built.template as ClickTemplate;
    expect(t.sustainMaxRatio).toBeGreaterThanOrEqual(0.4);
    expect(t.sustainMaxRatio).toBeLessThanOrEqual(0.85);
  });

  it('a contaminated calibration builds the template from the clicks only, and discloses the exclusions', () => {
    // Five genuine clicks plus two captures whose sound is a rustle
    // (the independent tester's contamination passage, adapted to
    // the prompted one-capture-per-click flow).
    const captures = [
      ...clickCaptures(),
      rustleCapture(501),
      rustleCapture(502),
    ];
    const built = buildClickTemplate(captures, speechCapture());
    expect(built.separationOk).toBe(true);
    expect(built.template).not.toBeNull();
    expect(built.clickFeatures.length).toBe(5);
    expect(built.excludedCount).toBe(2);
    expect(built.separationMessage).toMatch(
      /2 sound\(s\) were not used — they did not match your other clicks/,
    );
  });

  it('excludes a heard click that is inconsistent with the others (cluster outlier)', () => {
    // Five clicks at full level plus one much softer click: heard
    // and click-shaped, but not this clicker's click at its normal
    // distance — outside the level cluster.
    const captures = [...clickCaptures(), ...clickCaptures(0.09, 1)];
    const built = buildClickTemplate(captures, speechCapture());
    expect(built.separationOk).toBe(true);
    expect(built.clickFeatures.length).toBe(5);
    expect(built.excludedCount).toBe(1);
    expect(built.separationMessage).toMatch(/were not used/);
  });

  it('refuses when too few CONSISTENT clicks remain, saying why', () => {
    const captures = [
      ...clickCaptures(0.8, 3),
      rustleCapture(601),
      rustleCapture(602),
      rustleCapture(603),
    ];
    const built = buildClickTemplate(captures, speechCapture());
    expect(built.template).toBeNull();
    expect(built.separationOk).toBe(false);
    expect(built.separationMessage).toMatch(/consistent clicks of one clicker/);
    expect(built.separationMessage).toMatch(/were not used/);
    expect(built.excludedCount).toBe(3);
  });
});

describe('analysePromptCapture (capture-time shape gate)', () => {
  it('hears a genuine prompted click', () => {
    const analysis = analysePromptCapture(clickCaptures(0.8, 1)[0]);
    expect(analysis.hadEvent).toBe(true);
    expect(analysis.heard).toBe(true);
  });

  it('does not hear a rustle as a click — a sustained sound is re-prompted, never stored', () => {
    const analysis = analysePromptCapture(rustleCapture());
    expect(analysis.hadEvent).toBe(true);
    expect(analysis.heard).toBe(false);
    expect(analysis.features?.sustainRatio).toBeGreaterThan(0.8);
  });

  it('hears nothing in a silent capture', () => {
    const analysis = analysePromptCapture({
      pcm: new Float32Array(2.5 * SR),
      sampleRate: SR,
    });
    expect(analysis.hadEvent).toBe(false);
    expect(analysis.heard).toBe(false);
  });
});

describe('measureClickDecay', () => {
  it('measures the ring of an echoing click within tolerance', () => {
    const pcm = new Float32Array(2.5 * SR);
    synthEchoClick(pcm, 0.8, 0.8, 0.12, 42);
    const peakIdx = findTransientEvents(pcm, SR)[0];
    const m = measureClickDecay(pcm, SR, peakIdx);
    // Envelope: 0.45·exp(−t/0.12) tail — it crosses 1% of the peak
    // bin at roughly 0.45–0.6 s; the measured settle must land in a
    // generous band around that, and well beyond a dry click.
    expect(m.decaySec).toBeGreaterThan(0.3);
    expect(m.decaySec).toBeLessThan(0.9);
    expect(m.peakBinRms).toBeGreaterThan(0.2);
  });

  it('a dry click settles fast', () => {
    const pcm = new Float32Array(2.5 * SR);
    synthClick(pcm, 0.8, 0.8, 43);
    const peakIdx = findTransientEvents(pcm, SR)[0];
    const m = measureClickDecay(pcm, SR, peakIdx);
    expect(m.decaySec).toBeLessThan(0.2);
  });

  it('measures against the room\u2019s own noise floor', () => {
    const pcm = new Float32Array(2.5 * SR);
    const noise = makeNoise(777);
    for (let i = 0; i < pcm.length; i++) pcm[i] += noise() * 0.02; // ~ −40 dB room tone
    synthEchoClick(pcm, 0.8, 0.8, 0.12, 44);
    const peakIdx = findTransientEvents(pcm, SR)[0];
    const m = measureClickDecay(pcm, SR, peakIdx);
    expect(m.noiseFloorRms).toBeGreaterThan(0.002);
    expect(m.decaySec).toBeGreaterThan(0.2);
    expect(m.decaySec).toBeLessThan(0.9);
  });

  it('never credits one click with the next click\u2019s energy', () => {
    const pcm = new Float32Array(2.5 * SR);
    synthEchoClick(pcm, 0.5, 0.8, 0.3, 45); // long ring…
    synthClick(pcm, 0.9, 0.8, 46); // …cut short by the next click
    const events = findTransientEvents(pcm, SR);
    expect(events.length).toBeGreaterThanOrEqual(2);
    const m = measureClickDecay(pcm, SR, events[0], { stopIdx: events[1] });
    expect(m.decaySec).toBeLessThanOrEqual(0.4 + 0.01);
  });

  it('the template carries the longest measured ring, plus margin, capped', () => {
    const built = buildClickTemplate(echoClickCaptures(0.12), speechCapture());
    expect(built.separationOk).toBe(true);
    const t = built.template as ClickTemplate;
    expect(t.decayMeasuredMs).toBeGreaterThan(300);
    expect(t.decayMeasuredMs).toBeLessThan(900);
    expect(t.decayMs).toBe(
      Math.min(1500, Math.ceil(t.decayMeasuredMs * 1.25) + 25),
    );
    expect(t.decayMs).toBeGreaterThan(t.decayMeasuredMs);
    expect(built.clickDecaysSec.length).toBe(built.clickFeatures.length);
  });

  it('a version-1-shaped template has no decay and is not accepted for monitoring', () => {
    const legacy = { version: 1 } as unknown as ClickTemplate;
    expect(templateHasDecay(legacy)).toBe(false);
    expect(templateHasDecay(null)).toBe(false);
    expect(templateHasDecay(undefined)).toBe(false);
  });
});

describe('matchClickTemplate', () => {
  it('accepts a recorded-style click and rejects speech features', () => {
    const template = calibratedTemplate();
    const clicks = clickCapture();
    const clickIdx = findTransientEvents(clicks, SR)[0];
    const clickFeatures = extractFeaturesAt(clicks, SR, clickIdx);
    expect(matchClickTemplate(clickFeatures, template, 1).match).toBe(true);

    const speech = speechCapture();
    const speechIdx = findTransientEvents(speech, SR, { minPeak: 0.015 })[0];
    const speechFeatures = extractFeaturesAt(speech, SR, speechIdx);
    const verdict = matchClickTemplate(speechFeatures, template, 1);
    expect(verdict.match).toBe(false);
    expect(verdict.reasons.length).toBeGreaterThan(0);
  });
});

describe('RealtimeClickerDetector with a template', () => {
  function templatedDetector(): RealtimeClickerDetector {
    return new RealtimeClickerDetector({
      sampleRate: SR,
      cutoffHz: 3000,
      template: calibratedTemplate(),
    });
  }

  it('accepts recorded-style clicks at the calibrated level', () => {
    const pcm = new Float32Array(7 * SR);
    synthClick(pcm, 1.0, 0.8, 301);
    synthClick(pcm, 3.0, 0.75, 302);
    synthClick(pcm, 5.0, 0.85, 303);
    const detections = feedInChunks(templatedDetector(), pcm);
    expect(detections.length).toBe(3);
    expect(detections[0].timeSec).toBeGreaterThan(0.8);
    expect(detections[0].timeSec).toBeLessThan(1.3);
  });

  it('rejects sustained voiced harmonics', () => {
    const pcm = new Float32Array(4 * SR);
    synthVoiced(pcm, 0.2, 3.6, 0.5);
    expect(feedInChunks(templatedDetector(), pcm).length).toBe(0);
  });

  it('a 3 s sustained bright-noise burst produces zero toggles', () => {
    // The independent tester's passage: a sustained burst at click
    // level once toggled the state machine twice mid-burst. With
    // onset gating the burst yields at most its onset as a
    // candidate, and the onset fails the sustain axis.
    const pcm = new Float32Array(5 * SR);
    const noise = makeNoise(4242);
    const burstStart = Math.round(0.6 * SR);
    const burstLen = Math.round(3 * SR);
    let sumSq = 0;
    const raw = new Float32Array(burstLen);
    for (let k = 0; k < burstLen; k++) {
      raw[k] = noise() * 2;
      sumSq += raw[k] * raw[k];
    }
    const scale = 0.3 / Math.sqrt(sumSq / burstLen); // RMS 0.3, peaks ~0.9
    for (let k = 0; k < burstLen; k++) pcm[burstStart + k] += raw[k] * scale;
    expect(feedInChunks(templatedDetector(), pcm).length).toBe(0);
  });

  it('re-arms after a sustained burst ends: a later genuine click is detected', () => {
    const pcm = new Float32Array(6 * SR);
    const noise = makeNoise(4343);
    const burstStart = Math.round(0.6 * SR);
    const burstLen = Math.round(2 * SR);
    let sumSq = 0;
    const raw = new Float32Array(burstLen);
    for (let k = 0; k < burstLen; k++) {
      raw[k] = noise() * 2;
      sumSq += raw[k] * raw[k];
    }
    const scale = 0.3 / Math.sqrt(sumSq / burstLen);
    for (let k = 0; k < burstLen; k++) pcm[burstStart + k] += raw[k] * scale;
    synthClick(pcm, 4.2, 0.8, 909);
    const detections = feedInChunks(templatedDetector(), pcm);
    expect(detections.length).toBe(1);
    expect(detections[0].timeSec).toBeGreaterThan(4.0);
    expect(detections[0].timeSec).toBeLessThan(4.5);
  });

  it('rejects loud plosives', () => {
    const pcm = new Float32Array(4 * SR);
    synthPlosive(pcm, 0.8, 0.85, 401);
    synthPlosive(pcm, 2.2, 0.9, 402);
    expect(feedInChunks(templatedDetector(), pcm).length).toBe(0);
  });

  it('rejects loud speech at the click\u2019s own peak level when the spectrum is speech', () => {
    const pcm = new Float32Array(4 * SR);
    synthVoiced(pcm, 0.2, 3.6, 0.85);
    synthPlosive(pcm, 1.8, 0.85, 501);
    expect(feedInChunks(templatedDetector(), pcm).length).toBe(0);
  });

  it('in a mixed stream, toggles only on the click', () => {
    const pcm = new Float32Array(6 * SR);
    synthVoiced(pcm, 0.2, 1.8, 0.6);
    synthClick(pcm, 3.0, 0.8, 601);
    synthVoiced(pcm, 3.6, 2.0, 0.6);
    synthPlosive(pcm, 4.4, 0.8, 602);
    const detections = feedInChunks(templatedDetector(), pcm);
    expect(detections.length).toBe(1);
    expect(detections[0].timeSec).toBeGreaterThan(2.8);
    expect(detections[0].timeSec).toBeLessThan(3.3);
  });

  it('rejects a click far below the calibrated level window', () => {
    const pcm = new Float32Array(4 * SR);
    synthClick(pcm, 1.5, 0.15, 701); // template floor is ~0.36
    expect(feedInChunks(templatedDetector(), pcm).length).toBe(0);
  });

  it('still detects after a strong-click calibration (low recommended sensitivity)', () => {
    // Regression: calibrateFromPcm recommends sensitivity 0.15 for
    // very clean clicks (best crest >> threshold). Applied through
    // updateConfig — the worklet path — the template must still
    // accept the clicks it was built from and reject speech. (A
    // tolerance bug once scaled the level ceiling down with the
    // sensitivity and rejected every real click.)
    const detector = new RealtimeClickerDetector({
      sampleRate: SR,
      cutoffHz: 5000,
      sensitivity: 0.55,
    });
    detector.updateConfig({
      cutoffHz: 7500,
      sensitivity: 0.15,
      baselineRms: 0.012,
      template: calibratedTemplate(),
    });
    const pcm = new Float32Array(7 * SR);
    synthClick(pcm, 1.0, 0.8, 801);
    synthVoiced(pcm, 2.0, 1.8, 0.7);
    synthClick(pcm, 4.5, 0.8, 802);
    synthPlosive(pcm, 5.8, 0.85, 803);
    const detections = feedInChunks(detector, pcm);
    expect(detections.length).toBe(2);
  });
});

describe('matchClickTemplate tolerance', () => {
  it('a narrow tolerance never lowers the level ceiling below the clicks\u2019 own level', () => {
    const template = calibratedTemplate();
    const clicks = clickCapture();
    const clickIdx = findTransientEvents(clicks, SR)[0];
    const clickFeatures = extractFeaturesAt(clicks, SR, clickIdx);
    expect(matchClickTemplate(clickFeatures, template, 0.4).match).toBe(true);
    expect(matchClickTemplate(clickFeatures, template, 2).match).toBe(true);
  });
});
