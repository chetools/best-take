import type { TakePipSnapshot } from '../../combined/project';
import { clampNormalizedRect } from '../../layout/pipLayout';
import {
  clampImageBoxRect,
  clampImageCropRect,
  normalizeRotationDeg,
  type ImageBoxRect,
  type ImageTransform,
} from '../types/images';

export interface ImageDrawGeometry {
  sx: number;
  sy: number;
  sw: number;
  sh: number;
  cx: number;
  cy: number;
  drawW: number;
  drawH: number;
  angleRad: number;
  /** Axis-aligned normalized [0..1] box occupied on the 16:9 stage. */
  stageBox: ImageBoxRect;
}

export interface DrawCanvasSource {
  source: CanvasImageSource;
  width: number;
  height: number;
}

export type Canvas2DContextLike =
  | CanvasRenderingContext2D
  | OffscreenCanvasRenderingContext2D;

/**
 * Returns the latest PiP layout snapshot active at `timeSec` inside a take.
 */
export function resolvePipSnapshotAtTime(
  pipHistory: readonly TakePipSnapshot[] | undefined,
  timeSec: number,
): TakePipSnapshot | null {
  if (!pipHistory || pipHistory.length === 0) {
    return null;
  }
  const safeT = Number.isFinite(timeSec) ? timeSec : 0;
  let active = pipHistory[0];
  for (const snap of pipHistory) {
    if (snap.timeSec <= safeT + 1e-4) {
      active = snap;
    } else {
      break;
    }
  }
  return active;
}

/**
 * Computes source crop pixels, rotation angle, and destination stage rectangle
 * for an image transform on a canvas of size `stageW x stageH`.
 */
export function computeImageDrawGeometry(
  transform: ImageTransform,
  naturalW: number,
  naturalH: number,
  stageW: number,
  stageH: number,
): ImageDrawGeometry {
  const safeNatW = naturalW > 0 ? naturalW : stageW;
  const safeNatH = naturalH > 0 ? naturalH : stageH;
  const crop = clampImageCropRect(transform.crop);
  const sx = crop.x * safeNatW;
  const sy = crop.y * safeNatH;
  const sw = crop.w * safeNatW;
  const sh = crop.h * safeNatH;

  const angleRad = (normalizeRotationDeg(transform.rotationDeg) * Math.PI) / 180;
  const absCos = Math.abs(Math.cos(angleRad));
  const absSin = Math.abs(Math.sin(angleRad));

  if (transform.fitMode === 'full-frame') {
    const rotW = sw * absCos + sh * absSin;
    const rotH = sw * absSin + sh * absCos;
    const scale =
      rotW > 0 && rotH > 0 ? Math.min(stageW / rotW, stageH / rotH) : 1;
    const drawW = sw * scale;
    const drawH = sh * scale;
    const cx = stageW * 0.5;
    const cy = stageH * 0.5;
    const normW = Math.min(1, drawW / stageW);
    const normH = Math.min(1, drawH / stageH);
    return {
      sx,
      sy,
      sw,
      sh,
      cx,
      cy,
      drawW,
      drawH,
      angleRad,
      stageBox: {
        x: (1 - normW) * 0.5,
        y: (1 - normH) * 0.5,
        w: normW,
        h: normH,
      },
    };
  }

  const box = clampImageBoxRect(transform.boxRect);
  const drawW = box.w * stageW;
  const drawH = box.h * stageH;
  const cx = (box.x + box.w * 0.5) * stageW;
  const cy = (box.y + box.h * 0.5) * stageH;
  return {
    sx,
    sy,
    sw,
    sh,
    cx,
    cy,
    drawW,
    drawH,
    angleRad,
    stageBox: box,
  };
}

export function backgroundHexForImage(bg: ImageTransform['background']): string {
  return bg === 'dark' ? '#0b0f17' : '#ffffff';
}

export function drawCroppedRotatedImage(
  ctx: Canvas2DContextLike,
  imageSource: CanvasImageSource,
  geom: ImageDrawGeometry,
): void {
  ctx.save();
  ctx.translate(geom.cx, geom.cy);
  if (geom.angleRad !== 0) {
    ctx.rotate(geom.angleRad);
  }
  ctx.drawImage(
    imageSource,
    geom.sx,
    geom.sy,
    geom.sw,
    geom.sh,
    -geom.drawW * 0.5,
    -geom.drawH * 0.5,
    geom.drawW,
    geom.drawH,
  );
  ctx.restore();
}

export function drawStandaloneSlideFrame(
  ctx: Canvas2DContextLike,
  imageSource: CanvasImageSource,
  transform: ImageTransform,
  naturalW: number,
  naturalH: number,
  stageW: number,
  stageH: number,
): void {
  ctx.fillStyle = backgroundHexForImage(transform.background);
  ctx.fillRect(0, 0, stageW, stageH);
  const geom = computeImageDrawGeometry(transform, naturalW, naturalH, stageW, stageH);
  drawCroppedRotatedImage(ctx, imageSource, geom);
}

function traceRoundedRectPath(
  ctx: Canvas2DContextLike,
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number,
): void {
  const r = Math.max(0, Math.min(radius, w * 0.5, h * 0.5));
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

/**
 * Copies the student's PiP camera region (or split right half) from the
 * composited PiP video source onto the overlay canvas so the teacher still sees
 * the room view during in-take overlay slides in the homework export.
 */
export function drawPipPunchThrough(
  ctx: Canvas2DContextLike,
  pipVideo: DrawCanvasSource,
  pipSnapshot: TakePipSnapshot | null,
  stageW: number,
  stageH: number,
): void {
  if (!pipSnapshot || !pipSnapshot.hasSecondary || pipVideo.width <= 0 || pipVideo.height <= 0) {
    return;
  }

  if (pipSnapshot.preset === 'side-by-side') {
    const sx = pipVideo.width * 0.5;
    const sw = pipVideo.width - sx;
    const dx = stageW * 0.5;
    const dw = stageW - dx;
    ctx.drawImage(pipVideo.source, sx, 0, sw, pipVideo.height, dx, 0, dw, stageH);
    return;
  }

  if (pipSnapshot.preset === 'bottom-right') {
    const pipRect = clampNormalizedRect(pipSnapshot.freeformRect);
    const dx = pipRect.x * stageW;
    const dy = pipRect.y * stageH;
    const dw = pipRect.w * stageW;
    const dh = pipRect.h * stageH;
    const sx = pipRect.x * pipVideo.width;
    const sy = pipRect.y * pipVideo.height;
    const sw = pipRect.w * pipVideo.width;
    const sh = pipRect.h * pipVideo.height;

    const radius = Math.min(14, Math.max(6, Math.min(dw, dh) * 0.04));
    const borderWidth = Math.max(2, Math.round(Math.min(stageW, stageH) * 0.0025));

    ctx.save();
    traceRoundedRectPath(ctx, dx, dy, dw, dh, radius);
    ctx.lineWidth = borderWidth + 4;
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.42)';
    ctx.stroke();
    ctx.fillStyle = '#0b0f17';
    ctx.fill();
    ctx.clip();
    ctx.drawImage(pipVideo.source, sx, sy, sw, sh, dx, dy, dw, dh);
    ctx.restore();

    ctx.save();
    traceRoundedRectPath(ctx, dx, dy, dw, dh, radius);
    ctx.lineWidth = borderWidth;
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.85)';
    ctx.stroke();
    ctx.restore();
  }
}

export function drawVideoWithImageOverlay(
  ctx: Canvas2DContextLike,
  baseVideo: DrawCanvasSource,
  pipVideo: DrawCanvasSource | null,
  imageSource: CanvasImageSource,
  transform: ImageTransform,
  naturalW: number,
  naturalH: number,
  pipSnapshot: TakePipSnapshot | null,
  preservePipOnTop: boolean,
  stageW: number,
  stageH: number,
): void {
  ctx.drawImage(baseVideo.source, 0, 0, baseVideo.width, baseVideo.height, 0, 0, stageW, stageH);

  if (transform.fitMode === 'full-frame') {
    drawStandaloneSlideFrame(ctx, imageSource, transform, naturalW, naturalH, stageW, stageH);
  } else {
    const geom = computeImageDrawGeometry(transform, naturalW, naturalH, stageW, stageH);
    drawCroppedRotatedImage(ctx, imageSource, geom);
  }

  if (preservePipOnTop && pipVideo) {
    drawPipPunchThrough(ctx, pipVideo, pipSnapshot, stageW, stageH);
  }
}
