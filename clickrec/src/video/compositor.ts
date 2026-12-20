import {
  computeLayoutDraws,
  computePrimaryOnlyDraw,
  DEFAULT_PIP_LAYOUT,
} from '../layout/pipLayout';
import {
  RESOLUTION_PRESETS,
  type LayoutDrawOp,
  type PipLayoutState,
  type ResolutionPreset,
  type VideoDimensions,
} from '../types/clickrec';
import type {
  TimerWorkerRequest,
  TimerWorkerResponse,
} from '../workers/compositorTimer.worker';

const BACKGROUND_COLOR = '#0b0f17';
const PIP_BORDER_COLOR = 'rgba(255, 255, 255, 0.85)';
const PIP_OUTER_RING_COLOR = 'rgba(0, 0, 0, 0.42)';

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function traceRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number,
): void {
  const r = Math.max(0, Math.min(radius, w / 2, h / 2));
  ctx.beginPath();
  if (typeof ctx.roundRect === 'function') {
    ctx.roundRect(x, y, w, h, r);
  } else {
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }
}

function createRoundedRectPath(
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number,
): Path2D | null {
  if (typeof Path2D === 'undefined') {
    return null;
  }
  const r = Math.max(0, Math.min(radius, w / 2, h / 2));
  const path = new Path2D();
  if (typeof path.roundRect === 'function') {
    path.roundRect(x, y, w, h, r);
  } else {
    path.moveTo(x + r, y);
    path.arcTo(x + w, y, x + w, y + h, r);
    path.arcTo(x + w, y + h, x, y + h, r);
    path.arcTo(x, y + h, x, y, r);
    path.arcTo(x, y, x + w, y, r);
    path.closePath();
  }
  return path;
}

function getReadyVideoDims(video: HTMLVideoElement | null): VideoDimensions | null {
  if (!video) {
    return null;
  }
  if (video.ended || video.readyState < 2) {
    return null;
  }
  if (video.videoWidth <= 0 || video.videoHeight <= 0) {
    return null;
  }

  // If backed by a MediaStream whose video tracks have been removed or all ended, treat as absent.
  const srcObj = video.srcObject;
  if (typeof MediaStream !== 'undefined' && srcObj instanceof MediaStream) {
    const videoTracks = srcObj.getVideoTracks();
    if (videoTracks.length === 0 || !videoTracks.some((track) => track.readyState === 'live')) {
      return null;
    }
  }

  return { width: video.videoWidth, height: video.videoHeight };
}

/**
 * Real-time dual-camera 2D canvas Picture-in-Picture compositor driven by a
 * background-tab-safe 30 Hz ES module Web Worker timer (with rAF fallback).
 */
export class PipCompositor {
  private canvas: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private cleanCaptureActive = false;
  private cleanCanvas: HTMLCanvasElement | null = null;
  private cleanCtx: CanvasRenderingContext2D | null = null;
  private cachedCleanStream: MediaStream | null = null;
  private cachedCleanStreamFps = 0;

  private mainVideo: HTMLVideoElement | null = null;
  private subVideo: HTMLVideoElement | null = null;
  private layout: PipLayoutState = {
    preset: DEFAULT_PIP_LAYOUT.preset,
    freeformEnabled: DEFAULT_PIP_LAYOUT.freeformEnabled,
    freeformRect: { ...DEFAULT_PIP_LAYOUT.freeformRect },
  };
  private resolution: ResolutionPreset = '1080p30';

  private running = false;
  private backgroundRenderActive = false;
  private worker: Worker | null = null;
  private rafId: number | null = null;
  private fallbackIntervalId: ReturnType<typeof setInterval> | null = null;
  private lastRafTickMs = 0;
  private lastRenderMs = 0;

  private cachedStream: MediaStream | null = null;
  private cachedStreamCanvas: HTMLCanvasElement | null = null;
  private cachedStreamFps = 0;

  private cachedPipPathKey = '';
  private cachedPipPath: Path2D | null = null;

  private releaseCachedStream(): void {
    const stream = this.cachedStream;
    this.cachedStream = null;
    this.cachedStreamCanvas = null;
    this.cachedStreamFps = 0;
    if (stream && typeof stream.getTracks === 'function') {
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore already-stopped canvas capture tracks.
        }
      }
    }
  }

  private releaseCachedCleanStream(): void {
    const stream = this.cachedCleanStream;
    this.cachedCleanStream = null;
    this.cachedCleanStreamFps = 0;
    if (stream && typeof stream.getTracks === 'function') {
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore already-stopped canvas capture tracks.
        }
      }
    }
  }

  hasActiveSecondarySource(): boolean {
    return getReadyVideoDims(this.subVideo) !== null;
  }

  setCleanMainCapture(active: boolean): void {
    this.cleanCaptureActive = active;
    if (!active) {
      this.releaseCachedCleanStream();
      this.cleanCanvas = null;
      this.cleanCtx = null;
      return;
    }
    if (typeof document === 'undefined') {
      return;
    }
    const spec = RESOLUTION_PRESETS[this.resolution];
    if (!this.cleanCanvas) {
      const c = document.createElement('canvas');
      c.width = spec.width;
      c.height = spec.height;
      this.cleanCanvas = c;
      this.cleanCtx = c.getContext('2d', { alpha: false }) ?? c.getContext('2d');
    } else {
      if (this.cleanCanvas.width !== spec.width) this.cleanCanvas.width = spec.width;
      if (this.cleanCanvas.height !== spec.height) this.cleanCanvas.height = spec.height;
    }
    this.renderFrame();
  }

  getCleanMainStream(): MediaStream {
    if (!this.cleanCaptureActive || !this.cleanCanvas) {
      throw new Error('Clean main capture is not active.');
    }
    if (typeof this.cleanCanvas.captureStream !== 'function') {
      throw new Error('HTMLCanvasElement.captureStream() is not supported in this browser.');
    }
    const fps = RESOLUTION_PRESETS[this.resolution].fps;
    if (
      this.cachedCleanStream &&
      this.cachedCleanStreamFps === fps &&
      this.cachedCleanStream.getVideoTracks().some((track) => track.readyState === 'live')
    ) {
      return this.cachedCleanStream;
    }
    this.releaseCachedCleanStream();
    const stream = this.cleanCanvas.captureStream(fps);
    this.cachedCleanStream = stream;
    this.cachedCleanStreamFps = fps;
    return stream;
  }

  private getPipPath(
    x: number,
    y: number,
    w: number,
    h: number,
    radius: number,
  ): Path2D | null {
    const key = `${x},${y},${w},${h},${radius}`;
    if (key === this.cachedPipPathKey) {
      return this.cachedPipPath;
    }
    this.cachedPipPathKey = key;
    this.cachedPipPath = createRoundedRectPath(x, y, w, h, radius);
    return this.cachedPipPath;
  }

  /**
   * Controls whether frames continue rendering while the browser tab is hidden
   * (true while recording/monitoring into MediaRecorder, false when idle).
   */
  setBackgroundRenderActive(active: boolean): void {
    this.backgroundRenderActive = active;
  }

  /**
   * Attaches (or detaches when null) the target 2D canvas element and syncs its
   * pixel dimensions to the active resolution preset.
   */
  attachCanvas(canvas: HTMLCanvasElement | null): void {
    if (this.cachedStreamCanvas !== canvas) {
      this.releaseCachedStream();
    }

    this.canvas = canvas;
    if (!canvas) {
      this.ctx = null;
      return;
    }

    const spec = RESOLUTION_PRESETS[this.resolution];
    if (canvas.width !== spec.width) {
      canvas.width = spec.width;
    }
    if (canvas.height !== spec.height) {
      canvas.height = spec.height;
    }

    this.ctx = canvas.getContext('2d', { alpha: false }) ?? canvas.getContext('2d');
    this.renderFrame();
  }

  /**
   * Sets the main and optional secondary HTMLVideoElement sources.
   */
  setSources(mainVideo: HTMLVideoElement | null, subVideo: HTMLVideoElement | null): void {
    this.mainVideo = mainVideo;
    this.subVideo = subVideo;
    if (this.canvas && this.ctx) {
      this.renderFrame();
    }
  }

  /**
   * Updates the active PiP preset / freeform layout rectangle.
   */
  setLayout(state: PipLayoutState): void {
    this.layout = {
      preset: state.preset,
      freeformEnabled: state.freeformEnabled,
      freeformRect: { ...state.freeformRect },
      swapped: Boolean(state.swapped),
    };
    if (this.canvas && this.ctx) {
      this.renderFrame();
    }
  }

  /**
   * Switches output resolution (1080p30 or 720p30) and resizes the attached canvas.
   */
  setResolution(preset: ResolutionPreset): void {
    const spec = RESOLUTION_PRESETS[preset];
    this.resolution = preset;

    if (this.canvas) {
      if (this.canvas.width !== spec.width) {
        this.canvas.width = spec.width;
      }
      if (this.canvas.height !== spec.height) {
        this.canvas.height = spec.height;
      }
    }

    if (this.cleanCanvas) {
      if (this.cleanCanvas.width !== spec.width) {
        this.cleanCanvas.width = spec.width;
      }
      if (this.cleanCanvas.height !== spec.height) {
        this.cleanCanvas.height = spec.height;
      }
    }

    if (this.cachedStream && this.cachedStreamFps !== spec.fps) {
      this.releaseCachedStream();
    }
    if (this.cachedCleanStream && this.cachedCleanStreamFps !== spec.fps) {
      this.releaseCachedCleanStream();
    }

    if (this.running && this.worker) {
      const msg: TimerWorkerRequest = { type: 'start', fps: spec.fps };
      try {
        this.worker.postMessage(msg);
      } catch {
        this.terminateWorker();
        this.startFallbackLoop();
      }
    }

    if (this.canvas && this.ctx) {
      this.renderFrame();
    }
  }

  getResolution(): ResolutionPreset {
    return this.resolution;
  }

  getLayout(): PipLayoutState {
    return {
      preset: this.layout.preset,
      freeformEnabled: this.layout.freeformEnabled,
      freeformRect: { ...this.layout.freeformRect },
      swapped: Boolean(this.layout.swapped),
    };
  }

  isRunning(): boolean {
    return this.running;
  }

  /**
   * Starts the 30 Hz compositor render loop (idempotent). Prefers an ES module
   * Web Worker timer for background-tab reliability and falls back to throttled
   * requestAnimationFrame if Workers are unavailable or fail.
   */
  start(): void {
    if (this.running) {
      return;
    }
    this.running = true;
    this.renderFrame();

    const fps = RESOLUTION_PRESETS[this.resolution].fps;
    if (typeof Worker !== 'undefined') {
      try {
        const worker = new Worker(
          new URL('../workers/compositorTimer.worker.ts', import.meta.url),
          { type: 'module' },
        );

        worker.addEventListener('message', (event: MessageEvent<TimerWorkerResponse>) => {
          if (!this.running || this.worker !== worker) {
            return;
          }
          if (event.data?.type === 'tick') {
            if (
              typeof document !== 'undefined' &&
              document.hidden &&
              !this.backgroundRenderActive
            ) {
              return;
            }
            const minSpacingMs = 0.5 * (1000 / RESOLUTION_PRESETS[this.resolution].fps);
            if (nowMs() - this.lastRenderMs < minSpacingMs) {
              return;
            }
            this.renderFrame();
          }
        });

        worker.addEventListener('error', () => {
          if (!this.running || this.worker !== worker) {
            return;
          }
          this.terminateWorker();
          this.startFallbackLoop();
        });

        this.worker = worker;
        const startMsg: TimerWorkerRequest = { type: 'start', fps };
        worker.postMessage(startMsg);
        return;
      } catch {
        this.terminateWorker();
      }
    }

    this.startFallbackLoop();
  }

  /**
   * Stops the render loop and cleanly terminates any active timer worker or rAF.
   */
  stop(): void {
    this.running = false;
    this.terminateWorker();
    this.stopFallbackLoop();
  }

  /**
   * Captures (and caches per attached canvas) the composited canvas MediaStream
   * at the active resolution preset frame rate.
   */
  getStream(): MediaStream {
    if (!this.canvas) {
      throw new Error('Cannot capture compositor MediaStream before attaching a canvas.');
    }
    if (typeof this.canvas.captureStream !== 'function') {
      throw new Error('HTMLCanvasElement.captureStream() is not supported in this browser.');
    }

    const fps = RESOLUTION_PRESETS[this.resolution].fps;
    if (
      this.cachedStream &&
      this.cachedStreamCanvas === this.canvas &&
      this.cachedStreamFps === fps &&
      this.cachedStream.getVideoTracks().some((track) => track.readyState === 'live')
    ) {
      return this.cachedStream;
    }

    this.releaseCachedStream();
    const stream = this.canvas.captureStream(fps);
    this.cachedStream = stream;
    this.cachedStreamCanvas = this.canvas;
    this.cachedStreamFps = fps;
    return stream;
  }

  /**
   * Renders a single composited frame to the attached canvas using
   * `computeLayoutDraws` for aspect-preserving cover geometry.
   */
  renderFrame(): void {
    if (!this.canvas || !this.ctx) {
      return;
    }
    this.lastRenderMs = nowMs();

    const spec = RESOLUTION_PRESETS[this.resolution];
    if (this.canvas.width !== spec.width) {
      this.canvas.width = spec.width;
    }
    if (this.canvas.height !== spec.height) {
      this.canvas.height = spec.height;
    }

    const width = this.canvas.width;
    const height = this.canvas.height;
    const ctx = this.ctx;

    ctx.fillStyle = BACKGROUND_COLOR;
    ctx.fillRect(0, 0, width, height);

    const mainDims = getReadyVideoDims(this.mainVideo);
    const subDims = getReadyVideoDims(this.subVideo);
    const drawOps = computeLayoutDraws(this.layout, width, height, mainDims, subDims);

    for (const op of drawOps) {
      const video = op.source === 'main' ? this.mainVideo : this.subVideo;
      if (!video) {
        continue;
      }
      this.drawLayer(ctx, video, op, width, height);
    }

    if (this.cleanCaptureActive && this.cleanCanvas && this.cleanCtx) {
      if (this.cleanCanvas.width !== width) {
        this.cleanCanvas.width = width;
      }
      if (this.cleanCanvas.height !== height) {
        this.cleanCanvas.height = height;
      }
      const cCtx = this.cleanCtx;
      cCtx.fillStyle = BACKGROUND_COLOR;
      cCtx.fillRect(0, 0, width, height);
      const cleanOp = computePrimaryOnlyDraw(this.layout, width, height, mainDims, subDims);
      if (cleanOp) {
        const cleanVideo = cleanOp.source === 'main' ? this.mainVideo : this.subVideo;
        if (cleanVideo) {
          this.drawLayer(cCtx, cleanVideo, cleanOp, width, height);
        }
      }
    }
  }

  /**
   * Stops rendering and releases references to the canvas and video elements.
   */
  dispose(): void {
    this.stop();
    this.releaseCachedStream();
    this.setCleanMainCapture(false);
    this.attachCanvas(null);
    this.mainVideo = null;
    this.subVideo = null;
    this.cachedPipPathKey = '';
    this.cachedPipPath = null;
  }

  private drawLayer(
    ctx: CanvasRenderingContext2D,
    video: HTMLVideoElement,
    op: LayoutDrawOp,
    canvasW: number,
    canvasH: number,
  ): void {
    if (!op.border) {
      try {
        ctx.drawImage(video, op.sx, op.sy, op.sw, op.sh, op.dx, op.dy, op.dw, op.dh);
      } catch {
        // Ignore transient decode or ended-source errors during live switching.
      }
      return;
    }

    const radius = Math.min(14, Math.max(6, Math.min(op.dw, op.dh) * 0.04));
    const borderWidth = Math.max(2, Math.round(Math.min(canvasW, canvasH) * 0.0025));
    const pipPath = this.getPipPath(op.dx, op.dy, op.dw, op.dh, radius);

    // 1. Subtle crisp outer backdrop ring + solid base (no expensive per-frame Gaussian blur).
    ctx.save();
    if (pipPath) {
      ctx.lineWidth = borderWidth + 4;
      ctx.strokeStyle = PIP_OUTER_RING_COLOR;
      ctx.stroke(pipPath);
      ctx.fillStyle = BACKGROUND_COLOR;
      ctx.fill(pipPath);
      ctx.clip(pipPath);
    } else {
      traceRoundedRect(ctx, op.dx, op.dy, op.dw, op.dh, radius);
      ctx.lineWidth = borderWidth + 4;
      ctx.strokeStyle = PIP_OUTER_RING_COLOR;
      ctx.stroke();
      ctx.fillStyle = BACKGROUND_COLOR;
      ctx.fill();
      ctx.clip();
    }

    // 2. Cover-cropped video frame inside clipped region.
    try {
      ctx.drawImage(video, op.sx, op.sy, op.sw, op.sh, op.dx, op.dy, op.dw, op.dh);
    } catch {
      // Ignore transient decode or ended-source errors during live switching.
    }
    ctx.restore();

    // 3. Crisp inner border around the PiP frame.
    ctx.save();
    ctx.lineWidth = borderWidth;
    ctx.strokeStyle = PIP_BORDER_COLOR;
    if (pipPath) {
      ctx.stroke(pipPath);
    } else {
      traceRoundedRect(ctx, op.dx, op.dy, op.dw, op.dh, radius);
      ctx.stroke();
    }
    ctx.restore();
  }

  private terminateWorker(): void {
    if (!this.worker) {
      return;
    }
    const worker = this.worker;
    this.worker = null;
    try {
      const stopMsg: TimerWorkerRequest = { type: 'stop' };
      worker.postMessage(stopMsg);
    } catch {
      // Ignore if worker is already closed.
    }
    try {
      worker.terminate();
    } catch {
      // Ignore termination errors.
    }
  }

  private startFallbackLoop(): void {
    this.stopFallbackLoop();
    if (!this.running) {
      return;
    }

    if (typeof requestAnimationFrame === 'function') {
      this.lastRafTickMs = nowMs();
      const tick = (now: number) => {
        if (!this.running) {
          this.rafId = null;
          return;
        }
        const minIntervalMs = 1000 / RESOLUTION_PRESETS[this.resolution].fps;
        if (now - this.lastRafTickMs >= minIntervalMs - 2) {
          this.lastRafTickMs = now;
          this.renderFrame();
        }
        this.rafId = requestAnimationFrame(tick);
      };
      this.rafId = requestAnimationFrame(tick);
      return;
    }

    const intervalMs = Math.max(1, Math.round(1000 / RESOLUTION_PRESETS[this.resolution].fps));
    this.fallbackIntervalId = setInterval(() => {
      if (!this.running) {
        return;
      }
      if (typeof document !== 'undefined' && document.hidden && !this.backgroundRenderActive) {
        return;
      }
      this.renderFrame();
    }, intervalMs);
  }

  private stopFallbackLoop(): void {
    if (this.rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.fallbackIntervalId !== null) {
      clearInterval(this.fallbackIntervalId);
      this.fallbackIntervalId = null;
    }
  }
}
