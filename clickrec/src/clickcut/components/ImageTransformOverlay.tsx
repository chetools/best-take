import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Crop,
  Maximize2,
  Move,
  RotateCcw,
  RotateCw,
  Square,
  Trash2,
} from 'lucide-react';
import type { TakePipSnapshot } from '../../combined/project';
import {
  clampImageBoxRect,
  clampImageCropRect,
  clampImageDurationSec,
  DEFAULT_IMAGE_TRANSFORM,
  MIN_IMAGE_BOX_SIZE,
  MIN_IMAGE_CROP_SIZE,
  MIN_IMAGE_DURATION_SEC,
  normalizeRotationDeg,
  type ImageBoxRect,
  type ImageCropRect,
  type ImageTransform,
} from '../types/images';
import {
  computeImageDrawGeometry,
  drawCroppedRotatedImage,
  drawPipPunchThrough,
  drawStandaloneSlideFrame,
  type DrawCanvasSource,
} from '../core/imageRender';

export interface ImageTransformOverlayProps {
  mode: 'slide' | 'overlay';
  imageFile: File | undefined;
  naturalWidth: number;
  naturalHeight: number;
  transform: ImageTransform;
  videoSource?: HTMLVideoElement | HTMLCanvasElement | null;
  pipSnapshot?: TakePipSnapshot | null;
  cropMode: boolean;
  onChangeTransform: (next: ImageTransform) => void;
  onBackgroundClick?: () => void;
}

type HandleTarget =
  | 'none'
  | 'body'
  | 'rotate'
  | 'nw'
  | 'n'
  | 'ne'
  | 'e'
  | 'se'
  | 's'
  | 'sw'
  | 'w';

interface CropFrameRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

function getVideoDrawSource(
  el: HTMLVideoElement | HTMLCanvasElement | null | undefined,
): DrawCanvasSource | null {
  if (!el) return null;
  if (typeof HTMLVideoElement !== 'undefined' && el instanceof HTMLVideoElement) {
    if (el.readyState < 2 || el.videoWidth <= 0 || el.videoHeight <= 0) return null;
    return { source: el, width: el.videoWidth, height: el.videoHeight };
  }
  if (typeof HTMLCanvasElement !== 'undefined' && el instanceof HTMLCanvasElement) {
    if (el.width <= 0 || el.height <= 0) return null;
    return { source: el, width: el.width, height: el.height };
  }
  return null;
}

function computeCropEditorStageBox(
  naturalW: number,
  naturalH: number,
  stageW: number,
  stageH: number,
): CropFrameRect {
  const natW = naturalW > 0 ? naturalW : 1920;
  const natH = naturalH > 0 ? naturalH : 1080;
  const padW = stageW * 0.84;
  const padH = stageH * 0.82;
  const scale = Math.min(padW / natW, padH / natH);
  const w = natW * scale;
  const h = natH * scale;
  return {
    x: (stageW - w) * 0.5,
    y: (stageH - h) * 0.5,
    w,
    h,
  };
}

function clampVal(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function snapAngleDeg(deg: number, shiftKey: boolean): number {
  if (shiftKey) {
    return normalizeRotationDeg(Math.round(deg / 15) * 15);
  }
  const cardinal = [-180, -90, 0, 90, 180];
  for (const c of cardinal) {
    if (Math.abs(deg - c) <= 4) {
      return c === -180 ? 180 : c;
    }
  }
  return normalizeRotationDeg(deg);
}

export function ImageTransformOverlay({
  mode,
  imageFile,
  naturalWidth,
  naturalHeight,
  transform,
  videoSource,
  pipSnapshot,
  cropMode,
  onChangeTransform,
  onBackgroundClick,
}: ImageTransformOverlayProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [stageSize, setStageSize] = useState({ width: 640, height: 360 });
  const [loadedImg, setLoadedImg] = useState<HTMLImageElement | null>(null);
  const [hoverTarget, setHoverTarget] = useState<HandleTarget>('none');
  const [activeAngleHud, setActiveAngleHud] = useState<number | null>(null);

  const transformRef = useRef(transform);
  transformRef.current = transform;

  const dragRef = useRef<{
    target: Exclude<HandleTarget, 'none'>;
    isCrop: boolean;
    startPx: number;
    startPy: number;
    startBox: ImageBoxRect;
    startCrop: ImageCropRect;
    startAngleDeg: number;
    cx: number;
    cy: number;
    didMove: boolean;
  } | null>(null);

  useEffect(() => {
    if (!imageFile) {
      setLoadedImg(null);
      return;
    }
    const url = URL.createObjectURL(imageFile);
    const img = new Image();
    let cancelled = false;
    img.onload = () => {
      if (!cancelled) setLoadedImg(img);
    };
    img.onerror = () => {
      if (!cancelled) setLoadedImg(null);
    };
    img.src = url;
    return () => {
      cancelled = true;
      URL.revokeObjectURL(url);
    };
  }, [imageFile]);

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const obs = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.contentRect.width > 0 && entry.contentRect.height > 0) {
          setStageSize({
            width: Math.round(entry.contentRect.width),
            height: Math.round(entry.contentRect.height),
          });
        }
      }
    });
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  const natW = loadedImg?.naturalWidth || naturalWidth || 1920;
  const natH = loadedImg?.naturalHeight || naturalHeight || 1080;

  const paint = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const sw = Math.max(2, stageSize.width);
    const sh = Math.max(2, stageSize.height);
    const pw = Math.round(sw * dpr);
    const ph = Math.round(sh * dpr);
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw;
      canvas.height = ph;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, sw, sh);

    if (!loadedImg) {
      if (mode === 'slide') {
        ctx.fillStyle = transform.background === 'dark' ? '#0b0f17' : '#ffffff';
        ctx.fillRect(0, 0, sw, sh);
        ctx.fillStyle = '#64748b';
        ctx.font = '500 13px system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText('Image file missing or loading…', sw / 2, sh / 2);
      }
      return;
    }

    if (cropMode) {
      ctx.fillStyle = 'rgba(8, 10, 14, 0.88)';
      ctx.fillRect(0, 0, sw, sh);
      const box = computeCropEditorStageBox(natW, natH, sw, sh);
      ctx.drawImage(loadedImg, box.x, box.y, box.w, box.h);

      const crop = clampImageCropRect(transform.crop);
      const cx = box.x + crop.x * box.w;
      const cy = box.y + crop.y * box.h;
      const cw = crop.w * box.w;
      const ch = crop.h * box.h;

      // Darken cropped-out regions around [cx, cy, cw, ch]
      ctx.fillStyle = 'rgba(0, 0, 0, 0.62)';
      ctx.fillRect(box.x, box.y, box.w, Math.max(0, cy - box.y));
      ctx.fillRect(box.x, cy + ch, box.w, Math.max(0, box.y + box.h - (cy + ch)));
      ctx.fillRect(box.x, cy, Math.max(0, cx - box.x), ch);
      ctx.fillRect(cx + cw, cy, Math.max(0, box.x + box.w - (cx + cw)), ch);

      // Crop border & rule-of-thirds guides
      ctx.strokeStyle = '#f59e0b';
      ctx.lineWidth = 2;
      ctx.strokeRect(cx, cy, cw, ch);

      ctx.strokeStyle = 'rgba(245, 158, 11, 0.35)';
      ctx.lineWidth = 1;
      for (let i = 1; i <= 2; i++) {
        ctx.beginPath();
        ctx.moveTo(cx + (cw * i) / 3, cy);
        ctx.lineTo(cx + (cw * i) / 3, cy + ch);
        ctx.moveTo(cx, cy + (ch * i) / 3);
        ctx.lineTo(cx + cw, cy + (ch * i) / 3);
        ctx.stroke();
      }

      const handles = [
        [cx, cy],
        [cx + cw * 0.5, cy],
        [cx + cw, cy],
        [cx + cw, cy + ch * 0.5],
        [cx + cw, cy + ch],
        [cx + cw * 0.5, cy + ch],
        [cx, cy + ch],
        [cx, cy + ch * 0.5],
      ];
      for (const [hx, hy] of handles) {
        ctx.fillStyle = '#090b10';
        ctx.fillRect(hx - 5, hy - 5, 10, 10);
        ctx.strokeStyle = '#f59e0b';
        ctx.lineWidth = 2;
        ctx.strokeRect(hx - 5, hy - 5, 10, 10);
      }
      return;
    }

    const geom = computeImageDrawGeometry(transform, natW, natH, sw, sh);

    if (mode === 'slide') {
      drawStandaloneSlideFrame(ctx, loadedImg, transform, natW, natH, sw, sh);
    } else {
      if (transform.fitMode === 'full-frame') {
        drawStandaloneSlideFrame(ctx, loadedImg, transform, natW, natH, sw, sh);
      } else {
        drawCroppedRotatedImage(ctx, loadedImg, geom);
      }
      const pipSrc = getVideoDrawSource(videoSource);
      if (pipSrc && pipSnapshot) {
        drawPipPunchThrough(ctx, pipSrc, pipSnapshot, sw, sh);
      }
    }

    // Direct-manipulation handles (border, corners, edges, rotation knob)
    ctx.save();
    ctx.translate(geom.cx, geom.cy);
    if (geom.angleRad !== 0) ctx.rotate(geom.angleRad);
    const hw = geom.drawW * 0.5;
    const hh = geom.drawH * 0.5;

    ctx.strokeStyle = 'rgba(245, 158, 11, 0.85)';
    ctx.lineWidth = 1.5;
    ctx.setLineDash([5, 4]);
    ctx.strokeRect(-hw, -hh, geom.drawW, geom.drawH);
    ctx.setLineDash([]);

    // Rotation stem + knob above top center
    const knobY = -hh - 22;
    ctx.strokeStyle = '#f59e0b';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(0, -hh);
    ctx.lineTo(0, knobY + 5);
    ctx.stroke();

    ctx.fillStyle = '#090b10';
    ctx.beginPath();
    ctx.arc(0, knobY, 6, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    // 8 resize handles
    const boxHandles: Array<[number, number]> = [
      [-hw, -hh],
      [0, -hh],
      [hw, -hh],
      [hw, 0],
      [hw, hh],
      [0, hh],
      [-hw, hh],
      [-hw, 0],
    ];
    for (const [hx, hy] of boxHandles) {
      ctx.fillStyle = '#090b10';
      ctx.fillRect(hx - 4.5, hy - 4.5, 9, 9);
      ctx.strokeStyle = '#f59e0b';
      ctx.lineWidth = 1.75;
      ctx.strokeRect(hx - 4.5, hy - 4.5, 9, 9);
    }
    ctx.restore();
  }, [
    stageSize.width,
    stageSize.height,
    loadedImg,
    mode,
    transform,
    cropMode,
    natW,
    natH,
    videoSource,
    pipSnapshot,
  ]);

  useEffect(() => {
    paint();
  }, [paint]);

  // Keep PiP punch-through live during video playback
  useEffect(() => {
    if (mode !== 'overlay' || cropMode || !videoSource) return;
    let raf = 0;
    const tick = () => {
      paint();
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [mode, cropMode, videoSource, paint]);

  const hitTest = useCallback(
    (px: number, py: number): HandleTarget => {
      const sw = stageSize.width;
      const sh = stageSize.height;

      if (cropMode) {
        const box = computeCropEditorStageBox(natW, natH, sw, sh);
        const crop = clampImageCropRect(transformRef.current.crop);
        const cx = box.x + crop.x * box.w;
        const cy = box.y + crop.y * box.h;
        const cw = crop.w * box.w;
        const ch = crop.h * box.h;
        const candidates: Array<{ target: HandleTarget; hx: number; hy: number }> = [
          { target: 'nw', hx: cx, hy: cy },
          { target: 'ne', hx: cx + cw, hy: cy },
          { target: 'sw', hx: cx, hy: cy + ch },
          { target: 'se', hx: cx + cw, hy: cy + ch },
          { target: 'n', hx: cx + cw * 0.5, hy: cy },
          { target: 's', hx: cx + cw * 0.5, hy: cy + ch },
          { target: 'w', hx: cx, hy: cy + ch * 0.5 },
          { target: 'e', hx: cx + cw, hy: cy + ch * 0.5 },
        ];
        for (const c of candidates) {
          if (Math.abs(px - c.hx) <= 10 && Math.abs(py - c.hy) <= 10) return c.target;
        }
        if (px >= cx && px <= cx + cw && py >= cy && py <= cy + ch) return 'body';
        return 'none';
      }

      const geom = computeImageDrawGeometry(transformRef.current, natW, natH, sw, sh);
      const dx = px - geom.cx;
      const dy = py - geom.cy;
      const cos = Math.cos(-geom.angleRad);
      const sin = Math.sin(-geom.angleRad);
      const lx = dx * cos - dy * sin;
      const ly = dx * sin + dy * cos;
      const hw = geom.drawW * 0.5;
      const hh = geom.drawH * 0.5;

      if (Math.hypot(lx, ly - (-hh - 22)) <= 12) return 'rotate';
      const handles: Array<{ target: HandleTarget; hx: number; hy: number }> = [
        { target: 'nw', hx: -hw, hy: -hh },
        { target: 'ne', hx: hw, hy: -hh },
        { target: 'sw', hx: -hw, hy: hh },
        { target: 'se', hx: hw, hy: hh },
        { target: 'n', hx: 0, hy: -hh },
        { target: 's', hx: 0, hy: hh },
        { target: 'w', hx: -hw, hy: 0 },
        { target: 'e', hx: hw, hy: 0 },
      ];
      for (const h of handles) {
        if (Math.abs(lx - h.hx) <= 10 && Math.abs(ly - h.hy) <= 10) return h.target;
      }
      if (Math.abs(lx) <= hw && Math.abs(ly) <= hh) return 'body';
      return 'none';
    },
    [stageSize.width, stageSize.height, cropMode, natW, natH],
  );

  const localCoords = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    return {
      px: e.clientX - rect.left,
      py: e.clientY - rect.top,
    };
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const { px, py } = localCoords(e);
    const target = hitTest(px, py);
    if (target === 'none') {
      if (!cropMode) onBackgroundClick?.();
      return;
    }
    e.stopPropagation();
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore pointer capture restrictions.
    }

    const cur = transformRef.current;
    const geom = computeImageDrawGeometry(cur, natW, natH, stageSize.width, stageSize.height);
    const startBox =
      cur.fitMode === 'full-frame' ? { ...geom.stageBox } : clampImageBoxRect(cur.boxRect);

    dragRef.current = {
      target,
      isCrop: cropMode,
      startPx: px,
      startPy: py,
      startBox,
      startCrop: clampImageCropRect(cur.crop),
      startAngleDeg: cur.rotationDeg,
      cx: geom.cx,
      cy: geom.cy,
      didMove: false,
    };
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const { px, py } = localCoords(e);
    const drag = dragRef.current;
    if (!drag) {
      setHoverTarget(hitTest(px, py));
      return;
    }

    const dxPx = px - drag.startPx;
    const dyPx = py - drag.startPy;
    if (!drag.didMove && Math.hypot(dxPx, dyPx) < 2) return;
    drag.didMove = true;

    const sw = Math.max(1, stageSize.width);
    const sh = Math.max(1, stageSize.height);
    const cur = transformRef.current;

    if (drag.isCrop) {
      const box = computeCropEditorStageBox(natW, natH, sw, sh);
      const dxC = dxPx / Math.max(1, box.w);
      const dyC = dyPx / Math.max(1, box.h);
      const c = drag.startCrop;
      let nextCrop: ImageCropRect = { ...c };

      if (drag.target === 'body') {
        nextCrop = {
          x: clampVal(c.x + dxC, 0, Math.max(0, 1 - c.w)),
          y: clampVal(c.y + dyC, 0, Math.max(0, 1 - c.h)),
          w: c.w,
          h: c.h,
        };
      } else {
        let left = c.x;
        let top = c.y;
        let right = c.x + c.w;
        let bottom = c.y + c.h;
        if (drag.target.includes('w')) left = clampVal(c.x + dxC, 0, right - MIN_IMAGE_CROP_SIZE);
        if (drag.target.includes('e')) right = clampVal(c.x + c.w + dxC, left + MIN_IMAGE_CROP_SIZE, 1);
        if (drag.target.includes('n')) top = clampVal(c.y + dyC, 0, bottom - MIN_IMAGE_CROP_SIZE);
        if (drag.target.includes('s')) bottom = clampVal(c.y + c.h + dyC, top + MIN_IMAGE_CROP_SIZE, 1);
        nextCrop = { x: left, y: top, w: right - left, h: bottom - top };
      }

      onChangeTransform({ ...cur, crop: clampImageCropRect(nextCrop) });
      return;
    }

    if (drag.target === 'rotate') {
      const angleRad = Math.atan2(px - drag.cx, -(py - drag.cy));
      const rawDeg = (angleRad * 180) / Math.PI;
      const snapped = snapAngleDeg(rawDeg, e.shiftKey);
      setActiveAngleHud(snapped);
      onChangeTransform({ ...cur, rotationDeg: snapped });
      return;
    }

    const r = drag.startBox;
    const dxN = dxPx / sw;
    const dyN = dyPx / sh;

    if (drag.target === 'body') {
      const nextBox: ImageBoxRect = {
        x: clampVal(r.x + dxN, 0, Math.max(0, 1 - r.w)),
        y: clampVal(r.y + dyN, 0, Math.max(0, 1 - r.h)),
        w: r.w,
        h: r.h,
      };
      onChangeTransform({
        ...cur,
        fitMode: 'custom-box',
        boxRect: clampImageBoxRect(nextBox),
      });
      return;
    }

    let left = r.x;
    let top = r.y;
    let right = r.x + r.w;
    let bottom = r.y + r.h;

    const isCorner =
      drag.target === 'nw' || drag.target === 'ne' || drag.target === 'sw' || drag.target === 'se';

    if (isCorner && !e.shiftKey) {
      const aspectPx = (r.w * sw) / Math.max(1, r.h * sh);
      const anchorX = drag.target.includes('w') ? right : left;
      const anchorY = drag.target.includes('n') ? bottom : top;
      const signX = drag.target.includes('w') ? -1 : 1;
      const signY = drag.target.includes('n') ? -1 : 1;

      const candW = Math.max(MIN_IMAGE_BOX_SIZE, r.w + signX * dxN);
      const maxWByX = signX < 0 ? anchorX : 1 - anchorX;
      const maxHByY = signY < 0 ? anchorY : 1 - anchorY;
      const maxWByH = (maxHByY * sh * aspectPx) / sw;
      const clampedW = clampVal(candW, MIN_IMAGE_BOX_SIZE, Math.min(maxWByX, maxWByH));
      const clampedH = Math.max(MIN_IMAGE_BOX_SIZE, (clampedW * sw) / (aspectPx * sh));

      left = signX < 0 ? anchorX - clampedW : anchorX;
      right = signX < 0 ? anchorX : anchorX + clampedW;
      top = signY < 0 ? anchorY - clampedH : anchorY;
      bottom = signY < 0 ? anchorY : anchorY + clampedH;
    } else {
      if (drag.target.includes('w')) left = clampVal(r.x + dxN, 0, right - MIN_IMAGE_BOX_SIZE);
      if (drag.target.includes('e')) right = clampVal(r.x + r.w + dxN, left + MIN_IMAGE_BOX_SIZE, 1);
      if (drag.target.includes('n')) top = clampVal(r.y + dyN, 0, bottom - MIN_IMAGE_BOX_SIZE);
      if (drag.target.includes('s')) bottom = clampVal(r.y + r.h + dyN, top + MIN_IMAGE_BOX_SIZE, 1);
    }

    onChangeTransform({
      ...cur,
      fitMode: 'custom-box',
      boxRect: clampImageBoxRect({
        x: left,
        y: top,
        w: right - left,
        h: bottom - top,
      }),
    });
  };

  const endDrag = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!dragRef.current) return;
    dragRef.current = null;
    setActiveAngleHud(null);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  const cursorClass = useMemo(() => {
    switch (hoverTarget) {
      case 'body':
        return 'cursor-move';
      case 'rotate':
        return 'cursor-grab';
      case 'nw':
      case 'se':
        return 'cursor-nwse-resize';
      case 'ne':
      case 'sw':
        return 'cursor-nesw-resize';
      case 'n':
      case 's':
        return 'cursor-ns-resize';
      case 'e':
      case 'w':
        return 'cursor-ew-resize';
      default:
        return mode === 'overlay' && !cropMode ? 'cursor-pointer' : 'cursor-default';
    }
  }, [hoverTarget, mode, cropMode]);

  return (
    <div ref={hostRef} className="absolute inset-0">
      <canvas
        ref={canvasRef}
        data-testid="image-transform-canvas"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        className={`block h-full w-full touch-none ${cursorClass}`}
      />
      {activeAngleHud !== null && (
        <div className="pointer-events-none absolute top-2 left-1/2 -translate-x-1/2 rounded-md bg-black/80 px-2 py-0.5 text-[11px] font-semibold text-[#f59e0b] ring-1 ring-[#f59e0b]/40">
          {Math.round(activeAngleHud)}°
        </div>
      )}
    </div>
  );
}

export interface ImageEditorToolbarProps {
  mode: 'slide' | 'overlay';
  naturalWidth: number;
  naturalHeight: number;
  transform: ImageTransform;
  cropMode: boolean;
  durationSec: number;
  startSec?: number;
  endSec?: number;
  maxDurationSec?: number;
  onToggleCropMode: () => void;
  onChangeTransform: (next: ImageTransform) => void;
  onChangeSlideDuration?: (sec: number) => void;
  onChangeOverlayTiming?: (
    startSec: number,
    endSec: number,
    clampMode: 'move' | 'resize-start' | 'resize-end',
  ) => void;
  onDelete: () => void;
}

export function ImageEditorToolbar({
  mode,
  naturalWidth,
  naturalHeight,
  transform,
  cropMode,
  durationSec,
  startSec = 0,
  endSec = durationSec,
  maxDurationSec = 3600,
  onToggleCropMode,
  onChangeTransform,
  onChangeSlideDuration,
  onChangeOverlayTiming,
  onDelete,
}: ImageEditorToolbarProps) {
  const toolbarRef = useRef<HTMLDivElement | null>(null);

  // Roving-tabindex fallback when native CSS/HTML focusgroup is unsupported (per Modern Web Guidance).
  useEffect(() => {
    const bar = toolbarRef.current;
    if (!bar) return;
    if ('focusGroup' in HTMLElement.prototype) return;

    const getItems = () =>
      Array.from(bar.querySelectorAll<HTMLElement>('button, input'));

    const items = getItems();
    items.forEach((el, idx) => {
      el.tabIndex = idx === 0 ? 0 : -1;
    });

    const onFocusIn = (ev: FocusEvent) => {
      const target = ev.target as HTMLElement | null;
      const list = getItems();
      if (target && list.includes(target)) {
        list.forEach((el) => {
          el.tabIndex = el === target ? 0 : -1;
        });
      }
    };

    const onKeyDown = (ev: KeyboardEvent) => {
      const list = getItems();
      const idx = list.indexOf(document.activeElement as HTMLElement);
      if (idx === -1) return;
      // Don't hijack arrow keys inside numeric input
      if ((document.activeElement as HTMLElement)?.tagName === 'INPUT') return;
      if (ev.key === 'ArrowRight' || ev.key === 'ArrowLeft' || ev.key === 'Home' || ev.key === 'End') {
        ev.preventDefault();
        const nextIdx =
          ev.key === 'Home'
            ? 0
            : ev.key === 'End'
              ? list.length - 1
              : (idx + (ev.key === 'ArrowRight' ? 1 : -1) + list.length) % list.length;
        list[nextIdx]?.focus();
      }
    };

    bar.addEventListener('focusin', onFocusIn);
    bar.addEventListener('keydown', onKeyDown);
    return () => {
      bar.removeEventListener('focusin', onFocusIn);
      bar.removeEventListener('keydown', onKeyDown);
    };
  }, []);

  const rotateBy = (delta: number) => {
    onChangeTransform({
      ...transform,
      rotationDeg: normalizeRotationDeg(transform.rotationDeg + delta),
    });
  };

  const resetTransform = () => {
    onChangeTransform({
      ...DEFAULT_IMAGE_TRANSFORM(naturalWidth, naturalHeight),
      fitMode: transform.fitMode,
    });
  };

  return (
    <div
      ref={toolbarRef}
      role="toolbar"
      aria-label="Image controls"
      {...({ focusgroup: 'toolbar wrap' } as Record<string, string>)}
      data-testid="image-editor-toolbar"
      className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-[#262c36] bg-[#141821] px-3 py-1.5 text-xs"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <div role="group" aria-label="Image framing" className="inline-flex items-center gap-1">
          <button
            type="button"
            aria-pressed={transform.fitMode === 'full-frame'}
            onClick={() => onChangeTransform({ ...transform, fitMode: 'full-frame' })}
            title="Fit entire image full-frame"
            className={`inline-flex min-h-7 items-center gap-1 rounded border px-2 text-[11px] font-medium ${
              transform.fitMode === 'full-frame'
                ? 'border-[#f59e0b] bg-[#f59e0b] font-semibold text-[#0b0d10]'
                : 'border-[#262c36] bg-[#181c23] text-[#cbd5e1] hover:border-[#3b4556]'
            }`}
          >
            <Maximize2 className="h-3 w-3" aria-hidden="true" />
            <span>Full Frame</span>
          </button>
          <button
            type="button"
            aria-pressed={transform.fitMode === 'custom-box'}
            onClick={() => onChangeTransform({ ...transform, fitMode: 'custom-box' })}
            title="Position and resize box over frame"
            className={`inline-flex min-h-7 items-center gap-1 rounded border px-2 text-[11px] font-medium ${
              transform.fitMode === 'custom-box'
                ? 'border-[#f59e0b] bg-[#f59e0b] font-semibold text-[#0b0d10]'
                : 'border-[#262c36] bg-[#181c23] text-[#cbd5e1] hover:border-[#3b4556]'
            }`}
          >
            <Move className="h-3 w-3" aria-hidden="true" />
            <span>Box</span>
          </button>
        </div>

        <span role="separator" aria-orientation="vertical" className="h-4 w-px border-l border-[#262c36]" />

        <div role="group" aria-label="Crop and rotate" className="inline-flex items-center gap-1">
          <button
            type="button"
            aria-pressed={cropMode}
            data-testid="image-crop-toggle-btn"
            onClick={onToggleCropMode}
            title="Crop image non-destructively (Enter/Escape to finish)"
            className={`inline-flex min-h-7 items-center gap-1 rounded border px-2 text-[11px] font-medium ${
              cropMode
                ? 'border-[#14b8a6] bg-[#14b8a6] font-semibold text-[#0b0d10]'
                : 'border-[#262c36] bg-[#181c23] text-[#cbd5e1] hover:border-[#3b4556]'
            }`}
          >
            <Crop className="h-3 w-3" aria-hidden="true" />
            <span>{cropMode ? 'Done Crop' : 'Crop'}</span>
          </button>

          <button
            type="button"
            aria-label="Rotate left 90 degrees"
            title="Rotate left 90°"
            onClick={() => rotateBy(-90)}
            className="inline-flex min-h-7 min-w-7 items-center justify-center rounded border border-[#262c36] bg-[#181c23] text-[#cbd5e1] hover:border-[#3b4556]"
          >
            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-label="Rotate right 90 degrees"
            title="Rotate right 90°"
            onClick={() => rotateBy(90)}
            className="inline-flex min-h-7 min-w-7 items-center justify-center rounded border border-[#262c36] bg-[#181c23] text-[#cbd5e1] hover:border-[#3b4556]"
          >
            <RotateCw className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
          <span className="mono-num px-1 text-[11px] text-[#9aa7b8]">
            {Math.round(transform.rotationDeg)}°
          </span>
        </div>

        {(mode === 'slide' || transform.fitMode === 'full-frame') && (
          <>
            <span role="separator" aria-orientation="vertical" className="h-4 w-px border-l border-[#262c36]" />
            <div role="group" aria-label="Slide background" className="inline-flex items-center gap-1">
              <button
                type="button"
                aria-pressed={transform.background === 'white'}
                onClick={() => onChangeTransform({ ...transform, background: 'white' })}
                title="White background (best for transparent equations & plots)"
                className={`inline-flex min-h-7 items-center gap-1 rounded border px-2 text-[11px] font-medium ${
                  transform.background === 'white'
                    ? 'border-[#f59e0b] bg-[#f59e0b] font-semibold text-[#0b0d10]'
                    : 'border-[#262c36] bg-[#181c23] text-[#cbd5e1]'
                }`}
              >
                <Square className="h-3 w-3 fill-white text-slate-400" aria-hidden="true" />
                <span>White BG</span>
              </button>
              <button
                type="button"
                aria-pressed={transform.background === 'dark'}
                onClick={() => onChangeTransform({ ...transform, background: 'dark' })}
                title="Dark studio background"
                className={`inline-flex min-h-7 items-center gap-1 rounded border px-2 text-[11px] font-medium ${
                  transform.background === 'dark'
                    ? 'border-[#f59e0b] bg-[#f59e0b] font-semibold text-[#0b0d10]'
                    : 'border-[#262c36] bg-[#181c23] text-[#cbd5e1]'
                }`}
              >
                <Square className="h-3 w-3 fill-[#0b0f17] text-slate-500" aria-hidden="true" />
                <span>Dark BG</span>
              </button>
            </div>
          </>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {mode === 'slide' && onChangeSlideDuration ? (
          <label className="flex items-center gap-1 text-[11px] text-[#9aa7b8]">
            <span>Duration</span>
            <input
              type="number"
              min={MIN_IMAGE_DURATION_SEC}
              max={3600}
              step={0.5}
              aria-label="Slide duration in seconds"
              value={Number(durationSec.toFixed(2))}
              onChange={(e) => {
                const v = Number(e.target.value);
                if (Number.isFinite(v)) onChangeSlideDuration(clampImageDurationSec(v));
              }}
              className="mono-num min-h-7 w-16 rounded border border-[#343d4b] bg-[#0e1116] px-1.5 text-xs text-[#eef2f6]"
            />
            <span>s</span>
          </label>
        ) : (
          onChangeOverlayTiming && (
            <div className="flex items-center gap-2 text-[11px] text-[#9aa7b8]">
              <label className="flex items-center gap-1">
                <span>Start</span>
                <input
                  type="number"
                  min={0}
                  max={Math.max(0, maxDurationSec - MIN_IMAGE_DURATION_SEC)}
                  step={0.25}
                  aria-label="Overlay start time in seconds"
                  value={Number(startSec.toFixed(2))}
                  onChange={(e) => {
                    const nextS = Number(e.target.value);
                    if (!Number.isFinite(nextS)) return;
                    const len = Math.max(MIN_IMAGE_DURATION_SEC, endSec - startSec);
                    onChangeOverlayTiming(nextS, nextS + len, 'move');
                  }}
                  className="mono-num min-h-7 w-16 rounded border border-[#343d4b] bg-[#0e1116] px-1.5 text-xs text-[#eef2f6]"
                />
              </label>
              <label className="flex items-center gap-1">
                <span>Duration</span>
                <input
                  type="number"
                  min={MIN_IMAGE_DURATION_SEC}
                  max={maxDurationSec}
                  step={0.25}
                  aria-label="Overlay duration in seconds"
                  value={Number((endSec - startSec).toFixed(2))}
                  onChange={(e) => {
                    const nextDur = Number(e.target.value);
                    if (!Number.isFinite(nextDur)) return;
                    onChangeOverlayTiming(
                      startSec,
                      startSec + Math.max(MIN_IMAGE_DURATION_SEC, nextDur),
                      'resize-end',
                    );
                  }}
                  className="mono-num min-h-7 w-16 rounded border border-[#343d4b] bg-[#0e1116] px-1.5 text-xs text-[#eef2f6]"
                />
                <span>s</span>
              </label>
            </div>
          )
        )}

        <button
          type="button"
          onClick={resetTransform}
          title="Reset crop, rotation, and box"
          className="min-h-7 rounded border border-[#262c36] bg-[#181c23] px-2 text-[11px] text-[#cbd5e1] hover:border-[#3b4556]"
        >
          Reset
        </button>

        <button
          type="button"
          onClick={onDelete}
          aria-label={mode === 'slide' ? 'Remove slide' : 'Delete image overlay'}
          title={mode === 'slide' ? 'Remove slide' : 'Delete overlay'}
          className="inline-flex min-h-7 items-center gap-1 rounded border border-[#881337] bg-[#4c0519]/75 px-2 text-[11px] font-medium text-[#fecdd3] hover:bg-[#4c0519]"
        >
          <Trash2 className="h-3 w-3" aria-hidden="true" />
          <span>Delete</span>
        </button>
      </div>
    </div>
  );
}
