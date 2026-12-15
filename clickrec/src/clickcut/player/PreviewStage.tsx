import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Film,
  Pause,
  Play,
  SkipBack,
  SkipForward,
  Volume2,
  VolumeX,
} from 'lucide-react';
import {
  computeKeptIntervals,
  formatTimecode,
  MasterTimeline,
  takeTimeToMasterTime,
} from '../core/timeline';
import { ProjectSettings, Take } from '../types/project';
import { WebCodecsPreviewBackend } from './WebCodecsPreviewBackend';

export type PreviewScope = 'sequence' | 'take';

export interface PreviewStageHandle {
  togglePlay: () => void;
  pause: () => void;
  playWithRate: (rate: number) => void;
  seekTakeTime: (timeSec: number) => void;
  stepFrame: (deltaFrames: number) => void;
}

interface PreviewStageProps {
  takes: Take[];
  activeTake: Take | null;
  trimApplied: boolean;
  settings: ProjectSettings;
  masterTimeline: MasterTimeline;
  currentTime: number;
  onTimeUpdate: (timeSec: number) => void;
  onSelectTake: (takeId: string) => void;
}

export const PreviewStage = forwardRef<PreviewStageHandle, PreviewStageProps>(
  function PreviewStage(
    {
      takes,
      activeTake,
      trimApplied,
      settings,
      masterTimeline,
      currentTime,
      onTimeUpdate,
      onSelectTake,
    },
    ref,
  ) {
    const videoRef = useRef<HTMLVideoElement | null>(null);
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const backendRef = useRef<WebCodecsPreviewBackend | null>(null);
    const objectUrlRef = useRef<string | null>(null);
    const pendingAutoPlayRef = useRef(false);
    const pendingSeekRef = useRef<number | null>(null);
    const mkvRejectedNativeRef = useRef(false);

    const [isPlaying, setIsPlaying] = useState(false);
    const [playbackRate, setPlaybackRate] = useState(1);
    const [muted, setMuted] = useState(false);
    const [volume, setVolume] = useState(0.9);
    const [scope, setScope] = useState<PreviewScope>('sequence');
    const [usingWebCodecsFallback, setUsingWebCodecsFallback] = useState(false);
    const [playbackError, setPlaybackError] = useState<string | null>(null);

    const keptIntervals = useMemo(() => {
      if (!activeTake) return [];
      return computeKeptIntervals(activeTake, settings);
    }, [activeTake, settings]);

    const masterTime = useMemo(() => {
      if (!activeTake) return 0;
      return takeTimeToMasterTime(masterTimeline, activeTake.id, currentTime) ?? 0;
    }, [activeTake, currentTime, masterTimeline]);

    const currentSlice = useMemo(() => {
      if (!activeTake) return null;
      return activeTake.segments.find(
        (s) => currentTime >= s.start - 0.005 && currentTime <= s.end + 0.005,
      );
    }, [activeTake, currentTime]);

    const getEngineTime = useCallback((): number => {
      if (usingWebCodecsFallback && backendRef.current) {
        return backendRef.current.time;
      }
      return videoRef.current?.currentTime ?? currentTime;
    }, [usingWebCodecsFallback, currentTime]);

    const seekEngine = useCallback(
      (targetSec: number) => {
        if (!activeTake) return;
        const clamped = Math.max(0, Math.min(activeTake.duration || 999999, targetSec));
        onTimeUpdate(clamped);
        if (usingWebCodecsFallback && backendRef.current) {
          void backendRef.current.seek(clamped);
        } else if (videoRef.current) {
          if (videoRef.current.readyState >= 1) {
            videoRef.current.currentTime = clamped;
          } else {
            pendingSeekRef.current = clamped;
          }
        }
      },
      [activeTake, onTimeUpdate, usingWebCodecsFallback],
    );

    const pauseEngine = useCallback(() => {
      pendingAutoPlayRef.current = false;
      setIsPlaying(false);
      if (usingWebCodecsFallback && backendRef.current) {
        backendRef.current.pause();
      } else if (videoRef.current && !videoRef.current.paused) {
        videoRef.current.pause();
      }
    }, [usingWebCodecsFallback]);

    const startEnginePlay = useCallback(
      async (rateOverride?: number) => {
        if (!activeTake) return;
        const effectiveRate = rateOverride ?? playbackRate;
        if (rateOverride !== undefined) setPlaybackRate(rateOverride);

        // If Trim is enabled and current playhead sits in an excluded region, snap forward
        let startAt = getEngineTime();
        if (trimApplied && keptIntervals.length > 0) {
          const inside = keptIntervals.find(
            (iv) => startAt >= iv.start - 0.01 && startAt < iv.end - 0.01,
          );
          if (!inside) {
            const nextIv = keptIntervals.find((iv) => iv.start >= startAt - 0.01) ?? keptIntervals[0];
            startAt = nextIv.start;
            seekEngine(startAt);
          }
        }

        if (usingWebCodecsFallback && backendRef.current) {
          backendRef.current.setPlaybackRate(effectiveRate);
          backendRef.current.setVolume(volume, muted);
          backendRef.current.play();
          setIsPlaying(true);
        } else if (videoRef.current) {
          videoRef.current.playbackRate = effectiveRate;
          videoRef.current.muted = muted;
          videoRef.current.volume = volume;
          try {
            await videoRef.current.play();
            setIsPlaying(true);
          } catch {
            setIsPlaying(false);
          }
        }
      },
      [
        activeTake,
        playbackRate,
        getEngineTime,
        trimApplied,
        keptIntervals,
        seekEngine,
        usingWebCodecsFallback,
        volume,
        muted,
      ],
    );

    const advanceToNextTake = useCallback(
      (autoPlay: boolean) => {
        if (!activeTake) return false;
        const idx = takes.findIndex((t) => t.id === activeTake.id);
        for (let i = idx + 1; i < takes.length; i++) {
          const candidate = takes[i];
          const candIntervals = trimApplied
            ? computeKeptIntervals(candidate, settings)
            : [{ takeId: candidate.id, segmentId: 'full', start: 0, end: candidate.duration }];
          if (candIntervals.length > 0) {
            pendingAutoPlayRef.current = autoPlay;
            pendingSeekRef.current = candIntervals[0].start;
            onSelectTake(candidate.id);
            return true;
          }
        }
        return false;
      },
      [activeTake, takes, trimApplied, settings, onSelectTake],
    );

    // Load active take file into native <video> or WebCodecs fallback
    useEffect(() => {
      setPlaybackError(null);
      if (objectUrlRef.current) {
        URL.revokeObjectURL(objectUrlRef.current);
        objectUrlRef.current = null;
      }

      if (!activeTake) {
        setIsPlaying(false);
        setUsingWebCodecsFallback(false);
        return;
      }

      const preferFallback = activeTake.container === 'mkv' && mkvRejectedNativeRef.current;
      setUsingWebCodecsFallback(preferFallback);

      if (preferFallback) {
        if (!backendRef.current) {
          backendRef.current = new WebCodecsPreviewBackend({
            onTimeUpdate: (t) => onTimeUpdate(t),
            onEnded: () => {
              if (scope === 'sequence' && advanceToNextTake(true)) return;
              setIsPlaying(false);
            },
            onError: (msg) => setPlaybackError(msg),
          });
        }
        backendRef.current.attachCanvas(canvasRef.current);
        void backendRef.current
          .load(activeTake.file, activeTake.selectedAudioTrackIndex)
          .then(async () => {
            const targetStart = pendingSeekRef.current ?? (trimApplied && keptIntervals[0] ? keptIntervals[0].start : 0);
            pendingSeekRef.current = null;
            await backendRef.current?.seek(targetStart);
            if (pendingAutoPlayRef.current) {
              pendingAutoPlayRef.current = false;
              backendRef.current?.setPlaybackRate(playbackRate);
              backendRef.current?.setVolume(volume, muted);
              backendRef.current?.play();
              setIsPlaying(true);
            } else {
              setIsPlaying(false);
            }
          });
        return;
      }

      const url = URL.createObjectURL(activeTake.file);
      objectUrlRef.current = url;
      if (videoRef.current) {
        videoRef.current.src = url;
        videoRef.current.load();
      }
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [activeTake?.id, activeTake?.file]);

    // Switch audio track when WebCodecs fallback is active
    useEffect(() => {
      if (usingWebCodecsFallback && backendRef.current && activeTake) {
        void backendRef.current.setAudioTrackIndex(activeTake.selectedAudioTrackIndex);
      }
    }, [usingWebCodecsFallback, activeTake?.selectedAudioTrackIndex, activeTake]);

    // Cleanup on unmount
    useEffect(() => {
      return () => {
        if (objectUrlRef.current) {
          URL.revokeObjectURL(objectUrlRef.current);
          objectUrlRef.current = null;
        }
        backendRef.current?.dispose();
        backendRef.current = null;
      };
    }, []);

    // Sync volume / mute / speed
    useEffect(() => {
      if (usingWebCodecsFallback && backendRef.current) {
        backendRef.current.setVolume(volume, muted);
      } else if (videoRef.current) {
        videoRef.current.volume = volume;
        videoRef.current.muted = muted;
      }
    }, [volume, muted, usingWebCodecsFallback]);

    useEffect(() => {
      if (usingWebCodecsFallback && backendRef.current) {
        backendRef.current.setPlaybackRate(playbackRate);
      } else if (videoRef.current) {
        videoRef.current.playbackRate = playbackRate;
      }
    }, [playbackRate, usingWebCodecsFallback]);

    // rAF loop enforcing Trimmed Preview jump-cuts and live timecode updates
    useEffect(() => {
      if (!isPlaying || !activeTake) return;
      let rafId = 0;

      const tick = () => {
        const t = getEngineTime();
        onTimeUpdate(t);

        if (trimApplied) {
          if (keptIntervals.length === 0) {
            if (scope === 'sequence' && advanceToNextTake(true)) return;
            pauseEngine();
            return;
          }

          const currentIdx = keptIntervals.findIndex(
            (iv) => t >= iv.start - 0.025 && t < iv.end - 0.015,
          );
          if (currentIdx === -1) {
            const nextIv = keptIntervals.find((iv) => iv.start > t + 0.005);
            if (nextIv) {
              seekEngine(nextIv.start);
            } else if (scope === 'sequence' && advanceToNextTake(true)) {
              return;
            } else {
              pauseEngine();
              seekEngine(keptIntervals[0].start);
              return;
            }
          }
        }

        rafId = requestAnimationFrame(tick);
      };

      rafId = requestAnimationFrame(tick);
      return () => cancelAnimationFrame(rafId);
    }, [
      isPlaying,
      activeTake,
      trimApplied,
      keptIntervals,
      scope,
      getEngineTime,
      onTimeUpdate,
      seekEngine,
      pauseEngine,
      advanceToNextTake,
    ]);

    useImperativeHandle(
      ref,
      () => ({
        togglePlay: () => {
          if (isPlaying) pauseEngine();
          else void startEnginePlay();
        },
        pause: pauseEngine,
        playWithRate: (rate: number) => {
          void startEnginePlay(rate);
        },
        seekTakeTime: (timeSec: number) => {
          seekEngine(timeSec);
        },
        stepFrame: (deltaFrames: number) => {
          pauseEngine();
          const fps = activeTake?.streamInfo.fps && activeTake.streamInfo.fps > 0
            ? activeTake.streamInfo.fps
            : 30;
          seekEngine(getEngineTime() + deltaFrames / fps);
        },
      }),
      [isPlaying, pauseEngine, startEnginePlay, seekEngine, activeTake, getEngineTime],
    );

    const handleNativeLoadedMetadata = () => {
      const video = videoRef.current;
      if (!video || !activeTake) return;
      const target =
        pendingSeekRef.current ??
        (trimApplied && keptIntervals[0] ? keptIntervals[0].start : 0);
      pendingSeekRef.current = null;
      video.currentTime = target;
      onTimeUpdate(target);
      if (pendingAutoPlayRef.current) {
        pendingAutoPlayRef.current = false;
        void startEnginePlay();
      }
    };

    const handleNativeError = () => {
      if (!activeTake) return;
      // Seamless automatic fallback to WebCodecs+Canvas+WebAudio for MKV in Safari/Firefox
      if (activeTake.container === 'mkv' && !usingWebCodecsFallback) {
        mkvRejectedNativeRef.current = true;
        setUsingWebCodecsFallback(true);
        if (!backendRef.current) {
          backendRef.current = new WebCodecsPreviewBackend({
            onTimeUpdate: (t) => onTimeUpdate(t),
            onEnded: () => {
              if (scope === 'sequence' && advanceToNextTake(true)) return;
              setIsPlaying(false);
            },
            onError: (msg) => setPlaybackError(msg),
          });
        }
        backendRef.current.attachCanvas(canvasRef.current);
        void backendRef.current
          .load(activeTake.file, activeTake.selectedAudioTrackIndex)
          .then(async () => {
            const target = pendingSeekRef.current ?? 0;
            pendingSeekRef.current = null;
            await backendRef.current?.seek(target);
          });
        return;
      }
      setPlaybackError('Browser could not decode this video preview natively.');
    };

    const handleNativeEnded = () => {
      if (scope === 'sequence' && advanceToNextTake(true)) {
        return;
      }
      setIsPlaying(false);
    };

    const activeIdx = activeTake ? takes.findIndex((t) => t.id === activeTake.id) : -1;

    return (
      <section
        aria-label="Video preview monitor"
        className="flex min-h-0 flex-col overflow-hidden rounded-xl border border-[#262c36] bg-[#12151a]"
      >
        {/* Top Monitor Status Strip */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#262c36] bg-[#151920] px-3.5 py-2">
          <div className="flex min-w-0 items-center gap-2">
            <Film className="h-4 w-4 shrink-0 text-[#f59e0b]" aria-hidden="true" />
            <span className="truncate text-xs font-medium text-[#eef2f6]">
              {activeTake ? activeTake.filename : 'No take selected'}
            </span>
            {activeTake && (
              <span className="rounded bg-[#222732] px-1.5 py-0.5 text-[11px] font-medium uppercase tracking-wide text-[#9aa7b8]">
                {activeTake.container}
              </span>
            )}
            {usingWebCodecsFallback && (
              <span className="rounded border border-[#115e59] bg-[#0f2928] px-1.5 py-0.5 text-[11px] font-medium text-[#2dd4bf]">
                WebCodecs MKV
              </span>
            )}
          </div>

          <div className="flex items-center gap-2 text-xs">
            {currentSlice && (
              <span
                className={`rounded px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wide ${
                  currentSlice.excluded
                    ? 'bg-[#4c0519] text-[#fda4af]'
                    : 'bg-[#0f2928] text-[#5eead4]'
                }`}
              >
                {currentSlice.excluded ? 'Cut Region' : 'Kept'}
              </span>
            )}
            <div className="mono-num flex items-center gap-2 text-[#9aa7b8]">
              <span>
                Take{' '}
                <strong className="font-semibold text-[#eef2f6]">
                  {formatTimecode(currentTime)}
                </strong>
              </span>
              <span aria-hidden="true" className="text-[#414c5e]">
                /
              </span>
              <span>
                Master{' '}
                <strong className="font-semibold text-[#f59e0b]">
                  {formatTimecode(masterTime)}
                </strong>
              </span>
            </div>
          </div>
        </div>

        {/* Video Viewport */}
        <div className="relative flex min-h-[210px] flex-1 items-center justify-center bg-[#080a0d]">
          {!activeTake ? (
            <div className="px-6 py-10 text-center">
              <p className="text-sm font-medium text-[#9aa7b8]">
                Add Takes — select files, or drop files or a folder. (Or load the synthetic demo takes to begin.)
              </p>
            </div>
          ) : usingWebCodecsFallback ? (
            <canvas
              ref={canvasRef}
              onClick={() => (isPlaying ? pauseEngine() : void startEnginePlay())}
              className="max-h-full max-w-full cursor-pointer object-contain"
            />
          ) : (
            <video
              ref={videoRef}
              playsInline
              onClick={() => (isPlaying ? pauseEngine() : void startEnginePlay())}
              onLoadedMetadata={handleNativeLoadedMetadata}
              onTimeUpdate={() => {
                if (videoRef.current && !isPlaying) {
                  onTimeUpdate(videoRef.current.currentTime);
                }
              }}
              onEnded={handleNativeEnded}
              onError={handleNativeError}
              className="max-h-full max-w-full cursor-pointer object-contain"
            />
          )}

          {playbackError && (
            <div className="absolute inset-x-4 bottom-3 rounded-lg border border-[#881337] bg-[#4c0519]/90 px-3 py-2 text-xs text-[#fecdd3]">
              {playbackError}
            </div>
          )}
        </div>

        {/* Transport Bar */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#262c36] bg-[#151920] px-3 py-2">
          <div className="flex items-center gap-1">
            <button
              type="button"
              disabled={activeIdx <= 0}
              onClick={() => {
                if (activeIdx > 0) {
                  pauseEngine();
                  onSelectTake(takes[activeIdx - 1].id);
                }
              }}
              aria-label="Previous take"
              className="inline-flex min-h-8 min-w-8 items-center justify-center rounded-md border border-[#262c36] bg-[#181c23] px-2 text-[#cbd5e1] hover:border-[#3b4556] disabled:opacity-40"
            >
              <SkipBack className="h-3.5 w-3.5" aria-hidden="true" />
            </button>

            <button
              type="button"
              disabled={!activeTake}
              onClick={() => {
                pauseEngine();
                const fps = activeTake?.streamInfo.fps || 30;
                seekEngine(getEngineTime() - 1 / fps);
              }}
              aria-label="Step backward 1 frame"
              className="inline-flex min-h-8 min-w-8 items-center justify-center rounded-md border border-[#262c36] bg-[#181c23] px-2 text-[#cbd5e1] hover:border-[#3b4556] disabled:opacity-40"
            >
              <ChevronLeft className="h-4 w-4" aria-hidden="true" />
            </button>

            <button
              type="button"
              disabled={!activeTake}
              onClick={() => (isPlaying ? pauseEngine() : void startEnginePlay())}
              aria-label={isPlaying ? 'Pause playback' : 'Play preview'}
              className="inline-flex min-h-8 min-w-20 items-center justify-center gap-1.5 rounded-md bg-[#f59e0b] px-3 text-xs font-semibold text-[#0b0d10] hover:bg-[#fbbf24] disabled:opacity-40"
            >
              {isPlaying ? (
                <>
                  <Pause className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Pause</span>
                </>
              ) : (
                <>
                  <Play className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Play</span>
                </>
              )}
            </button>

            <button
              type="button"
              disabled={!activeTake}
              onClick={() => {
                pauseEngine();
                const fps = activeTake?.streamInfo.fps || 30;
                seekEngine(getEngineTime() + 1 / fps);
              }}
              aria-label="Step forward 1 frame"
              className="inline-flex min-h-8 min-w-8 items-center justify-center rounded-md border border-[#262c36] bg-[#181c23] px-2 text-[#cbd5e1] hover:border-[#3b4556] disabled:opacity-40"
            >
              <ChevronRight className="h-4 w-4" aria-hidden="true" />
            </button>

            <button
              type="button"
              disabled={activeIdx < 0 || activeIdx >= takes.length - 1}
              onClick={() => {
                if (activeIdx >= 0 && activeIdx < takes.length - 1) {
                  pauseEngine();
                  onSelectTake(takes[activeIdx + 1].id);
                }
              }}
              aria-label="Next take"
              className="inline-flex min-h-8 min-w-8 items-center justify-center rounded-md border border-[#262c36] bg-[#181c23] px-2 text-[#cbd5e1] hover:border-[#3b4556] disabled:opacity-40"
            >
              <SkipForward className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2.5 text-xs">
            <div className="inline-flex rounded-md border border-[#262c36] bg-[#101318] p-0.5">
              <button
                type="button"
                aria-pressed={scope === 'sequence'}
                onClick={() => setScope('sequence')}
                className={`rounded px-2 py-1 text-[11px] font-medium ${
                  scope === 'sequence'
                    ? 'bg-[#222732] text-[#eef2f6]'
                    : 'text-[#9aa7b8] hover:text-[#eef2f6]'
                }`}
              >
                All Takes
              </button>
              <button
                type="button"
                aria-pressed={scope === 'take'}
                onClick={() => setScope('take')}
                className={`rounded px-2 py-1 text-[11px] font-medium ${
                  scope === 'take'
                    ? 'bg-[#222732] text-[#eef2f6]'
                    : 'text-[#9aa7b8] hover:text-[#eef2f6]'
                }`}
              >
                Single Take
              </button>
            </div>

            <label className="flex items-center gap-1.5 text-[#9aa7b8]">
              <span className="visually-hidden">Playback speed</span>
              <select
                value={playbackRate}
                onChange={(e) => setPlaybackRate(Number(e.target.value))}
                aria-label="Playback speed"
                className="min-h-8 rounded-md border border-[#262c36] bg-[#181c23] px-2 text-xs text-[#eef2f6]"
              >
                <option value={0.5}>0.5×</option>
                <option value={1}>1.0×</option>
                <option value={1.5}>1.5×</option>
                <option value={2}>2.0×</option>
              </select>
            </label>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setMuted((m) => !m)}
                aria-label={muted ? 'Unmute audio' : 'Mute audio'}
                className="inline-flex min-h-8 min-w-8 items-center justify-center rounded-md border border-[#262c36] bg-[#181c23] text-[#cbd5e1] hover:border-[#3b4556]"
              >
                {muted ? (
                  <VolumeX className="h-3.5 w-3.5 text-[#fda4af]" aria-hidden="true" />
                ) : (
                  <Volume2 className="h-3.5 w-3.5" aria-hidden="true" />
                )}
              </button>
              <input
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={muted ? 0 : volume}
                aria-label="Preview volume"
                onChange={(e) => {
                  const v = Number(e.target.value);
                  setVolume(v);
                  if (v > 0 && muted) setMuted(false);
                }}
                style={{ '--control-value': muted ? 0 : volume, '--attr-min': 0, '--attr-max': 1 } as React.CSSProperties}
                className="studio-range !w-20"
              />
            </div>
          </div>
        </div>
      </section>
    );
  },
);
