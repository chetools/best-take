export interface MicAutoSelectResult {
  deviceId: string;
  label: string;
  active: boolean;
  peak: number;
  probedCount: number;
}

export interface AnalyserLike {
  fftSize: number;
  getFloatTimeDomainData(array: Float32Array): void;
}

export interface AudioSourceLike {
  connect(destination: AnalyserLike): void;
  disconnect(): void;
}

export interface AudioContextLike {
  state: AudioContextState;
  resume(): Promise<void>;
  close(): Promise<void>;
  createMediaStreamSource(stream: MediaStream): AudioSourceLike;
  createAnalyser(): AnalyserLike;
}

export interface MicAutoSelectOptions {
  getUserMedia?: (constraints: MediaStreamConstraints) => Promise<MediaStream>;
  createAudioContext?: () => AudioContextLike;
  sampleWindowMs?: number;
  openTimeoutMs?: number;
  maxCandidates?: number;
  activityPeakThreshold?: number;
}

const BUILTIN_MIC_PATTERN =
  /built[- ]?in|internal|macbook|laptop|integrated|array|realtek|intel\b|smart sound|coreaudio|apple|notebook|digital mic/i;

const VIRTUAL_OR_BT_PATTERN =
  /virtual|vb-cable|blackhole|soundflower|loopback|monitor of|stereo mix|what u hear|ndi|obs|iphone|continuity|hands-free|ag audio|dummy|null/i;

const DEFAULT_LABEL_PATTERN = /^default\s*[-–—]/i;

function stopStreamTracks(stream: MediaStream | null | undefined): void {
  if (!stream || typeof stream.getTracks !== 'function') return;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // Ignore already-stopped tracks.
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  onLateResolve?: (value: T) => void,
): Promise<{ timedOut: true } | { timedOut: false; value: T }> {
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  return new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve({ timedOut: true });
      }
    }, ms);
    promise.then(
      (value) => {
        if (timer !== undefined) clearTimeout(timer);
        if (settled) {
          onLateResolve?.(value);
          return;
        }
        settled = true;
        resolve({ timedOut: false, value });
      },
      (err) => {
        if (timer !== undefined) clearTimeout(timer);
        if (settled) return;
        settled = true;
        reject(err);
      },
    );
  });
}

function tierForMicrophone(mic: MediaDeviceInfo): 0 | 1 | 2 | 3 {
  const label = mic.label ?? '';
  if (VIRTUAL_OR_BT_PATTERN.test(label)) {
    return 3;
  }
  if (BUILTIN_MIC_PATTERN.test(label)) {
    return 0;
  }
  if (mic.deviceId === 'default' || DEFAULT_LABEL_PATTERN.test(label)) {
    return 1;
  }
  return 2;
}

/**
 * Ranks audioinput devices so the built-in laptop mic is probed first,
 * followed by system default, other physical mics, and finally virtual/Bluetooth.
 * Also drops redundant `'communications'` and `'default'` aliases when an
 * equivalent specific device shares the same non-empty `groupId`.
 */
export function rankMicrophonesForAutoSelect(
  microphones: readonly MediaDeviceInfo[],
): MediaDeviceInfo[] {
  const seenIds = new Set<string>();
  const deduped: MediaDeviceInfo[] = [];
  for (const dev of microphones) {
    if (dev.kind !== 'audioinput') continue;
    const id = dev.deviceId ?? '';
    if (id.length > 0) {
      if (seenIds.has(id)) continue;
      seenIds.add(id);
    } else if (deduped.some((d) => (d.deviceId ?? '') === '')) {
      continue;
    }
    deduped.push(dev);
  }

  if (deduped.length === 0) return [];

  const nonAlias = deduped.filter(
    (d) => d.deviceId !== 'default' && d.deviceId !== 'communications',
  );
  const specificGroupIds = new Set(
    nonAlias.map((d) => d.groupId).filter((g) => typeof g === 'string' && g.length > 0),
  );

  const filtered = deduped.filter((dev) => {
    if (dev.deviceId === 'communications' && deduped.length > 1) {
      return false;
    }
    if (
      dev.deviceId === 'default' &&
      dev.groupId &&
      specificGroupIds.has(dev.groupId)
    ) {
      return false;
    }
    return true;
  });

  const target = filtered.length > 0 ? filtered : deduped;
  return target
    .map((mic, index) => ({ mic, index, tier: tierForMicrophone(mic) }))
    .sort((a, b) => a.tier - b.tier || a.index - b.index)
    .map((entry) => entry.mic);
}

interface ProbeOutcome {
  mic: MediaDeviceInfo;
  live: boolean;
  active: boolean;
  peak: number;
}

async function probeCandidate(
  mic: MediaDeviceInfo,
  ctx: AudioContextLike | null,
  ctxRunning: boolean,
  getUserMediaFn: (constraints: MediaStreamConstraints) => Promise<MediaStream>,
  opts: {
    sampleWindowMs: number;
    openTimeoutMs: number;
    activityPeakThreshold: number;
  },
): Promise<ProbeOutcome> {
  const audioConstraint: boolean | MediaTrackConstraints =
    mic.deviceId && mic.deviceId !== 'default'
      ? {
          deviceId: { exact: mic.deviceId },
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        }
      : {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        };

  let stream: MediaStream | null = null;
  let source: AudioSourceLike | null = null;
  try {
    const opened = await withTimeout(
      getUserMediaFn({ audio: audioConstraint, video: false }),
      opts.openTimeoutMs,
      (lateStream) => stopStreamTracks(lateStream),
    );
    if (opened.timedOut) {
      return { mic, live: false, active: false, peak: 0 };
    }
    stream = opened.value;

    const audioTracks =
      typeof stream.getAudioTracks === 'function' ? stream.getAudioTracks() : [];
    const primary = audioTracks[0];
    const live = Boolean(primary && primary.readyState === 'live' && !primary.muted);
    if (!live) {
      return { mic, live: false, active: false, peak: 0 };
    }

    if (!ctx || !ctxRunning) {
      return { mic, live: true, active: false, peak: 0 };
    }

    source = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    source.connect(analyser);

    const buf = new Float32Array(analyser.fftSize);
    const totalMs = Math.max(20, opts.sampleWindowMs);
    const steps = Math.max(1, Math.min(4, Math.ceil(totalMs / 35)));
    const stepMs = totalMs / steps;

    let maxPeak = 0;
    let minSample = Infinity;
    let maxSample = -Infinity;

    for (let i = 0; i < steps; i++) {
      await sleep(stepMs);
      analyser.getFloatTimeDomainData(buf);
      for (let k = 0; k < buf.length; k++) {
        const s = buf[k];
        if (!Number.isFinite(s)) continue;
        const a = Math.abs(s);
        if (a > maxPeak) maxPeak = a;
        if (s < minSample) minSample = s;
        if (s > maxSample) maxSample = s;
      }
      const hasVariance =
        Number.isFinite(minSample) &&
        Number.isFinite(maxSample) &&
        maxSample - minSample > 1e-7;
      if (maxPeak > opts.activityPeakThreshold && hasVariance) {
        return { mic, live: true, active: true, peak: maxPeak };
      }
    }

    const hasVariance =
      Number.isFinite(minSample) &&
      Number.isFinite(maxSample) &&
      maxSample - minSample > 1e-7;
    const active = maxPeak > opts.activityPeakThreshold && hasVariance;
    return { mic, live: true, active, peak: maxPeak };
  } catch {
    return { mic, live: false, active: false, peak: 0 };
  } finally {
    if (source) {
      try {
        source.disconnect();
      } catch {
        // Ignore disconnect error on closed context.
      }
    }
    stopStreamTracks(stream);
  }
}

/**
 * Quickly scans ranked microphones (typically ~100 ms on the first active
 * built-in mic) and selects the first active live input, falling back cleanly
 * when AudioContext autoplay is suspended or signals are silent.
 */
export async function detectBestActiveMicrophone(
  microphones: readonly MediaDeviceInfo[],
  opts?: MicAutoSelectOptions,
): Promise<MicAutoSelectResult | null> {
  const ranked = rankMicrophonesForAutoSelect(microphones);
  if (ranked.length === 0) return null;

  const getUserMediaFn =
    opts?.getUserMedia ??
    (typeof navigator !== 'undefined' && navigator.mediaDevices?.getUserMedia
      ? (c: MediaStreamConstraints) => navigator.mediaDevices.getUserMedia(c)
      : null);

  if (!getUserMediaFn) {
    return {
      deviceId: ranked[0].deviceId,
      label: ranked[0].label,
      active: false,
      peak: 0,
      probedCount: 0,
    };
  }

  const maxCandidates = Math.max(1, opts?.maxCandidates ?? 6);
  const candidates = ranked.slice(0, maxCandidates);
  const sampleWindowMs = opts?.sampleWindowMs ?? 100;
  const openTimeoutMs = opts?.openTimeoutMs ?? 350;
  const activityPeakThreshold = opts?.activityPeakThreshold ?? 1e-5;

  let ctx: AudioContextLike | null = null;
  let ctxRunning = false;
  try {
    if (opts?.createAudioContext) {
      ctx = opts.createAudioContext();
    } else if (typeof AudioContext !== 'undefined') {
      ctx = new AudioContext() as unknown as AudioContextLike;
    }
    if (ctx) {
      if (ctx.state === 'suspended') {
        await withTimeout(ctx.resume().catch(() => {}), 50);
      }
      ctxRunning = ctx.state === 'running';
    }
  } catch {
    ctx = null;
    ctxRunning = false;
  }

  let probedCount = 0;
  const outcomes: ProbeOutcome[] = [];

  try {
    // Phase 1: probe the top-ranked (built-in laptop) mic alone for immediate return.
    probedCount += 1;
    const first = await probeCandidate(
      candidates[0],
      ctx,
      ctxRunning,
      getUserMediaFn,
      { sampleWindowMs, openTimeoutMs, activityPeakThreshold },
    );
    outcomes.push(first);

    if (first.active || (!ctxRunning && first.live)) {
      return {
        deviceId: first.mic.deviceId,
        label: first.mic.label,
        active: first.active,
        peak: first.peak,
        probedCount,
      };
    }

    // Phase 2: probe remaining candidates in parallel batches of 3.
    for (let start = 1; start < candidates.length; start += 3) {
      const batch = candidates.slice(start, start + 3);
      probedCount += batch.length;
      const batchOutcomes = await Promise.all(
        batch.map((mic) =>
          probeCandidate(mic, ctx, ctxRunning, getUserMediaFn, {
            sampleWindowMs,
            openTimeoutMs,
            activityPeakThreshold,
          }),
        ),
      );
      outcomes.push(...batchOutcomes);

      const firstActive = batchOutcomes.find((o) => o.active);
      if (firstActive) {
        return {
          deviceId: firstActive.mic.deviceId,
          label: firstActive.mic.label,
          active: true,
          peak: firstActive.peak,
          probedCount,
        };
      }
      if (!ctxRunning) {
        const firstLive = batchOutcomes.find((o) => o.live);
        if (firstLive) {
          return {
            deviceId: firstLive.mic.deviceId,
            label: firstLive.mic.label,
            active: false,
            peak: 0,
            probedCount,
          };
        }
      }
    }

    const fallbackLive = outcomes.find((o) => o.live);
    const chosen = fallbackLive?.mic ?? candidates[0];
    return {
      deviceId: chosen.deviceId,
      label: chosen.label,
      active: false,
      peak: fallbackLive?.peak ?? 0,
      probedCount,
    };
  } finally {
    if (ctx && typeof ctx.close === 'function') {
      await ctx.close().catch(() => {});
    }
  }
}
