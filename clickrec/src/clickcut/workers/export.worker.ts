import {
  ALL_FORMATS,
  AudioSampleSource,
  BlobSource,
  BufferTarget,
  canEncodeAudio,
  EncodedPacket,
  EncodedPacketSink,
  Input,
  InputAudioTrack,
  InputVideoTrack,
  Mp4OutputFormat,
  Output,
  Quality,
  StreamTarget,
  VideoSampleSink,
  VideoSampleSource,
} from 'mediabunny';
import {
  stitchAudioIntervalsToSource,
  StitchAudioJobItem,
  TARGET_AUDIO_SAMPLE_RATE,
} from '../export/audioStitcher';
import { checkStreamCompatibility } from '../core/timeline';
import {
  CapturedMoovBox,
  createPatchingWritableStream,
  PatchSpec,
  patchVideoSampleEntryFourCC,
} from '../media/isobmffPatcher';
import {
  injectInBandParameterSets,
  toInBandCodecString,
} from '../media/nalUtils';
import {
  ExportMode,
  ExportProgress,
  ExportResult,
  KeptInterval,
  PreflightResult,
  StreamInfo,
  Take,
} from '../types/project';

export interface ExportTakeJob {
  takeId: string;
  filename: string;
  file: File;
  selectedAudioTrackIndex: number;
  streamInfo: StreamInfo;
  intervals: KeptInterval[];
}

export type ExportWorkerRequest =
  | {
      type: 'PREFLIGHT';
      requestId: string;
      takes: Array<{
        id: string;
        filename: string;
        file: File;
        selectedAudioTrackIndex: number;
        streamInfo: StreamInfo;
      }>;
    }
  | {
      type: 'RUN_EXPORT';
      requestId: string;
      mode: 'smart_cut' | 'compatibility';
      jobs: ExportTakeJob[];
      qualityPreset: 'high' | 'medium';
      fileHandle?: FileSystemFileHandle;
      useOpfs?: boolean;
      outputFilename: string;
    }
  | {
      type: 'CANCEL_EXPORT';
    };

export type ExportWorkerResponse =
  | {
      type: 'PREFLIGHT_RESULT';
      requestId: string;
      result: PreflightResult;
    }
  | {
      type: 'EXPORT_PROGRESS';
      requestId: string;
      progress: ExportProgress;
    }
  | {
      type: 'EXPORT_COMPLETE';
      requestId: string;
      result: ExportResult;
    }
  | {
      type: 'EXPORT_ERROR';
      requestId: string;
      error: string;
      aborted?: boolean;
    };

let activeAbortController: AbortController | null = null;
let aacPolyfillRegistered = false;

function toUint8(data: AllowSharedBufferSource): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return new Uint8Array(data);
}

async function ensureAacEncoderReady(): Promise<boolean> {
  if (aacPolyfillRegistered) return true;
  if (await canEncodeAudio('aac', { numberOfChannels: 2, sampleRate: TARGET_AUDIO_SAMPLE_RATE })) {
    return false; // native
  }
  const mod = await import('@mediabunny/aac-encoder');
  mod.registerAacEncoder();
  aacPolyfillRegistered = true;
  return true;
}

function buildAvcFallbackCodecString(width: number, height: number, constrainedBaseline = true): string {
  const mbs = Math.ceil(width / 16) * Math.ceil(height / 16);
  let level = 0x1f; // 3.1
  if (mbs > 8704) level = 0x33; // 5.1
  else if (mbs > 8192) level = 0x2a; // 4.2
  else if (mbs > 5120) level = 0x28; // 4.0
  else if (mbs > 3600) level = 0x20; // 3.2
  else if (mbs <= 1620) level = 0x1e; // 3.0
  const profile = constrainedBaseline ? '42c0' : '4d40';
  return `avc1.${profile}${level.toString(16).padStart(2, '0')}`;
}

function estimateTargetBitrate(width: number, height: number, fps: number, preset: 'high' | 'medium' = 'high'): number {
  const pixels = Math.max(320 * 240, width * height);
  const scale = pixels / (1920 * 1080);
  const fpsScale = Math.max(0.5, Math.min(2, fps / 30));
  const base = preset === 'high' ? 8_000_000 : 4_500_000;
  return Math.round(Math.max(1_200_000, Math.min(25_000_000, base * scale * fpsScale)));
}

interface EncoderProbeResult {
  supported: boolean;
  matchedSourceConfig: boolean;
  usedSoftwareFallback: boolean;
  config: VideoEncoderConfig | null;
  emittedDescription: Uint8Array | null;
  error?: string;
}

async function runSingleGopTestEncode(config: VideoEncoderConfig): Promise<{
  ok: boolean;
  description: Uint8Array | null;
  error?: string;
}> {
  if (typeof VideoEncoder === 'undefined') {
    return { ok: false, description: null, error: 'WebCodecs VideoEncoder unavailable in this browser.' };
  }
  let support: VideoEncoderSupport;
  try {
    support = await VideoEncoder.isConfigSupported(config);
  } catch (err) {
    return { ok: false, description: null, error: err instanceof Error ? err.message : String(err) };
  }
  if (!support.supported) {
    return { ok: false, description: null, error: `Config unsupported: ${config.codec}` };
  }

  let emittedDescription: Uint8Array | null = null;
  let outputCount = 0;
  let encodeErr: Error | null = null;

  const encoder = new VideoEncoder({
    output: (_chunk, meta) => {
      outputCount++;
      if (!emittedDescription && meta?.decoderConfig?.description) {
        emittedDescription = new Uint8Array(toUint8(meta.decoderConfig.description));
      }
    },
    error: (err) => {
      encodeErr = err;
    },
  });

  try {
    encoder.configure(support.config ?? config);
    const w = Math.max(2, config.width & ~1);
    const h = Math.max(2, config.height & ~1);
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.fillStyle = '#181c23';
      ctx.fillRect(0, 0, w, h);
    }
    const fps = config.framerate && config.framerate > 0 ? config.framerate : 30;
    const durUs = Math.round(1_000_000 / fps);

    for (let i = 0; i < 4; i++) {
      const frame = new VideoFrame(canvas, {
        timestamp: i * durUs,
        duration: durUs,
      });
      encoder.encode(frame, { keyFrame: i === 0 });
      frame.close();
    }

    // Watchdog timeout against silent encoder stalls (e.g. WebKit High Profile issue)
    await Promise.race([
      encoder.flush(),
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error('1-GOP test encode timed out (encoder stalled).')), 4000);
      }),
    ]);

    if (encodeErr) {
      return { ok: false, description: null, error: (encodeErr as Error).message };
    }
    if (outputCount === 0) {
      return { ok: false, description: null, error: 'Encoder produced 0 output chunks.' };
    }
    return { ok: true, description: emittedDescription };
  } catch (err) {
    return { ok: false, description: null, error: err instanceof Error ? err.message : String(err) };
  } finally {
    try {
      if (encoder.state !== 'closed') encoder.close();
    } catch {
      // ignore close errors
    }
  }
}

async function probeBestVideoEncoderConfig(
  streamInfo: StreamInfo,
  preferSourceCodec: boolean,
  preset: 'high' | 'medium' = 'high',
): Promise<EncoderProbeResult> {
  const width = Math.max(2, streamInfo.width & ~1);
  const height = Math.max(2, streamInfo.height & ~1);
  const fps = streamInfo.fps > 0 ? streamInfo.fps : 30;
  const bitrate = estimateTargetBitrate(width, height, fps, preset);

  const srcCodec = streamInfo.videoCodecString || buildAvcFallbackCodecString(width, height, false);
  const avcSafeCodec = buildAvcFallbackCodecString(width, height, true);

  const candidates: Array<{
    cfg: VideoEncoderConfig;
    matchedSource: boolean;
    software: boolean;
  }> = [];

  if (preferSourceCodec && (streamInfo.videoCodec === 'avc' || streamInfo.videoCodec === 'hevc' || streamInfo.videoCodec === 'vp9' || streamInfo.videoCodec === 'av1' || streamInfo.videoCodec === 'vp8')) {
    const containerExt: Partial<VideoEncoderConfig> =
      streamInfo.videoCodec === 'avc'
        ? { avc: { format: 'avc' } }
        : streamInfo.videoCodec === 'hevc'
          ? ({ hevc: { format: 'hevc' } } as Partial<VideoEncoderConfig>)
          : {};

    candidates.push({
      cfg: {
        codec: srcCodec,
        width,
        height,
        framerate: fps,
        bitrate,
        bitrateMode: 'variable',
        latencyMode: 'quality',
        hardwareAcceleration: 'no-preference',
        ...containerExt,
      },
      matchedSource: true,
      software: false,
    });

    candidates.push({
      cfg: {
        codec: srcCodec,
        width,
        height,
        framerate: fps,
        bitrate,
        hardwareAcceleration: 'prefer-software',
        ...containerExt,
      },
      matchedSource: true,
      software: true,
    });
  }

  // Universal AVC fallback for Compatibility Mode or mismatched profiles
  candidates.push({
    cfg: {
      codec: avcSafeCodec,
      width,
      height,
      framerate: fps,
      bitrate,
      bitrateMode: 'variable',
      latencyMode: 'quality',
      hardwareAcceleration: 'no-preference',
      avc: { format: 'avc' },
    },
    matchedSource: srcCodec.toLowerCase() === avcSafeCodec.toLowerCase(),
    software: false,
  });

  candidates.push({
    cfg: {
      codec: avcSafeCodec,
      width,
      height,
      framerate: fps,
      bitrate,
      hardwareAcceleration: 'prefer-software',
      avc: { format: 'avc' },
    },
    matchedSource: false,
    software: true,
  });

  let lastErr = 'No supported WebCodecs VideoEncoder profile found.';
  for (const cand of candidates) {
    const res = await runSingleGopTestEncode(cand.cfg);
    if (res.ok) {
      return {
        supported: true,
        matchedSourceConfig: cand.matchedSource,
        usedSoftwareFallback: cand.software,
        config: cand.cfg,
        emittedDescription: res.description,
      };
    }
    if (res.error) lastErr = res.error;
  }

  return {
    supported: false,
    matchedSourceConfig: false,
    usedSoftwareFallback: false,
    config: null,
    emittedDescription: null,
    error: lastErr,
  };
}

async function handlePreflight(
  req: Extract<ExportWorkerRequest, { type: 'PREFLIGHT' }>,
): Promise<PreflightResult> {
  const pseudoTakes: Take[] = req.takes.map((t) => ({
    id: t.id,
    file: t.file,
    filename: t.filename,
    fileSize: t.file.size,
    container: t.filename.toLowerCase().endsWith('.mkv') ? 'mkv' : 'mp4',
    duration: 1,
    obsTimestamp: null,
    lastModified: t.file.lastModified,
    streamInfo: t.streamInfo,
    selectedAudioTrackIndex: t.selectedAudioTrackIndex,
    sensitivity: 0.55,
    hpfCutoffHz: 5000,
    clickPaddingSec: 0.25,
    markers: [],
    segments: [],
    waveformPeaks: new Float32Array(0),
    envelope: null,
    scanStatus: 'ready',
    scanProgress: 1,
  }));

  const compat = checkStreamCompatibility(pseudoTakes);
  const usedWasmAac = await ensureAacEncoderReady();
  const refInfo = req.takes[0]?.streamInfo;

  if (!refInfo || refInfo.width <= 0) {
    return {
      compatible: false,
      recommendedMode: 'native_script',
      reasons: ['No scanned video stream metadata available.'],
      warnings: [],
      encoderSupported: false,
      encoderMatchedConfig: false,
      requiresInBandParamSets: false,
      usedSoftwareFallback: false,
      usedWasmAac,
      testedCodecString: '',
    };
  }

  const probe = await probeBestVideoEncoderConfig(refInfo, true, 'high');
  const reasons = [...compat.reasons];
  const warnings = [...compat.warnings];

  if (!probe.supported) {
    reasons.push(probe.error ?? 'Browser cannot encode video via WebCodecs.');
  } else if (!probe.matchedSourceConfig && compat.smartCutCompatible) {
    warnings.push(
      `Browser VideoEncoder fell back to "${probe.config?.codec}" instead of source "${refInfo.videoCodecString}". Compatibility Mode is recommended if Smart Cut shows visual artifacts.`,
    );
  }

  if (usedWasmAac) {
    warnings.push(
      'Native AAC encoding is unavailable in this browser; using @mediabunny/aac-encoder WASM fallback.',
    );
  }

  let recommendedMode: ExportMode = 'smart_cut';
  if (!probe.supported) {
    recommendedMode = 'native_script';
  } else if (!compat.smartCutCompatible || !probe.matchedSourceConfig) {
    recommendedMode = 'compatibility';
  }

  return {
    compatible: compat.smartCutCompatible && probe.supported && probe.matchedSourceConfig,
    recommendedMode,
    reasons,
    warnings,
    encoderSupported: probe.supported,
    encoderMatchedConfig: probe.matchedSourceConfig,
    requiresInBandParamSets: compat.requiresInBandParamSets,
    usedSoftwareFallback: probe.usedSoftwareFallback,
    usedWasmAac,
    testedCodecString: probe.config?.codec ?? refInfo.videoCodecString,
  };
}

interface GopPlan {
  copyStartKey: EncodedPacket | null;
  copyEndKey: EncodedPacket | null;
  copyEndTime: number;
}

/**
 * Inspects keyframe boundaries inside [tStart, tEnd] using lightweight metadataOnly reads
 * so interior closed GOPs can be stream-copied safely without orphaned B-frames.
 */
async function planIntervalGops(
  sink: EncodedPacketSink,
  kPrev: EncodedPacket | null,
  tStart: number,
  tEnd: number,
): Promise<GopPlan> {
  if (!kPrev) {
    return { copyStartKey: null, copyEndKey: null, copyEndTime: tEnd };
  }

  const firstCand =
    Math.abs(kPrev.timestamp - tStart) <= 0.002
      ? kPrev
      : await sink.getNextKeyPacket(kPrev, { verifyKeyPackets: true });

  if (!firstCand || firstCand.timestamp >= tEnd - 0.002) {
    return { copyStartKey: null, copyEndKey: null, copyEndTime: tEnd };
  }

  // Walk packets metadataOnly from firstCand up to tEnd + 0.5s to identify closed complete GOPs
  interface GopGroup {
    keyPacket: EncodedPacket;
    minPts: number;
    maxEndPts: number;
    packetCount: number;
    nextKeyPacket: EncodedPacket | null;
  }

  const groups: GopGroup[] = [];
  let current: GopGroup | null = null;
  let reachedEof = true;

  for await (const pkt of sink.packets(firstCand, undefined, { metadataOnly: true })) {
    if (pkt.type === 'key') {
      if (current) {
        current.nextKeyPacket = pkt;
        groups.push(current);
      }
      if (pkt.timestamp >= tEnd - 0.002) {
        reachedEof = false;
        current = null;
        break;
      }
      current = {
        keyPacket: pkt,
        minPts: pkt.timestamp,
        maxEndPts: pkt.timestamp + pkt.duration,
        packetCount: 1,
        nextKeyPacket: null,
      };
    } else if (current) {
      current.minPts = Math.min(current.minPts, pkt.timestamp);
      current.maxEndPts = Math.max(current.maxEndPts, pkt.timestamp + pkt.duration);
      current.packetCount++;
    }
  }
  if (current) {
    groups.push(current);
  }

  // Pick contiguous closed GOPs strictly fitting within [tStart, tEnd]
  let copyStartKey: EncodedPacket | null = null;
  let copyEndKey: EncodedPacket | null = null;
  let copyEndTime = tEnd;

  for (let i = 0; i < groups.length; i++) {
    const g = groups[i];
    const isClosedGop = g.minPts >= g.keyPacket.timestamp - 0.0005;
    const fitsEnd = g.maxEndPts <= tEnd + 0.015 || (g.nextKeyPacket === null && reachedEof && g.keyPacket.timestamp < tEnd);
    if (!copyStartKey) {
      if (isClosedGop && fitsEnd) {
        copyStartKey = g.keyPacket;
        copyEndKey = g.nextKeyPacket;
        copyEndTime = g.nextKeyPacket ? g.nextKeyPacket.timestamp : Math.min(tEnd, g.maxEndPts);
      }
    } else if (isClosedGop && fitsEnd) {
      copyEndKey = g.nextKeyPacket;
      copyEndTime = g.nextKeyPacket ? g.nextKeyPacket.timestamp : Math.min(tEnd, g.maxEndPts);
    } else {
      break;
    }
  }

  return {
    copyStartKey,
    copyEndKey,
    copyEndTime,
  };
}

interface EncodedEmissionState {
  videoMetaSent: boolean;
  lastKeyMaxPts: number;
  maxPtsSeen: number;
  copiedFrames: number;
  reencodedFrames: number;
}

async function reencodeVideoRange(options: {
  videoTrack: InputVideoTrack;
  sink: EncodedPacketSink;
  decodeStartPacket: EncodedPacket;
  keepStart: number;
  keepEnd: number;
  outOffset: number;
  intervalStart: number;
  fps: number;
  codec: 'avc' | 'hevc' | 'vp8' | 'vp9' | 'av1';
  outputCodecString: string;
  useInBandParamSets: boolean;
  decoderConfig: VideoDecoderConfig;
  encoderConfig: VideoEncoderConfig;
  videoPacketSource: import('mediabunny').EncodedVideoPacketSource;
  emissionState: EncodedEmissionState;
  signal: AbortSignal;
}): Promise<number> {
  const {
    sink,
    decodeStartPacket,
    keepStart,
    keepEnd,
    outOffset,
    intervalStart,
    fps,
    codec,
    outputCodecString,
    useInBandParamSets,
    decoderConfig,
    encoderConfig,
    videoPacketSource,
    emissionState,
    signal,
  } = options;

  let startPacket = decodeStartPacket;
  if (startPacket.isMetadataOnly) {
    const resolved =
      (await sink.getKeyPacket(startPacket.timestamp, { verifyKeyPackets: true })) ??
      (await sink.getPacket(startPacket.timestamp));
    if (!resolved || resolved.isMetadataOnly) {
      throw new Error(`Failed to resolve full packet at ${startPacket.timestamp.toFixed(3)}s.`);
    }
    startPacket = resolved;
  }

  const defaultFrameDurUs = Math.round(1_000_000 / Math.max(1, fps));
  const pendingOut: Array<{ packet: EncodedPacket; meta?: EncodedVideoChunkMetadata }> = [];
  let encoderError: Error | null = null;
  let decoderError: Error | null = null;
  let lastMeta: EncodedVideoChunkMetadata | undefined;
  let framesSentToEncoder = 0;
  let lastRebasedUs = -1;
  const entryFloorUs =
    emissionState.maxPtsSeen >= 0 ? Math.ceil(emissionState.maxPtsSeen * 1_000_000) + 500 : 0;

  const encoder = new VideoEncoder({
    output: (chunk, meta) => {
      if (meta?.decoderConfig) {
        lastMeta = meta;
      }
      let data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);

      const desc = lastMeta?.decoderConfig?.description;
      if (
        useInBandParamSets &&
        chunk.type === 'key' &&
        (codec === 'avc' || codec === 'hevc') &&
        desc
      ) {
        data = injectInBandParameterSets(data, codec, toUint8(desc)) as Uint8Array<ArrayBuffer>;
      }

      const tsSec = chunk.timestamp / 1_000_000;
      const durSec = (chunk.duration ?? defaultFrameDurUs) / 1_000_000;
      const pkt = new EncodedPacket(data, chunk.type, tsSec, durSec);

      let outMeta: EncodedVideoChunkMetadata | undefined;
      if (!emissionState.videoMetaSent && lastMeta?.decoderConfig) {
        outMeta = {
          decoderConfig: {
            ...lastMeta.decoderConfig,
            codec: outputCodecString,
            codedWidth: encoderConfig.width,
            codedHeight: encoderConfig.height,
            ...(decoderConfig.colorSpace ? { colorSpace: decoderConfig.colorSpace } : {}),
          },
        };
        emissionState.videoMetaSent = true;
      }

      pendingOut.push({ packet: pkt, meta: outMeta });
    },
    error: (err) => {
      encoderError = err;
    },
  });

  encoder.configure(encoderConfig);

  const decoder = new VideoDecoder({
    output: (frame) => {
      const fTsSec = frame.timestamp / 1_000_000;
      if (fTsSec < keepStart - 0.0005 || fTsSec >= keepEnd - 0.0005) {
        frame.close();
        return;
      }
      const rawOutUs = Math.round((outOffset + (fTsSec - intervalStart)) * 1_000_000);
      const outUs = Math.max(rawOutUs, lastRebasedUs + 1, entryFloorUs);
      lastRebasedUs = outUs;

      const rebuilt = new VideoFrame(frame, {
        timestamp: outUs,
        duration: frame.duration ?? defaultFrameDurUs,
      });
      frame.close();

      try {
        encoder.encode(rebuilt, { keyFrame: framesSentToEncoder === 0 });
        framesSentToEncoder++;
      } finally {
        rebuilt.close();
      }
    },
    error: (err) => {
      decoderError = err;
    },
  });

  decoder.configure(decoderConfig);

  const flushPacketItem = async (item: { packet: EncodedPacket; meta?: EncodedVideoChunkMetadata }) => {
    await videoPacketSource.add(item.packet, item.meta);
    emissionState.reencodedFrames++;
    if (item.packet.type === 'key') {
      emissionState.lastKeyMaxPts = Math.max(emissionState.lastKeyMaxPts, emissionState.maxPtsSeen);
    }
    emissionState.maxPtsSeen = Math.max(emissionState.maxPtsSeen, item.packet.timestamp);
  };

  let encodedCount = 0;
  try {
    let cur: EncodedPacket | null = startPacket;
    while (cur) {
      if (signal.aborted) throw new DOMException('Export canceled', 'AbortError');
      if (decoderError) throw decoderError;
      if (encoderError) throw encoderError;

      // Stop decoding well past keepEnd once any trailing B-frames could no longer precede keepEnd
      if (cur.timestamp > keepEnd + 0.5 && cur.type === 'key') {
        break;
      }

      decoder.decode(cur.toEncodedVideoChunk());

      while (decoder.decodeQueueSize > 12 || encoder.encodeQueueSize > 12) {
        await new Promise((r) => setTimeout(r, 4));
        if (signal.aborted) throw new DOMException('Export canceled', 'AbortError');
      }

      // Periodically flush queued output packets to Mediabunny to keep memory flat
      while (pendingOut.length > 0) {
        await flushPacketItem(pendingOut.shift()!);
        encodedCount++;
      }

      cur = await sink.getNextPacket(cur);
    }

    await decoder.flush();
    if (decoderError) throw decoderError;

    await encoder.flush();
    if (encoderError) throw encoderError;

    for (const item of pendingOut) {
      await flushPacketItem(item);
      encodedCount++;
    }
    emissionState.lastKeyMaxPts = Math.max(emissionState.lastKeyMaxPts, emissionState.maxPtsSeen);
  } finally {
    if (decoder.state !== 'closed') decoder.close();
    if (encoder.state !== 'closed') encoder.close();
  }

  return encodedCount;
}

async function runExportPipeline(req: Extract<ExportWorkerRequest, { type: 'RUN_EXPORT' }>): Promise<ExportResult> {
  const startedAt = performance.now();
  activeAbortController?.abort();
  const controller = new AbortController();
  activeAbortController = controller;
  const signal = controller.signal;

  const postProgress = (progress: ExportProgress) => {
    self.postMessage({
      type: 'EXPORT_PROGRESS',
      requestId: req.requestId,
      progress,
    } satisfies ExportWorkerResponse);
  };

  const inputs: Input[] = [];
  let output: Output | null = null;

  try {
    postProgress({
      phase: 'preflight',
      progress: 0.02,
      detail: 'Checking audio & video encoder readiness…',
      copiedFrames: 0,
      reencodedFrames: 0,
    });

    const usedWasmAac = await ensureAacEncoderReady();
    const validJobs = req.jobs.filter((j) => j.intervals.length > 0);
    if (validJobs.length === 0) {
      throw new Error('No kept segments to export.');
    }

    let totalKeptDuration = 0;
    for (const job of validJobs) {
      for (const iv of job.intervals) {
        totalKeptDuration += Math.max(0, iv.end - iv.start);
      }
    }
    if (totalKeptDuration <= 0.01) {
      throw new Error('Kept timeline duration is empty.');
    }

    const refInfo = validJobs[0].streamInfo;
    const fps = refInfo.fps > 0 ? refInfo.fps : 30;
    const preferSource = req.mode === 'smart_cut';
    const encoderProbe = await probeBestVideoEncoderConfig(refInfo, preferSource, req.qualityPreset);
    if (!encoderProbe.supported || !encoderProbe.config) {
      throw new Error(encoderProbe.error ?? 'WebCodecs VideoEncoder is not available in this browser.');
    }

    // Open all input files lazily
    const trackMap = new Map<
      string,
      { videoTrack: InputVideoTrack; audioTrack: InputAudioTrack | null }
    >();
    for (const job of validJobs) {
      const input = new Input({
        formats: ALL_FORMATS,
        source: new BlobSource(job.file),
      });
      inputs.push(input);
      const videoTrack = await input.getPrimaryVideoTrack();
      if (!videoTrack) {
        throw new Error(`No video track found in "${job.filename}".`);
      }
      const audioTracks = await input.getAudioTracks();
      const audioTrack = audioTracks[job.selectedAudioTrackIndex] ?? audioTracks[0] ?? null;
      trackMap.set(job.takeId, { videoTrack, audioTrack });
    }

    const useSmartCut = req.mode === 'smart_cut';
    const vCodec = (useSmartCut ? (refInfo.videoCodec as 'avc' | 'hevc' | 'vp8' | 'vp9' | 'av1') : 'avc');
    const useInBandParamSets = useSmartCut && (vCodec === 'avc' || vCodec === 'hevc');
    const outputCodecString = useInBandParamSets
      ? toInBandCodecString(encoderProbe.config.codec, vCodec)
      : encoderProbe.config.codec;
    const patchSpec: PatchSpec | null =
      useInBandParamSets && vCodec === 'hevc'
        ? { from: 'hvc1', to: 'hev1' }
        : useInBandParamSets && vCodec === 'avc'
          ? { from: 'avc1', to: 'avc3' }
          : null;

    // Prepare destination target (File Picker -> OPFS -> Memory Buffer)
    const capturedMoov: CapturedMoovBox = { data: null, position: 0 };
    let target: StreamTarget | BufferTarget;
    let destination: ExportResult['destination'] = 'memory_download';
    let opfsFilename: string | undefined;

    if (req.fileHandle) {
      const writable = await req.fileHandle.createWritable();
      const wrapped = createPatchingWritableStream(writable, capturedMoov, patchSpec);
      target = new StreamTarget(wrapped, { chunked: false });
      destination = 'file_picker';
    } else if (req.useOpfs && typeof navigator.storage?.getDirectory === 'function') {
      const root = await navigator.storage.getDirectory();
      const tmpName = `clickcut_tmp_${Date.now()}.mp4`;
      const handle = await root.getFileHandle(tmpName, { create: true });
      if (typeof handle.createWritable === 'function') {
        opfsFilename = tmpName;
        const writable = await handle.createWritable();
        const wrapped = createPatchingWritableStream(writable, capturedMoov, patchSpec);
        target = new StreamTarget(wrapped, { chunked: false });
        destination = 'opfs_download';
      } else {
        await root.removeEntry(tmpName).catch(() => {});
        target = new BufferTarget();
        destination = 'memory_download';
      }
    } else {
      target = new BufferTarget();
      destination = 'memory_download';
    }

    const estimatedVideoPackets = Math.ceil(totalKeptDuration * fps * 1.4) + 512;
    const estimatedAudioPackets = Math.ceil((totalKeptDuration * TARGET_AUDIO_SAMPLE_RATE) / 1024 * 1.4) + 512;

    output = new Output({
      format: new Mp4OutputFormat({
        fastStart: target instanceof BufferTarget ? 'in-memory' : 'reserve',
        onMoov: (data, position) => {
          capturedMoov.data = data.slice();
          capturedMoov.position = position;
        },
      }),
      target,
    });

    const audioSampleSource = new AudioSampleSource({
      codec: 'aac',
      quality: new Quality({ bitrate: 160_000 }),
      fullCodecString: 'mp4a.40.2',
    });

    const emissionState: EncodedEmissionState = {
      videoMetaSent: false,
      lastKeyMaxPts: -1,
      maxPtsSeen: -1,
      copiedFrames: 0,
      reencodedFrames: 0,
    };

    let videoFraction = 0;
    let audioFraction = 0;
    let currentDetail = 'Streaming video & 48 kHz AAC audio…';

    const reportExportProgress = (phase: ExportProgress['phase'], detail?: string) => {
      if (detail) currentDetail = detail;
      const progress = Math.min(0.95, 0.05 + videoFraction * 0.68 + audioFraction * 0.22);
      postProgress({
        phase,
        progress,
        detail: currentDetail,
        copiedFrames: emissionState.copiedFrames,
        reencodedFrames: emissionState.reencodedFrames,
      });
    };

    const audioItems: StitchAudioJobItem[] = [];
    for (const job of validJobs) {
      const tracks = trackMap.get(job.takeId)!;
      for (const iv of job.intervals) {
        audioItems.push({ interval: iv, audioTrack: tracks.audioTrack });
      }
    }

    const runAudioTrack = async () => {
      try {
        await stitchAudioIntervalsToSource(
          audioItems,
          audioSampleSource,
          TARGET_AUDIO_SAMPLE_RATE,
          2,
          signal,
          (frac) => {
            audioFraction = frac;
            reportExportProgress('audio');
          },
        );
      } finally {
        audioSampleSource.close();
      }
    };

    const runWithAbortOnError = async (task: () => Promise<void>) => {
      try {
        await task();
      } catch (err) {
        controller.abort();
        throw err;
      }
    };

    if (useSmartCut) {
      const { EncodedVideoPacketSource } = await import('mediabunny');
      const videoPacketSource = new EncodedVideoPacketSource(vCodec);
      output.addVideoTrack(videoPacketSource, {
        frameRate: fps,
        rotation: (refInfo.rotation as 0 | 90 | 180 | 270) ?? 0,
        maximumPacketCount: estimatedVideoPackets,
      });
      output.addAudioTrack(audioSampleSource, {
        maximumPacketCount: estimatedAudioPackets,
      });

      await output.start();

      const runVideoTrack = async () => {
        try {
          let outOffset = 0;
          let processedDur = 0;

          for (const job of validJobs) {
            const tracks = trackMap.get(job.takeId)!;
            const vDecoderConfig = await tracks.videoTrack.getDecoderConfig();
            if (!vDecoderConfig) {
              throw new Error(`Missing decoder configuration for "${job.filename}".`);
            }
            const sourceDesc = vDecoderConfig.description ? toUint8(vDecoderConfig.description) : null;
            const sink = new EncodedPacketSink(tracks.videoTrack);

            for (const iv of job.intervals) {
              if (signal.aborted) throw new DOMException('Export canceled', 'AbortError');
              const ivDur = Math.max(0, iv.end - iv.start);
              const kPrev =
                (await sink.getKeyPacket(iv.start, { verifyKeyPackets: true })) ??
                (await sink.getFirstKeyPacket({ verifyKeyPackets: true }));

              const plan = await planIntervalGops(sink, kPrev, iv.start, iv.end);

              if (!plan.copyStartKey || !kPrev) {
                // Interval lies within a single GOP or lacks keyframe split: re-encode [iv.start, iv.end)
                if (kPrev) {
                  await reencodeVideoRange({
                    videoTrack: tracks.videoTrack,
                    sink,
                    decodeStartPacket: kPrev,
                    keepStart: iv.start,
                    keepEnd: iv.end,
                    outOffset,
                    intervalStart: iv.start,
                    fps,
                    codec: vCodec,
                    outputCodecString,
                    useInBandParamSets,
                    decoderConfig: vDecoderConfig,
                    encoderConfig: encoderProbe.config!,
                    videoPacketSource,
                    emissionState,
                    signal,
                  });
                }
              } else {
                // 1. Leading boundary GOP [iv.start, copyStartKey.timestamp)
                if (plan.copyStartKey.timestamp > iv.start + 0.002) {
                  await reencodeVideoRange({
                    videoTrack: tracks.videoTrack,
                    sink,
                    decodeStartPacket: kPrev,
                    keepStart: iv.start,
                    keepEnd: plan.copyStartKey.timestamp,
                    outOffset,
                    intervalStart: iv.start,
                    fps,
                    codec: vCodec,
                    outputCodecString,
                    useInBandParamSets,
                    decoderConfig: vDecoderConfig,
                    encoderConfig: encoderProbe.config!,
                    videoPacketSource,
                    emissionState,
                    signal,
                  });
                }

                // 2. Interior stream copy [copyStartKey, copyEndKey) — resolve metadataOnly packets first
                const fullCopyStartKey = plan.copyStartKey.isMetadataOnly
                  ? ((await sink.getKeyPacket(plan.copyStartKey.timestamp, { verifyKeyPackets: true })) ??
                    (await sink.getPacket(plan.copyStartKey.timestamp)))
                  : plan.copyStartKey;
                if (!fullCopyStartKey || fullCopyStartKey.isMetadataOnly) {
                  throw new Error(`Failed to load interior keyframe packet at ${plan.copyStartKey.timestamp.toFixed(3)}s.`);
                }

                const fullCopyEndKey = plan.copyEndKey
                  ? plan.copyEndKey.isMetadataOnly
                    ? ((await sink.getKeyPacket(plan.copyEndKey.timestamp, { verifyKeyPackets: true })) ??
                      (await sink.getPacket(plan.copyEndKey.timestamp)))
                    : plan.copyEndKey
                  : undefined;

                const minInteriorStart = emissionState.maxPtsSeen >= 0 ? emissionState.maxPtsSeen + 0.0005 : 0;
                const rawFirstPts = outOffset + (fullCopyStartKey.timestamp - iv.start);
                const ptsNudge = Math.max(0, minInteriorStart - rawFirstPts);

                for await (const pkt of sink.packets(fullCopyStartKey, fullCopyEndKey ?? undefined)) {
                  if (signal.aborted) throw new DOMException('Export canceled', 'AbortError');
                  const rebasedTs = Math.max(0, outOffset + (pkt.timestamp - iv.start) + ptsNudge);
                  let pktData = pkt.data;
                  if (
                    useInBandParamSets &&
                    pkt.type === 'key' &&
                    (vCodec === 'avc' || vCodec === 'hevc') &&
                    sourceDesc
                  ) {
                    pktData = injectInBandParameterSets(pktData, vCodec, sourceDesc);
                  }
                  const cloned = pkt.clone({
                    data: pktData,
                    timestamp: rebasedTs,
                  });
                  let firstMeta: EncodedVideoChunkMetadata | undefined;
                  if (!emissionState.videoMetaSent) {
                    firstMeta = {
                      decoderConfig: {
                        ...vDecoderConfig,
                        codec: outputCodecString,
                        ...(refInfo.colorSpace ? { colorSpace: refInfo.colorSpace } : {}),
                      },
                    };
                    emissionState.videoMetaSent = true;
                  }
                  await videoPacketSource.add(cloned, firstMeta);
                  emissionState.copiedFrames++;
                  if (pkt.type === 'key') {
                    emissionState.lastKeyMaxPts = Math.max(
                      emissionState.lastKeyMaxPts,
                      emissionState.maxPtsSeen,
                    );
                  }
                  emissionState.maxPtsSeen = Math.max(emissionState.maxPtsSeen, rebasedTs);
                }
                emissionState.lastKeyMaxPts = Math.max(
                  emissionState.lastKeyMaxPts,
                  emissionState.maxPtsSeen,
                );

                // 3. Trailing partial GOP [copyEndKey.timestamp, iv.end)
                if (plan.copyEndKey && plan.copyEndKey.timestamp < iv.end - 0.002) {
                  await reencodeVideoRange({
                    videoTrack: tracks.videoTrack,
                    sink,
                    decodeStartPacket: fullCopyEndKey ?? plan.copyEndKey,
                    keepStart: plan.copyEndKey.timestamp,
                    keepEnd: iv.end,
                    outOffset,
                    intervalStart: iv.start,
                    fps,
                    codec: vCodec,
                    outputCodecString,
                    useInBandParamSets,
                    decoderConfig: vDecoderConfig,
                    encoderConfig: encoderProbe.config!,
                    videoPacketSource,
                    emissionState,
                    signal,
                  });
                }
              }

              outOffset += ivDur;
              processedDur += ivDur;
              videoFraction = Math.min(1, processedDur / totalKeptDuration);
              reportExportProgress(
                'video',
                `Smart Cut video: ${job.filename} (${emissionState.copiedFrames} copied, ${emissionState.reencodedFrames} re-encoded)`,
              );
            }
          }
        } finally {
          videoPacketSource.close();
        }
      };

      await Promise.all([
        runWithAbortOnError(runVideoTrack),
        runWithAbortOnError(runAudioTrack),
      ]);
    } else {
      // Mode B: Compatibility Mode (Full WebCodecs Hardware/Software Re-encode)
      const videoSampleSource = new VideoSampleSource({
        codec: 'avc',
        quality: new Quality({
          bitrate:
            encoderProbe.config.bitrate ??
            estimateTargetBitrate(refInfo.width, refInfo.height, fps, req.qualityPreset),
        }),
        fullCodecString: encoderProbe.config.codec,
        keyFrameInterval: 2,
        latencyMode: 'quality',
        sizeChangeBehavior: 'contain',
        hardwareAcceleration: encoderProbe.usedSoftwareFallback ? 'prefer-software' : 'no-preference',
      });

      output.addVideoTrack(videoSampleSource, {
        frameRate: fps,
        rotation: (refInfo.rotation as 0 | 90 | 180 | 270) ?? 0,
        maximumPacketCount: estimatedVideoPackets,
      });
      output.addAudioTrack(audioSampleSource, {
        maximumPacketCount: estimatedAudioPackets,
      });

      await output.start();

      const runVideoTrack = async () => {
        try {
          let outOffset = 0;
          let processedDur = 0;
          let lastSampleTs = -1;

          for (const job of validJobs) {
            const tracks = trackMap.get(job.takeId)!;
            const sink = new VideoSampleSink(tracks.videoTrack);

            for (const iv of job.intervals) {
              if (signal.aborted) throw new DOMException('Export canceled', 'AbortError');
              const ivDur = Math.max(0, iv.end - iv.start);
              let isIntervalStart = true;

              const iter = sink.samples(iv.start, iv.end + 0.05);
              try {
                for await (const sample of iter) {
                  try {
                    if (signal.aborted) throw new DOMException('Export canceled', 'AbortError');
                    if (sample.timestamp < iv.start - 0.0005) continue;
                    if (sample.timestamp >= iv.end - 0.0005) break;

                    let ts = Math.max(0, outOffset + (sample.timestamp - iv.start));
                    if (ts <= lastSampleTs) {
                      ts = lastSampleTs + 0.0001;
                    }
                    lastSampleTs = ts;
                    sample.setTimestamp(ts);
                    await videoSampleSource.add(sample, isIntervalStart ? { keyFrame: true } : undefined);
                    isIntervalStart = false;
                    emissionState.reencodedFrames++;
                  } finally {
                    sample.close();
                  }
                }
              } finally {
                await iter.return?.(undefined);
              }

              outOffset += ivDur;
              processedDur += ivDur;
              videoFraction = Math.min(1, processedDur / totalKeptDuration);
              reportExportProgress('video', `Re-encoding Compatibility MP4: ${job.filename}`);
            }
          }
        } finally {
          videoSampleSource.close();
        }
      };

      await Promise.all([
        runWithAbortOnError(runVideoTrack),
        runWithAbortOnError(runAudioTrack),
      ]);
    }

    postProgress({
      phase: 'finalizing',
      progress: 0.96,
      detail: 'Finalizing MP4 Fast Start moov header…',
      copiedFrames: emissionState.copiedFrames,
      reencodedFrames: emissionState.reencodedFrames,
    });

    await output.finalize();

    let outputBytes = 0;
    let blob: Blob | undefined;

    if (target instanceof BufferTarget && target.buffer) {
      if (patchSpec) {
        patchVideoSampleEntryFourCC(new Uint8Array(target.buffer), patchSpec.from, patchSpec.to);
      }
      outputBytes = target.buffer.byteLength;
      blob = new Blob([target.buffer], { type: 'video/mp4' });
    } else if (destination === 'opfs_download' && opfsFilename) {
      const root = await navigator.storage.getDirectory();
      const handle = await root.getFileHandle(opfsFilename);
      const f = await handle.getFile();
      outputBytes = f.size;
    } else if (req.fileHandle) {
      const f = await req.fileHandle.getFile();
      outputBytes = f.size;
    }

    const totalFrames = emissionState.copiedFrames + emissionState.reencodedFrames;
    const copyRatio = totalFrames > 0 ? emissionState.copiedFrames / totalFrames : 0;

    return {
      mode: req.mode,
      copiedFrames: emissionState.copiedFrames,
      reencodedFrames: emissionState.reencodedFrames,
      copyRatio,
      outputBytes,
      elapsedMs: Math.round(performance.now() - startedAt),
      usedAvc3: useInBandParamSets && vCodec === 'avc',
      usedHev1: useInBandParamSets && vCodec === 'hevc',
      usedWasmAac,
      durationSec: totalKeptDuration,
      destination,
      blob,
      opfsFilename,
    };
  } catch (err) {
    if (output && output.state !== 'finalized' && output.state !== 'canceled') {
      try {
        await output.cancel();
      } catch {
        // ignore cancel error
      }
    }
    throw err;
  } finally {
    if (activeAbortController === controller) {
      activeAbortController = null;
    }
    for (const input of inputs) {
      input.dispose();
    }
  }
}

self.addEventListener('message', (event: MessageEvent<ExportWorkerRequest>) => {
  const msg = event.data;
  if (msg.type === 'CANCEL_EXPORT') {
    activeAbortController?.abort();
    return;
  }
  if (msg.type === 'PREFLIGHT') {
    void handlePreflight(msg)
      .then((result) => {
        self.postMessage({
          type: 'PREFLIGHT_RESULT',
          requestId: msg.requestId,
          result,
        } satisfies ExportWorkerResponse);
      })
      .catch((err) => {
        self.postMessage({
          type: 'EXPORT_ERROR',
          requestId: msg.requestId,
          error: err instanceof Error ? err.message : String(err),
        } satisfies ExportWorkerResponse);
      });
    return;
  }
  if (msg.type === 'RUN_EXPORT') {
    void runExportPipeline(msg)
      .then((result) => {
        self.postMessage({
          type: 'EXPORT_COMPLETE',
          requestId: msg.requestId,
          result,
        } satisfies ExportWorkerResponse);
      })
      .catch((err) => {
        const aborted = err instanceof DOMException && err.name === 'AbortError';
        self.postMessage({
          type: 'EXPORT_ERROR',
          requestId: msg.requestId,
          error: aborted ? 'Export canceled by user.' : err instanceof Error ? err.message : String(err),
          aborted,
        } satisfies ExportWorkerResponse);
      });
  }
});
