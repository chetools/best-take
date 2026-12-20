import { ALL_FORMATS, AudioSampleSink, BlobSource, Input } from 'mediabunny';
import {
  downmixInterleavedToMono,
  StreamingWaveformExtractor,
} from '../dsp/waveformPeaks';
import { bytesToHex } from '../media/nalUtils';
import { AudioTrackInfo, StreamInfo } from '../types/project';

export type ScannerRequest =
  | {
      type: 'SCAN_TAKE';
      requestId: string;
      takeId: string;
      file: File;
      audioTrackIndex: number;
    }
  | {
      type: 'CANCEL_TAKE';
      takeId: string;
    };

export type ScannerResponse =
  | {
      type: 'SCAN_PROGRESS';
      requestId: string;
      takeId: string;
      progress: number;
    }
  | {
      type: 'SCAN_COMPLETE';
      requestId: string;
      takeId: string;
      duration: number;
      streamInfo: StreamInfo;
      waveformPeaks: Float32Array;
    }
  | {
      type: 'SCAN_ERROR';
      requestId: string;
      takeId: string;
      error: string;
    };

const activeControllers = new Map<string, AbortController>();

function toUint8Array(desc: AllowSharedBufferSource | undefined): Uint8Array {
  if (!desc) return new Uint8Array(0);
  if (desc instanceof Uint8Array) return desc;
  if (ArrayBuffer.isView(desc)) {
    return new Uint8Array(desc.buffer, desc.byteOffset, desc.byteLength);
  }
  return new Uint8Array(desc);
}

async function handleScanTake(req: Extract<ScannerRequest, { type: 'SCAN_TAKE' }>) {
  activeControllers.get(req.takeId)?.abort();
  const controller = new AbortController();
  activeControllers.set(req.takeId, controller);

  const input = new Input({
    formats: ALL_FORMATS,
    source: new BlobSource(req.file),
  });

  try {
    const canRead = await input.canRead();
    if (!canRead) {
      throw new Error(`Unsupported or unreadable media container for "${req.file.name}".`);
    }

    const duration = await input.computeDuration();
    const videoTrack = await input.getPrimaryVideoTrack();
    const audioTracks = await input.getAudioTracks();

    let videoCodec = '';
    let videoCodecString = '';
    let width = 0;
    let height = 0;
    let fps = 30;
    let rotation = 0;
    let colorSpace: VideoColorSpaceInit | undefined;
    let descriptionHex = '';

    if (videoTrack) {
      videoCodec = (await videoTrack.getCodec()) ?? '';
      videoCodecString = (await videoTrack.getCodecParameterString()) ?? '';
      width = await videoTrack.getCodedWidth();
      height = await videoTrack.getCodedHeight();
      rotation = await videoTrack.getRotation();
      colorSpace = await videoTrack.getColorSpace();
      const fr = await videoTrack.computeFrameRateMetrics({ targetPacketCount: 120 });
      fps = fr.bestGuessFrameRate > 0 ? fr.bestGuessFrameRate : 30;
      const vConfig = await videoTrack.getDecoderConfig();
      if (vConfig?.description) {
        descriptionHex = bytesToHex(toUint8Array(vConfig.description));
      }
    }

    const audioTrackInfos: AudioTrackInfo[] = [];
    for (let i = 0; i < audioTracks.length; i++) {
      const tr = audioTracks[i];
      audioTrackInfos.push({
        trackIndex: i,
        id: tr.id,
        codec: (await tr.getCodec()) ?? 'unknown',
        sampleRate: await tr.getSampleRate(),
        channels: await tr.getNumberOfChannels(),
        language: await tr.getLanguageCode(),
        name: await tr.getName(),
      });
    }

    const selectedAudio =
      audioTracks[req.audioTrackIndex] ?? audioTracks[0] ?? null;

    const streamInfo: StreamInfo = {
      videoCodec,
      videoCodecString,
      width,
      height,
      fps,
      colorSpace,
      rotation,
      descriptionHex,
      audioCodec: selectedAudio ? ((await selectedAudio.getCodec()) ?? '') : '',
      sampleRate: selectedAudio ? await selectedAudio.getSampleRate() : 48000,
      channels: selectedAudio ? await selectedAudio.getNumberOfChannels() : 2,
      audioTracks: audioTrackInfos,
    };

    const targetSampleRate = streamInfo.sampleRate || 48000;
    const extractor = new StreamingWaveformExtractor(targetSampleRate);

    if (selectedAudio && (await selectedAudio.canDecode())) {
      const sink = new AudioSampleSink(selectedAudio);
      const iterator = sink.samples();
      let reusableInterleaved = new Float32Array(0);
      let reusableMono = new Float32Array(0);
      let lastProgressEmit = 0;

      try {
        for await (const sample of iterator) {
          try {
            if (controller.signal.aborted) {
              return;
            }
            const channels = sample.numberOfChannels;
            const frames = sample.numberOfFrames;
            if (frames > 0) {
              const neededFloats = frames * channels;
              if (reusableInterleaved.length < neededFloats) {
                reusableInterleaved = new Float32Array(neededFloats);
              }
              if (reusableMono.length < frames) {
                reusableMono = new Float32Array(frames);
              }
              const view = reusableInterleaved.subarray(0, neededFloats);
              sample.copyTo(view, {
                planeIndex: 0,
                format: 'f32',
              });
              const mono = downmixInterleavedToMono(view, channels, reusableMono);
              extractor.pushMonoSamples(mono);
            }

            const now = performance.now();
            if (now - lastProgressEmit >= 120 && duration > 0) {
              lastProgressEmit = now;
              const progress = Math.min(0.99, Math.max(0, sample.timestamp / duration));
              self.postMessage({
                type: 'SCAN_PROGRESS',
                requestId: req.requestId,
                takeId: req.takeId,
                progress,
              } satisfies ScannerResponse);
            }
          } finally {
            sample.close();
          }
        }
      } finally {
        await iterator.return?.(undefined);
      }
    }

    if (controller.signal.aborted) return;

    const { waveformPeaks } = extractor.finalize();
    const response: ScannerResponse = {
      type: 'SCAN_COMPLETE',
      requestId: req.requestId,
      takeId: req.takeId,
      duration,
      streamInfo,
      waveformPeaks,
    };

    self.postMessage(response, {
      transfer: [waveformPeaks.buffer],
    });
  } catch (err) {
    if (controller.signal.aborted) return;
    self.postMessage({
      type: 'SCAN_ERROR',
      requestId: req.requestId,
      takeId: req.takeId,
      error: err instanceof Error ? err.message : String(err),
    } satisfies ScannerResponse);
  } finally {
    if (activeControllers.get(req.takeId) === controller) {
      activeControllers.delete(req.takeId);
    }
    input.dispose();
  }
}

self.addEventListener('message', (event: MessageEvent<ScannerRequest>) => {
  const msg = event.data;
  if (msg.type === 'CANCEL_TAKE') {
    activeControllers.get(msg.takeId)?.abort();
    activeControllers.delete(msg.takeId);
    return;
  }
  if (msg.type === 'SCAN_TAKE') {
    void handleScanTake(msg);
  }
});
