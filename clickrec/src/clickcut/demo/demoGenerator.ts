import {
  AudioBufferSource,
  BufferTarget,
  canEncodeAudio,
  CanvasSource,
  Mp4OutputFormat,
  Output,
  Quality,
} from 'mediabunny';

interface DemoClipSpec {
  filename: string;
  takeNumber: number;
  durationSec: number;
  clicksSec: number[];
  notes: Array<{ start: number; end: number; label: string; color: string }>;
  lastModifiedOffsetMs: number;
}

const DEMO_CLIPS: DemoClipSpec[] = [
  {
    filename: '2026-12-04 10-00-05.mp4',
    takeNumber: 1,
    durationSec: 6.0,
    clicksSec: [1.35, 4.65],
    notes: [
      { start: 0, end: 1.35, label: 'SETUP BOOKEND (TRIMMED)', color: '#e11d48' },
      { start: 1.35, end: 4.65, label: 'TAKE 1 · INTRO DEMO', color: '#14b8a6' },
      { start: 4.65, end: 6.0, label: 'END BOOKEND (TRIMMED)', color: '#e11d48' },
    ],
    lastModifiedOffsetMs: -120_000,
  },
  {
    filename: '2026-12-04 10-01-12.mp4',
    takeNumber: 2,
    durationSec: 8.0,
    clicksSec: [1.1, 3.25, 5.15, 6.9],
    notes: [
      { start: 0, end: 1.1, label: 'SETUP BOOKEND', color: '#e11d48' },
      { start: 1.1, end: 3.25, label: 'TAKE 2A · EXPLANATION', color: '#14b8a6' },
      { start: 3.25, end: 5.15, label: 'MISTAKE / RE-DO REGION', color: '#f59e0b' },
      { start: 5.15, end: 6.9, label: 'TAKE 2B · CLEAN RETAKE', color: '#14b8a6' },
      { start: 6.9, end: 8.0, label: 'END BOOKEND', color: '#e11d48' },
    ],
    lastModifiedOffsetMs: -60_000,
  },
  {
    filename: '2026-12-04 10-02-30.mp4',
    takeNumber: 3,
    durationSec: 6.0,
    clicksSec: [1.2, 4.8],
    notes: [
      { start: 0, end: 1.2, label: 'SETUP BOOKEND', color: '#e11d48' },
      { start: 1.2, end: 4.8, label: 'TAKE 3 · WRAP-UP', color: '#14b8a6' },
      { start: 4.8, end: 6.0, label: 'END BOOKEND', color: '#e11d48' },
    ],
    lastModifiedOffsetMs: -10_000,
  },
];

let aacRegistered = false;

async function ensureAacSupport(): Promise<void> {
  if (await canEncodeAudio('aac', { numberOfChannels: 2, sampleRate: 48000 })) {
    return;
  }
  if (!aacRegistered) {
    const mod = await import('@mediabunny/aac-encoder');
    mod.registerAacEncoder();
    aacRegistered = true;
  }
}

function synthesizeDemoAudioBuffer(spec: DemoClipSpec, sampleRate = 48000): AudioBuffer {
  const totalSamples = Math.round(spec.durationSec * sampleRate);
  const channels = 2;
  const dataL = new Float32Array(totalSamples);
  const dataR = new Float32Array(totalSamples);

  // Deterministic pseudo-random helper for metallic clicker transient burst
  let seed = spec.takeNumber * 1337 + 42;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return (seed / 0xffffffff) * 2 - 1;
  };

  for (let i = 0; i < totalSamples; i++) {
    const t = i / sampleRate;
    // Soft speech-like low-mid vocal hum inside kept regions (180-680 Hz, suppressed by 5kHz HPF)
    const activeNote = spec.notes.find((n) => t >= n.start && t < n.end);
    const isSpeaking = activeNote && !activeNote.label.includes('BOOKEND');
    let vocal = 0;
    if (isSpeaking) {
      const env = 0.5 + 0.5 * Math.sin(2 * Math.PI * 3.1 * t);
      vocal =
        0.13 *
        env *
        (0.65 * Math.sin(2 * Math.PI * (185 + spec.takeNumber * 18) * t) +
          0.35 * Math.sin(2 * Math.PI * (410 + spec.takeNumber * 25) * t) +
          0.18 * Math.sin(2 * Math.PI * 720 * t));
    } else {
      // Quiet room ambience
      vocal = 0.008 * Math.sin(2 * Math.PI * 120 * t);
    }
    dataL[i] = vocal;
    dataR[i] = vocal;
  }

  // Inject realistic dog-training clicker double-snap transients (press + release 45 ms apart)
  for (const clickSec of spec.clicksSec) {
    const snapOffsets = [0, 0.045];
    for (let sIdx = 0; sIdx < snapOffsets.length; sIdx++) {
      const startSample = Math.round((clickSec + snapOffsets[sIdx]) * sampleRate);
      const snapLen = Math.round(0.0045 * sampleRate); // 4.5 ms metallic transient
      const gain = sIdx === 0 ? 0.92 : 0.72;
      for (let k = 0; k < snapLen; k++) {
        const idx = startSample + k;
        if (idx < 0 || idx >= totalSamples) continue;
        const localT = k / sampleRate;
        const decay = Math.exp(-localT * 950);
        // Broadband 5.8 kHz + 8.2 kHz metallic ring + sharp impulse
        const metallic =
          0.55 * Math.sin(2 * Math.PI * 5900 * localT) +
          0.35 * Math.sin(2 * Math.PI * 8400 * localT) +
          0.45 * nextRand();
        const sample = gain * decay * metallic;
        dataL[idx] = Math.max(-0.98, Math.min(0.98, dataL[idx] + sample));
        dataR[idx] = Math.max(-0.98, Math.min(0.98, dataR[idx] + sample));
      }
    }
  }

  // Use OfflineAudioContext when available in browser to construct AudioBuffer cleanly
  const offline = new OfflineAudioContext(channels, totalSamples, sampleRate);
  const buffer = offline.createBuffer(channels, totalSamples, sampleRate);
  buffer.copyToChannel(dataL, 0);
  buffer.copyToChannel(dataR, 1);
  return buffer;
}

function drawDemoFrame(
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  w: number,
  h: number,
  spec: DemoClipSpec,
  t: number,
): void {
  ctx.fillStyle = '#0e1116';
  ctx.fillRect(0, 0, w, h);

  const note =
    spec.notes.find((n) => t >= n.start && t <= n.end) ?? spec.notes[spec.notes.length - 1];
  const nearClick = spec.clicksSec.some((c) => Math.abs(t - c) <= 0.09);

  // Subtle backdrop accent bar
  ctx.fillStyle = note?.color ?? '#14b8a6';
  ctx.fillRect(0, 0, w, 6);

  // Studio frame card
  ctx.fillStyle = '#171c24';
  ctx.fillRect(28, 28, w - 56, h - 56);
  ctx.strokeStyle = nearClick ? '#f59e0b' : '#2a3240';
  ctx.lineWidth = nearClick ? 3 : 1.5;
  ctx.strokeRect(28, 28, w - 56, h - 56);

  // OBS Badge & Filename
  ctx.fillStyle = '#9aa5b4';
  ctx.font = '600 13px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.fillText(`OBS TAKE #${spec.takeNumber}  ·  ${spec.filename}`, 48, 62);

  // Running Timecode
  ctx.fillStyle = '#eef2f6';
  ctx.font = '700 42px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.fillText(`${t.toFixed(2)}s`, 48, 128);

  // Section badge
  ctx.fillStyle = note?.color ?? '#14b8a6';
  ctx.font = '700 16px system-ui, -apple-system, sans-serif';
  ctx.fillText(note?.label ?? 'CONTENT', 48, 168);

  // Click flash callout
  if (nearClick) {
    ctx.fillStyle = '#f59e0b';
    ctx.fillRect(w - 196, 48, 148, 34);
    ctx.fillStyle = '#0b0d10';
    ctx.font = '800 13px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillText('CLICK SNAP!', w - 178, 70);
  }

  // Simulated audio meter + motion indicator so playback motion is unmistakable
  const barWidth = w - 96;
  const barY = h - 92;
  ctx.fillStyle = '#0b0d10';
  ctx.fillRect(48, barY, barWidth, 16);
  const progress = Math.min(1, t / spec.durationSec);
  ctx.fillStyle = note?.color ?? '#14b8a6';
  ctx.fillRect(48, barY, Math.round(barWidth * progress), 16);

  // Click marker ticks on demo progress bar
  for (const c of spec.clicksSec) {
    const cx = 48 + Math.round((c / spec.durationSec) * barWidth);
    ctx.fillStyle = '#f59e0b';
    ctx.fillRect(cx - 2, barY - 6, 4, 28);
  }

  ctx.fillStyle = '#6f7c8e';
  ctx.font = '500 12px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.fillText('640×360 @ 30fps  ·  H.264 + AAC 48kHz  ·  Synthetic Clicker Audio', 48, h - 46);
}

export async function generateDemoObsTakes(
  onProgress?: (completed: number, total: number, currentName: string) => void,
): Promise<File[]> {
  await ensureAacSupport();
  const width = 640;
  const height = 360;
  const fps = 30;
  const frameDur = 1 / fps;
  const files: File[] = [];
  const now = Date.now();

  // Check whether hardware or software AVC is supported
  let hwAccel: 'no-preference' | 'prefer-software' = 'no-preference';
  if (typeof VideoEncoder !== 'undefined') {
    const hwCheck = await VideoEncoder.isConfigSupported({
      codec: 'avc1.42c01e',
      width,
      height,
      bitrate: 1_500_000,
      framerate: fps,
      avc: { format: 'avc' },
    }).catch(() => ({ supported: false }));
    if (!hwCheck.supported) {
      hwAccel = 'prefer-software';
    }
  }

  for (let idx = 0; idx < DEMO_CLIPS.length; idx++) {
    const spec = DEMO_CLIPS[idx];
    onProgress?.(idx, DEMO_CLIPS.length, spec.filename);

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d')!;

    const target = new BufferTarget();
    const output = new Output({
      format: new Mp4OutputFormat({ fastStart: 'in-memory' }),
      target,
    });

    const videoSource = new CanvasSource(canvas, {
      codec: 'avc',
      quality: new Quality({ bitrate: 1_500_000 }),
      fullCodecString: 'avc1.42c01e',
      keyFrameInterval: 1,
      hardwareAcceleration: hwAccel,
    });
    const audioSource = new AudioBufferSource({
      codec: 'aac',
      quality: new Quality({ bitrate: 128_000 }),
      fullCodecString: 'mp4a.40.2',
    });

    output.addVideoTrack(videoSource, { frameRate: fps });
    output.addAudioTrack(audioSource);
    await output.start();

    const frameCount = Math.round(spec.durationSec * fps);
    for (let f = 0; f < frameCount; f++) {
      const t = f * frameDur;
      drawDemoFrame(ctx, width, height, spec, t);
      await videoSource.add(t, frameDur);
    }
    videoSource.close();

    const audioBuf = synthesizeDemoAudioBuffer(spec, 48000);
    await audioSource.add(audioBuf);
    audioSource.close();

    await output.finalize();
    const file = new File([target.buffer!], spec.filename, {
      type: 'video/mp4',
      lastModified: now + spec.lastModifiedOffsetMs,
    });
    files.push(file);
  }

  onProgress?.(DEMO_CLIPS.length, DEMO_CLIPS.length, 'Complete');
  return files;
}
