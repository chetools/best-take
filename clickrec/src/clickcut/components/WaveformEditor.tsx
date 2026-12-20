import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  ImagePlus,
  MinusCircle,
  Plus,
  Redo2,
  Trash2,
  Undo2,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { clampOverlayRange, sortOverlays } from '../core/imageOverlays';
import { computeKeptIntervals, formatTimecode } from '../core/timeline';
import { WAVEFORM_PEAKS_PER_SEC } from '../dsp/waveformPeaks';
import { clampImageDurationSec, MIN_IMAGE_DURATION_SEC } from '../types/images';
import { Marker, ProjectSettings, Take } from '../types/project';

export interface HoveredSegmentTarget {
  takeId: string;
  segmentId: string;
}

interface WaveformEditorProps {
  take: Take | null;
  currentTime: number;
  selectedMarkerId: string | null;
  selectedOverlayId?: string | null;
  trimApplied: boolean;
  settings: ProjectSettings;
  canRemoveMarker?: boolean;
  canUndo?: boolean;
  canRedo?: boolean;
  onUndo?: () => void;
  onRedo?: () => void;
  onToggleTrimApplied?: () => void;
  onSeek: (timeSec: number) => void;
  onSelectMarker: (markerId: string | null) => void;
  onSelectOverlay?: (overlayId: string | null) => void;
  onHoverMarkerChange?: (markerId: string | null) => void;
  onHoverSegmentChange?: (target: HoveredSegmentTarget | null) => void;
  onToggleMarker?: () => void;
  onAddMarker: (takeId: string, timeSec: number) => void;
  onMoveMarker: (takeId: string, markerId: string, timeSec: number) => void;
  onDeleteMarker: (takeId: string, markerId: string) => void;
  onToggleSegment: (takeId: string, segmentId: string) => void;
  onAddOverlayClick?: () => void;
  onUpdateOverlayTiming?: (
    takeId: string,
    overlayId: string,
    startSec: number,
    endSec: number,
    clampMode: 'move' | 'resize-start' | 'resize-end',
  ) => void;
  onDeleteOverlay?: (takeId: string, overlayId: string) => void;
  onUpdateSlideDuration?: (takeId: string, durationSec: number) => void;
}

function chooseTickStep(visibleSec: number): number {
  const candidates = [0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
  const targetTicks = 8;
  for (const step of candidates) {
    if (visibleSec / step <= targetTicks) return step;
  }
  return 600;
}

export function WaveformEditor({
  take,
  currentTime,
  selectedMarkerId,
  selectedOverlayId = null,
  trimApplied,
  settings,
  canRemoveMarker = false,
  canUndo = false,
  canRedo = false,
  onUndo,
  onRedo,
  onToggleTrimApplied,
  onSeek,
  onSelectMarker,
  onSelectOverlay,
  onHoverMarkerChange,
  onHoverSegmentChange,
  onToggleMarker,
  onAddMarker,
  onMoveMarker,
  onDeleteMarker,
  onToggleSegment,
  onAddOverlayClick,
  onUpdateOverlayTiming,
  onDeleteOverlay,
  onUpdateSlideDuration,
}: WaveformEditorProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const overlayLaneRef = useRef<HTMLDivElement | null>(null);

  const [canvasWidth, setCanvasWidth] = useState(800);
  const [zoom, setZoom] = useState(1);
  const [viewStart, setViewStart] = useState(0);
  const [hoveredMarkerId, setHoveredMarkerId] = useState<string | null>(null);
  const [hoveredSegmentId, setHoveredSegmentId] = useState<string | null>(null);

  const dragStateRef = useRef<
    | { kind: 'none' }
    | { kind: 'scrub' }
    | { kind: 'marker'; markerId: string }
  >({ kind: 'none' });

  const overlayDragRef = useRef<{
    overlayId: string;
    mode: 'move' | 'resize-start' | 'resize-end';
    startClientX: number;
    origStart: number;
    origEnd: number;
    laneWidth: number;
  } | null>(null);

  const isSlide = take?.kind === 'image';
  const duration = take?.duration ?? 0;
  const visibleDuration = duration > 0 ? duration / zoom : 1;
  const clampedViewStart =
    duration > 0 ? Math.max(0, Math.min(duration - visibleDuration, viewStart)) : 0;
  const viewEnd = clampedViewStart + visibleDuration;

  const updateHoverMarker = useCallback(
    (id: string | null) => {
      setHoveredMarkerId((prev) => (prev === id ? prev : id));
      onHoverMarkerChange?.(id);
    },
    [onHoverMarkerChange],
  );

  const updateHoverSegment = useCallback(
    (segId: string | null) => {
      setHoveredSegmentId((prev) => (prev === segId ? prev : segId));
      onHoverSegmentChange?.(segId && take ? { takeId: take.id, segmentId: segId } : null);
    },
    [onHoverSegmentChange, take],
  );

  // Reset zoom/pan/hover when switching takes
  useEffect(() => {
    setZoom(1);
    setViewStart(0);
    setHoveredMarkerId(null);
    setHoveredSegmentId(null);
    onHoverMarkerChange?.(null);
    onHoverSegmentChange?.(null);
  }, [take?.id, onHoverMarkerChange, onHoverSegmentChange]);

  // Keep playhead in view during playback when zoomed in
  useEffect(() => {
    if (zoom <= 1 || duration <= 0) return;
    if (currentTime < clampedViewStart || currentTime > viewEnd) {
      const target = Math.max(
        0,
        Math.min(duration - visibleDuration, currentTime - visibleDuration * 0.25),
      );
      setViewStart(target);
    }
  }, [currentTime, zoom, duration, visibleDuration, clampedViewStart, viewEnd]);

  // Measure canvas container cleanly via ResizeObserver
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const obs = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.contentRect.width > 0) {
          setCanvasWidth(Math.floor(entry.contentRect.width));
        }
      }
    });
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  const keptIntervals = useMemo(() => {
    if (!take) return [];
    return computeKeptIntervals(take, settings);
  }, [take, settings]);

  const timeToX = useCallback(
    (t: number) => {
      if (visibleDuration <= 0) return 0;
      return ((t - clampedViewStart) / visibleDuration) * canvasWidth;
    },
    [clampedViewStart, visibleDuration, canvasWidth],
  );

  const xToTime = useCallback(
    (x: number) => {
      if (canvasWidth <= 0 || duration <= 0) return 0;
      const frac = Math.max(0, Math.min(1, x / canvasWidth));
      return Math.max(0, Math.min(duration, clampedViewStart + frac * visibleDuration));
    },
    [canvasWidth, duration, clampedViewStart, visibleDuration],
  );

  // Paint waveform canvas
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const height = 108;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.max(1, Math.floor(canvasWidth * dpr));
    canvas.height = Math.floor(height * dpr);
    canvas.style.width = `${canvasWidth}px`;
    canvas.style.height = `${height}px`;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const rulerH = 20;
    const bodyTop = rulerH;
    const bodyH = height - rulerH;
    const midY = bodyTop + bodyH * 0.5;

    ctx.fillStyle = '#0e1116';
    ctx.fillRect(0, 0, canvasWidth, height);

    ctx.fillStyle = '#141820';
    ctx.fillRect(0, 0, canvasWidth, rulerH);
    ctx.strokeStyle = '#262c36';
    ctx.beginPath();
    ctx.moveTo(0, rulerH);
    ctx.lineTo(canvasWidth, rulerH);
    ctx.stroke();

    if (!take || duration <= 0) {
      ctx.fillStyle = '#6e7b8e';
      ctx.font = '500 12px system-ui, -apple-system, sans-serif';
      ctx.fillText('Select or drop a recording to inspect its waveform', 16, midY + 4);
      return;
    }

    // 1. Segment tints & diagonal hatch for excluded segments
    for (const seg of take.segments) {
      if (seg.end < clampedViewStart || seg.start > viewEnd) continue;
      const x1 = Math.max(0, timeToX(seg.start));
      const x2 = Math.min(canvasWidth, timeToX(seg.end));
      const w = x2 - x1;
      if (w <= 0) continue;

      const isHovered = seg.id === hoveredSegmentId && !hoveredMarkerId;

      if (seg.excluded) {
        ctx.fillStyle = isHovered ? 'rgba(225, 29, 72, 0.24)' : 'rgba(225, 29, 72, 0.14)';
        ctx.fillRect(x1, bodyTop, w, bodyH);
        ctx.save();
        ctx.beginPath();
        ctx.rect(x1, bodyTop, w, bodyH);
        ctx.clip();
        ctx.strokeStyle = 'rgba(225, 29, 72, 0.24)';
        ctx.lineWidth = 1;
        for (let hx = x1 - bodyH; hx < x2 + bodyH; hx += 12) {
          ctx.beginPath();
          ctx.moveTo(hx, bodyTop + bodyH);
          ctx.lineTo(hx + bodyH, bodyTop);
          ctx.stroke();
        }
        ctx.restore();
      } else {
        ctx.fillStyle = isHovered ? 'rgba(20, 184, 166, 0.15)' : 'rgba(20, 184, 166, 0.06)';
        ctx.fillRect(x1, bodyTop, w, bodyH);
      }

      if (isHovered) {
        ctx.strokeStyle = seg.excluded ? 'rgba(253, 164, 175, 0.45)' : 'rgba(94, 234, 212, 0.45)';
        ctx.lineWidth = 1;
        ctx.strokeRect(x1 + 0.5, bodyTop + 0.5, Math.max(1, w - 1), bodyH - 1);
      }
    }

    // Center hairline
    ctx.strokeStyle = '#202630';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, midY);
    ctx.lineTo(canvasWidth, midY);
    ctx.stroke();

    // 2. Downsampled waveform peaks
    const peaks = take.waveformPeaks;
    const totalPairs = Math.floor(peaks.length / 2);
    if (totalPairs > 0) {
      const maxBarHalfH = bodyH * 0.44;
      for (let px = 0; px < canvasWidth; px++) {
        const t0 = clampedViewStart + (px / canvasWidth) * visibleDuration;
        const t1 = clampedViewStart + ((px + 1) / canvasWidth) * visibleDuration;
        const i0 = Math.max(0, Math.floor(t0 * WAVEFORM_PEAKS_PER_SEC));
        const i1 = Math.min(totalPairs - 1, Math.floor(t1 * WAVEFORM_PEAKS_PER_SEC));

        let minV = 1;
        let maxV = -1;
        for (let i = i0; i <= i1; i++) {
          const lo = peaks[i * 2];
          const hi = peaks[i * 2 + 1];
          if (lo < minV) minV = lo;
          if (hi > maxV) maxV = hi;
        }
        if (minV > maxV) {
          minV = 0;
          maxV = 0;
        }

        const tMid = (t0 + t1) * 0.5;
        const inKept = keptIntervals.some((iv) => tMid >= iv.start && tMid <= iv.end);
        ctx.fillStyle = inKept ? '#14b8a6' : '#526071';

        const yTop = midY - Math.max(0.015, Math.abs(maxV)) * maxBarHalfH;
        const yBot = midY + Math.max(0.015, Math.abs(minV)) * maxBarHalfH;
        ctx.fillRect(px, yTop, 1, Math.max(1.5, yBot - yTop));
      }
    }

    // 3. Time Ruler Ticks
    const tickStep = chooseTickStep(visibleDuration);
    const firstTick = Math.ceil(clampedViewStart / tickStep) * tickStep;
    ctx.fillStyle = '#9aa7b8';
    ctx.font = '500 10px ui-monospace, SFMono-Regular, Menlo, monospace';
    for (let t = firstTick; t <= viewEnd + 1e-6; t += tickStep) {
      const x = Math.round(timeToX(t)) + 0.5;
      ctx.strokeStyle = '#333c4a';
      ctx.beginPath();
      ctx.moveTo(x, rulerH - 5);
      ctx.lineTo(x, rulerH);
      ctx.stroke();
      ctx.fillText(formatTimecode(t, tickStep < 1), x + 3, 13);
    }

    // 4. Marker Pins
    for (const marker of take.markers) {
      if (marker.time < clampedViewStart || marker.time > viewEnd) continue;
      const x = timeToX(marker.time);
      const isSelected = marker.id === selectedMarkerId;
      const isHovered = marker.id === hoveredMarkerId;
      const color = '#fef08a';

      if (isHovered || isSelected) {
        ctx.strokeStyle = 'rgba(255,255,255,0.28)';
        ctx.lineWidth = 6;
        ctx.beginPath();
        ctx.moveTo(x, bodyTop);
        ctx.lineTo(x, height);
        ctx.stroke();
      }

      ctx.strokeStyle = isSelected || isHovered ? '#ffffff' : color;
      ctx.lineWidth = isSelected || isHovered ? 2 : 1.5;
      ctx.beginPath();
      ctx.moveTo(x, bodyTop);
      ctx.lineTo(x, height);
      ctx.stroke();

      ctx.fillStyle = isSelected || isHovered ? '#ffffff' : color;
      ctx.beginPath();
      ctx.moveTo(x, bodyTop + 1);
      ctx.lineTo(x + 5, bodyTop + 7);
      ctx.lineTo(x, bodyTop + 13);
      ctx.lineTo(x - 5, bodyTop + 7);
      ctx.closePath();
      ctx.fill();
    }

    // 5. Playhead
    if (currentTime >= clampedViewStart && currentTime <= viewEnd) {
      const px = timeToX(currentTime);
      ctx.strokeStyle = '#f8fafc';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(px, 0);
      ctx.lineTo(px, height);
      ctx.stroke();

      ctx.fillStyle = '#f8fafc';
      ctx.beginPath();
      ctx.moveTo(px - 5, 0);
      ctx.lineTo(px + 5, 0);
      ctx.lineTo(px, 7);
      ctx.closePath();
      ctx.fill();
    }
  }, [
    take,
    duration,
    canvasWidth,
    clampedViewStart,
    viewEnd,
    visibleDuration,
    keptIntervals,
    selectedMarkerId,
    hoveredMarkerId,
    hoveredSegmentId,
    currentTime,
    timeToX,
  ]);

  const findNearestMarker = (x: number): Marker | null => {
    if (!take) return null;
    let best: Marker | null = null;
    let bestDist = 10;
    for (const m of take.markers) {
      const mx = timeToX(m.time);
      const dist = Math.abs(mx - x);
      if (dist <= bestDist) {
        bestDist = dist;
        best = m;
      }
    }
    return best;
  };

  const getLocalX = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    return e.clientX - rect.left;
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!take || duration <= 0) return;
    e.currentTarget.focus();
    const x = getLocalX(e);
    const t = xToTime(x);
    e.currentTarget.setPointerCapture(e.pointerId);

    const hit = findNearestMarker(x);
    if (hit) {
      onSelectMarker(hit.id);
      dragStateRef.current = { kind: 'marker', markerId: hit.id };
      return;
    }

    onSelectMarker(null);
    dragStateRef.current = { kind: 'scrub' };
    onSeek(t);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!take || duration <= 0) return;
    const x = getLocalX(e);
    const t = xToTime(x);
    const drag = dragStateRef.current;

    if (drag.kind === 'none') {
      const hit = findNearestMarker(x);
      updateHoverMarker(hit?.id ?? null);
      const seg =
        take.segments.find(
          (s, idx) =>
            t >= s.start &&
            (t < s.end || (idx === take.segments.length - 1 && t <= s.end)),
        ) ?? null;
      updateHoverSegment(seg?.id ?? null);
      return;
    }

    if (drag.kind === 'scrub') {
      onSeek(t);
    } else if (drag.kind === 'marker') {
      onMoveMarker(take.id, drag.markerId, t);
    }
  };

  const handlePointerLeave = () => {
    if (dragStateRef.current.kind === 'none') {
      updateHoverMarker(null);
      updateHoverSegment(null);
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    dragStateRef.current = { kind: 'none' };
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  const handleDoubleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!take || duration <= 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const hit = findNearestMarker(x);
    if (hit) {
      onDeleteMarker(take.id, hit.id);
      updateHoverMarker(null);
      return;
    }
    const t = xToTime(x);
    onAddMarker(take.id, t);
  };

  const handleWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    if (!take || duration <= 0) return;
    if (e.ctrlKey || Math.abs(e.deltaY) >= Math.abs(e.deltaX)) {
      e.preventDefault();
      const rect = e.currentTarget.getBoundingClientRect();
      const cursorFrac = Math.max(0, Math.min(1, (e.clientX - rect.left) / canvasWidth));
      const anchorTime = clampedViewStart + cursorFrac * visibleDuration;
      const factor = e.deltaY < 0 ? 1.25 : 0.8;
      const nextZoom = Math.max(1, Math.min(40, Number((zoom * factor).toFixed(2))));
      const nextVisible = duration / nextZoom;
      const nextStart = Math.max(0, Math.min(duration - nextVisible, anchorTime - cursorFrac * nextVisible));
      setZoom(nextZoom);
      setViewStart(nextStart);
    } else if (zoom > 1) {
      const panDelta = (e.deltaX / canvasWidth) * visibleDuration;
      setViewStart(Math.max(0, Math.min(duration - visibleDuration, clampedViewStart + panDelta)));
    }
  };

  const applyZoomFactor = (factor: number) => {
    if (!take || duration <= 0) return;
    const nextZoom = Math.max(1, Math.min(40, Number((zoom * factor).toFixed(2))));
    const nextVisible = duration / nextZoom;
    const anchor = currentTime >= clampedViewStart && currentTime <= viewEnd
      ? currentTime
      : clampedViewStart + visibleDuration * 0.5;
    setZoom(nextZoom);
    setViewStart(Math.max(0, Math.min(duration - nextVisible, anchor - nextVisible * 0.5)));
  };

  const navigateMarker = (direction: -1 | 1) => {
    if (!take || take.markers.length === 0) return;
    const sorted = [...take.markers].sort((a, b) => a.time - b.time);
    const currentIdx = sorted.findIndex((m) => m.id === selectedMarkerId);
    let target: Marker;
    if (currentIdx === -1) {
      if (direction === 1) {
        target = sorted.find((m) => m.time > currentTime) ?? sorted[sorted.length - 1];
      } else {
        target = [...sorted].reverse().find((m) => m.time < currentTime) ?? sorted[0];
      }
    } else {
      const nextIdx = Math.max(0, Math.min(sorted.length - 1, currentIdx + direction));
      target = sorted[nextIdx];
    }
    onSelectMarker(target.id);
    onSeek(target.time);
  };

  const selectedMarker = take?.markers.find((m) => m.id === selectedMarkerId) ?? null;
  const hoveredMarker = hoveredMarkerId
    ? take?.markers.find((m) => m.id === hoveredMarkerId) ?? null
    : null;
  const hoveredSegment = hoveredSegmentId
    ? take?.segments.find((s) => s.id === hoveredSegmentId) ?? null
    : null;
  const removeMode = canRemoveMarker || Boolean(selectedMarker) || Boolean(hoveredMarker);

  return (
    <section
      aria-label="Waveform and marker editor"
      className="flex shrink-0 flex-col overflow-hidden rounded-xl border border-[#262c36] bg-[#12151a]"
    >
      {/* Compact Editor Controls Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#262c36] bg-[#151920] px-3 py-1.5">
        <div className="flex flex-wrap items-center gap-2">
          {onUndo && onRedo && (
            <div className="flex items-center gap-1 pr-1">
              <button
                type="button"
                disabled={!canUndo}
                onClick={onUndo}
                aria-label="Undo"
                title="Undo (Cmd/Ctrl+Z)"
                className="inline-flex min-h-7 min-w-7 items-center justify-center rounded border border-[#262c36] bg-[#181c23] text-[#cbd5e1] hover:border-[#3b4556] disabled:opacity-35"
              >
                <Undo2 className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
              <button
                type="button"
                disabled={!canRedo}
                onClick={onRedo}
                aria-label="Redo"
                title="Redo (Cmd/Ctrl+Shift+Z)"
                className="inline-flex min-h-7 min-w-7 items-center justify-center rounded border border-[#262c36] bg-[#181c23] text-[#cbd5e1] hover:border-[#3b4556] disabled:opacity-35"
              >
                <Redo2 className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>
          )}

          <div className="flex items-center gap-1">
            <button
              type="button"
              disabled={!take}
              onClick={() => applyZoomFactor(0.7)}
              aria-label="Zoom out waveform"
              className="inline-flex min-h-7 min-w-7 items-center justify-center rounded border border-[#262c36] bg-[#181c23] text-[#cbd5e1] hover:border-[#3b4556] disabled:opacity-40"
            >
              <ZoomOut className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
            <span className="mono-num min-w-9 text-center text-[11px] text-[#9aa7b8]">
              {zoom.toFixed(1)}×
            </span>
            <button
              type="button"
              disabled={!take}
              onClick={() => applyZoomFactor(1.4)}
              aria-label="Zoom in waveform"
              className="inline-flex min-h-7 min-w-7 items-center justify-center rounded border border-[#262c36] bg-[#181c23] text-[#cbd5e1] hover:border-[#3b4556] disabled:opacity-40"
            >
              <ZoomIn className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
            {zoom > 1 && (
              <button
                type="button"
                onClick={() => {
                  setZoom(1);
                  setViewStart(0);
                }}
                className="min-h-7 rounded border border-[#262c36] bg-[#181c23] px-2 text-[11px] text-[#9aa7b8] hover:text-[#eef2f6]"
              >
                Fit
              </button>
            )}
          </div>

          {take && !isSlide && take.markers.length > 0 && (
            <div className="flex items-center gap-1 border-l border-[#262c36] pl-2">
              <button
                type="button"
                data-testid="prev-marker-btn"
                onClick={() => navigateMarker(-1)}
                title="Previous marker ([)"
                className="inline-flex min-h-7 items-center gap-1 rounded border border-[#2d3542] bg-[#181c23] px-2 text-[11px] text-[#cbd5e1] hover:text-[#eef2f6]"
              >
                <ChevronLeft className="h-3 w-3" aria-hidden="true" />
                <span>Prev Marker</span>
              </button>
              <button
                type="button"
                data-testid="next-marker-btn"
                onClick={() => navigateMarker(1)}
                title="Next marker (])"
                className="inline-flex min-h-7 items-center gap-1 rounded border border-[#2d3542] bg-[#181c23] px-2 text-[11px] text-[#cbd5e1] hover:text-[#eef2f6]"
              >
                <span>Next Marker</span>
                <ChevronRight className="h-3 w-3" aria-hidden="true" />
              </button>
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {onToggleTrimApplied && (
            <button
              type="button"
              aria-pressed={trimApplied}
              onClick={onToggleTrimApplied}
              title="Preview with cut segments skipped (T)"
              className={`inline-flex min-h-7 items-center rounded-md border px-2.5 text-xs font-semibold transition-colors ${
                trimApplied
                  ? 'border-[#14b8a6] bg-[#14b8a6] text-[#0b0d10]'
                  : 'border-[#343d4b] bg-[#181c23] text-[#cbd5e1] hover:border-[#14b8a6]/70'
              }`}
            >
              <span>Trimmed: {trimApplied ? 'ON' : 'OFF'}</span>
            </button>
          )}

          {!isSlide && onAddOverlayClick && (
            <button
              type="button"
              disabled={!take || take.duration <= 0}
              data-testid="waveform-add-overlay-btn"
              onClick={onAddOverlayClick}
              title="Insert an overlay image over this take at the playhead (or Ctrl+V)"
              className="inline-flex min-h-7 items-center gap-1 rounded-md border border-[#2d3542] bg-[#181c23] px-2.5 text-xs font-medium text-[#eef2f6] transition-colors hover:border-[#f59e0b]/70 disabled:opacity-40"
            >
              <ImagePlus className="h-3.5 w-3.5 text-[#f59e0b]" aria-hidden="true" />
              <span>+ Overlay</span>
            </button>
          )}

          {!isSlide && (
            <button
              type="button"
              disabled={!take || take.duration <= 0}
              data-testid="waveform-marker-toggle-btn"
              onClick={() => {
                if (onToggleMarker) {
                  onToggleMarker();
                } else if (selectedMarker && take) {
                  onDeleteMarker(take.id, selectedMarker.id);
                } else if (take) {
                  onAddMarker(take.id, currentTime);
                }
              }}
              title="Add or remove a marker at the playhead or selected marker (M)"
              className={`inline-flex min-h-7 items-center gap-1 rounded-md border px-2.5 text-xs font-medium transition-colors disabled:opacity-40 ${
                removeMode
                  ? 'border-[#881337] bg-[#4c0519]/75 text-[#fecdd3] hover:bg-[#4c0519]'
                  : 'border-[#2d3542] bg-[#181c23] text-[#eef2f6] hover:border-[#f59e0b]/70'
              }`}
            >
              {removeMode ? (
                <>
                  <MinusCircle className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Remove Marker (M)</span>
                </>
              ) : (
                <>
                  <Plus className="h-3.5 w-3.5 text-[#f59e0b]" aria-hidden="true" />
                  <span>Marker (M)</span>
                </>
              )}
            </button>
          )}
        </div>
      </div>

      {isSlide && take ? (
        <div
          data-testid="slide-timing-panel"
          className="flex flex-wrap items-center justify-between gap-3 bg-[#0e1116] px-4 py-4 text-xs"
        >
          <div className="flex flex-wrap items-center gap-3">
            <div>
              <p className="m-0 font-semibold text-[#eef2f6]">Standalone Image Slide</p>
              <p className="mt-0.5 text-[11px] text-[#9aa7b8]">
                Silent slide — drag or resize the image on the stage above, or reorder it in Takes.
              </p>
            </div>

            {onUpdateSlideDuration && (
              <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-[#262c36] bg-[#141820] px-2.5 py-1.5">
                <label className="flex items-center gap-1.5 text-[11px] text-[#cbd5e1]">
                  <span>Show for</span>
                  <input
                    type="number"
                    min={MIN_IMAGE_DURATION_SEC}
                    max={3600}
                    step={0.5}
                    aria-label="Slide display duration in seconds"
                    value={Number(take.duration.toFixed(2))}
                    onChange={(e) => {
                      const val = Number(e.target.value);
                      if (Number.isFinite(val)) {
                        onUpdateSlideDuration(take.id, clampImageDurationSec(val));
                      }
                    }}
                    className="mono-num min-h-7 w-16 rounded border border-[#343d4b] bg-[#0b0d10] px-1.5 text-xs text-[#eef2f6]"
                  />
                  <span>s</span>
                </label>
                {[3, 5, 10].map((sec) => (
                  <button
                    key={sec}
                    type="button"
                    onClick={() => onUpdateSlideDuration(take.id, sec)}
                    className={`min-h-7 rounded border px-2 text-[11px] font-medium ${
                      Math.abs(take.duration - sec) < 0.01
                        ? 'border-[#f59e0b] bg-[#f59e0b]/20 text-[#fbbf24]'
                        : 'border-[#2d3542] bg-[#181c23] text-[#9aa7b8] hover:text-[#eef2f6]'
                    }`}
                  >
                    {sec}s
                  </button>
                ))}
              </div>
            )}
          </div>

          {take.segments[0] && (
            <button
              type="button"
              aria-pressed={!take.segments[0].excluded}
              onClick={() => onToggleSegment(take.id, take.segments[0].id)}
              className={`min-h-8 rounded-md border px-3 text-xs font-semibold ${
                take.segments[0].excluded
                  ? 'border-[#881337] bg-[#4c0519]/85 text-[#fda4af]'
                  : 'border-[#14b8a6]/60 bg-[#0f3a37]/85 text-[#5eead4]'
              }`}
            >
              {take.segments[0].excluded ? 'Excluded from Export' : 'Included in Export'}
            </button>
          )}
        </div>
      ) : (
        <>
          {/* Segment Keep/Cut Strip aligned to waveform viewport */}
          {take && duration > 0 && (
            <div
              aria-label="Segment keep/cut toggles"
              className="relative h-6 w-full border-b border-[#262c36] bg-[#101318]"
            >
              {take.segments.map((seg) => {
                if (seg.end < clampedViewStart || seg.start > viewEnd) return null;
                const leftPct = Math.max(0, ((seg.start - clampedViewStart) / visibleDuration) * 100);
                const rightPct = Math.min(100, ((seg.end - clampedViewStart) / visibleDuration) * 100);
                const widthPct = rightPct - leftPct;
                if (widthPct <= 0.2) return null;
                const isHovered = seg.id === hoveredSegmentId;

                return (
                  <button
                    key={seg.id}
                    type="button"
                    aria-pressed={!seg.excluded}
                    data-testid={`segment-chip-${seg.id}`}
                    onPointerEnter={() => updateHoverSegment(seg.id)}
                    onPointerLeave={() => updateHoverSegment(null)}
                    onClick={() => onToggleSegment(take.id, seg.id)}
                    title={`${seg.excluded ? 'Cut' : 'Kept'} (${formatTimecode(seg.start)} – ${formatTimecode(seg.end)}) — click or press X`}
                    style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                    className={`absolute top-0.5 bottom-0.5 flex items-center justify-center overflow-hidden border-r border-[#0b0d10] px-1 text-[10px] font-semibold uppercase tracking-wide transition-colors ${
                      seg.excluded
                        ? 'bg-[#4c0519]/85 text-[#fda4af] hover:bg-[#881337]/80'
                        : 'bg-[#0f3a37]/85 text-[#5eead4] hover:bg-[#115e59]'
                    } ${isHovered ? 'ring-1 ring-inset ring-white/50' : ''}`}
                  >
                    <span className="truncate">
                      {widthPct > 6 ? (seg.excluded ? 'CUT' : 'KEEP') : seg.excluded ? '×' : '✓'}
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          {/* Single-lane Image Overlay Strip */}
          {take && duration > 0 && (
            <div
              ref={overlayLaneRef}
              data-testid="overlay-lane"
              aria-label="Image overlay timeline lane"
              className="relative flex h-7 w-full items-center border-b border-[#262c36] bg-[#12161f]"
            >
              {(!take.overlays || take.overlays.length === 0) && (
                <span className="pointer-events-none px-3 text-[10px] text-[#6e7b8e]">
                  Image overlay lane — click + Overlay or paste an image (Ctrl+V) to show over video
                </span>
              )}
              {sortOverlays(take.overlays ?? []).map((ov) => {
                if (ov.endSec < clampedViewStart || ov.startSec > viewEnd) return null;
                const leftPct = Math.max(0, ((ov.startSec - clampedViewStart) / visibleDuration) * 100);
                const rightPct = Math.min(100, ((ov.endSec - clampedViewStart) / visibleDuration) * 100);
                const widthPct = Math.max(1.2, rightPct - leftPct);
                const isSelected = ov.id === selectedOverlayId;

                const beginDrag = (
                  ev: React.PointerEvent<HTMLElement>,
                  dragMode: 'move' | 'resize-start' | 'resize-end',
                ) => {
                  ev.stopPropagation();
                  (ev.currentTarget as HTMLElement).setPointerCapture(ev.pointerId);
                  overlayDragRef.current = {
                    overlayId: ov.id,
                    mode: dragMode,
                    startClientX: ev.clientX,
                    origStart: ov.startSec,
                    origEnd: ov.endSec,
                    laneWidth: overlayLaneRef.current?.clientWidth || canvasWidth || 800,
                  };
                  onSelectOverlay?.(ov.id);
                  if (dragMode === 'move') {
                    onSeek(ov.startSec);
                  }
                };

                const moveDrag = (ev: React.PointerEvent<HTMLElement>) => {
                  const st = overlayDragRef.current;
                  if (!st || st.overlayId !== ov.id) return;
                  ev.stopPropagation();
                  const deltaSec = ((ev.clientX - st.startClientX) / Math.max(40, st.laneWidth)) * visibleDuration;
                  const rawStart =
                    st.mode === 'resize-end' ? st.origStart : st.origStart + deltaSec;
                  const rawEnd =
                    st.mode === 'resize-start' ? st.origEnd : st.origEnd + deltaSec;
                  const clamped = clampOverlayRange(
                    take.overlays ?? [],
                    ov.id,
                    rawStart,
                    rawEnd,
                    duration,
                    st.mode,
                  );
                  onUpdateOverlayTiming?.(
                    take.id,
                    ov.id,
                    clamped.startSec,
                    clamped.endSec,
                    st.mode,
                  );
                };

                const endDrag = (ev: React.PointerEvent<HTMLElement>) => {
                  const st = overlayDragRef.current;
                  if (!st || st.overlayId !== ov.id) return;
                  ev.stopPropagation();
                  overlayDragRef.current = null;
                };

                return (
                  <div
                    key={ov.id}
                    data-testid={`overlay-bar-${ov.id}`}
                    style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                    onPointerDown={(e) => beginDrag(e, 'move')}
                    onPointerMove={moveDrag}
                    onPointerUp={endDrag}
                    onPointerCancel={endDrag}
                    title={`${ov.imageFilename} (${ov.startSec.toFixed(1)}s – ${ov.endSec.toFixed(1)}s) — drag to move or drag edges to resize`}
                    className={`group absolute top-1 bottom-1 flex cursor-grab items-center justify-between overflow-hidden rounded border px-1.5 text-[10px] font-medium select-none active:cursor-grabbing ${
                      isSelected
                        ? 'border-[#fbbf24] bg-[#78350f]/90 text-[#fef3c7] ring-1 ring-[#fbbf24]'
                        : 'border-[#f59e0b]/60 bg-[#451a03]/80 text-[#fde68a] hover:border-[#fbbf24]'
                    }`}
                  >
                    <span
                      role="separator"
                      aria-label={`Resize start of ${ov.imageFilename}`}
                      onPointerDown={(e) => beginDrag(e, 'resize-start')}
                      onPointerMove={moveDrag}
                      onPointerUp={endDrag}
                      onPointerCancel={endDrag}
                      className="absolute inset-y-0 left-0 w-2 cursor-ew-resize bg-[#f59e0b]/40 hover:bg-[#fbbf24]"
                    />
                    <span className="mono-num truncate pl-1.5">
                      {ov.imageFilename} ({(ov.endSec - ov.startSec).toFixed(1)}s)
                    </span>
                    {onDeleteOverlay && widthPct > 8 && (
                      <button
                        type="button"
                        aria-label={`Delete overlay ${ov.imageFilename}`}
                        onPointerDown={(e) => e.stopPropagation()}
                        onClick={(e) => {
                          e.stopPropagation();
                          onDeleteOverlay(take.id, ov.id);
                        }}
                        className="z-10 mr-1.5 hidden rounded p-0.5 text-[#fecdd3] hover:bg-black/40 group-hover:inline-flex"
                      >
                        <Trash2 className="h-2.5 w-2.5" aria-hidden="true" />
                      </button>
                    )}
                    <span
                      role="separator"
                      aria-label={`Resize end of ${ov.imageFilename}`}
                      onPointerDown={(e) => beginDrag(e, 'resize-end')}
                      onPointerMove={moveDrag}
                      onPointerUp={endDrag}
                      onPointerCancel={endDrag}
                      className="absolute inset-y-0 right-0 w-2 cursor-ew-resize bg-[#f59e0b]/40 hover:bg-[#fbbf24]"
                    />
                  </div>
                );
              })}
            </div>
          )}

          {/* Waveform Canvas */}
          <div ref={containerRef} className="relative w-full select-none bg-[#0e1116]">
            <canvas
              ref={canvasRef}
              data-testid="waveform-canvas"
              tabIndex={0}
              aria-label="Waveform timeline scrubber"
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerLeave={handlePointerLeave}
              onPointerUp={handlePointerUp}
              onDoubleClick={handleDoubleClick}
              onWheel={handleWheel}
              className={`block w-full touch-pan-y ${hoveredMarkerId ? 'cursor-grab' : 'cursor-pointer'}`}
            />

            {(hoveredMarker || hoveredSegment) && (
              <div className="pointer-events-none absolute top-1.5 right-2 rounded bg-[#0b0d10]/85 px-2 py-0.5 text-[10px] font-medium text-[#cbd5e1] ring-1 ring-white/10">
                {hoveredMarker
                  ? `Marker ${formatTimecode(hoveredMarker.time, true)} · M remove · Drag`
                  : hoveredSegment
                    ? `${hoveredSegment.excluded ? 'Cut' : 'Kept'} · X ${hoveredSegment.excluded ? 'keep' : 'cut'}`
                    : null}
              </div>
            )}
          </div>

          {/* Concise 1-line Legend & Zoom Pan */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#262c36] bg-[#12151a] px-3 py-1 text-[11px] text-[#9aa7b8]">
            <div className="flex flex-wrap items-center gap-3">
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2 w-2 rounded-sm bg-[#14b8a6]" aria-hidden="true" />
                Kept ({keptIntervals.length})
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2 w-2 rounded-sm bg-[#e11d48]/75" aria-hidden="true" />
                Cut
              </span>
              <span className="hidden text-[#6e7b8e] sm:inline">
                M Marker · X Cut/Keep hovered · Space Play · {trimApplied ? 'Trimmed View' : 'Full View'}
              </span>
            </div>

            {zoom > 1 && duration > 0 && (
              <div className="flex items-center gap-2">
                <label htmlFor="waveform-pan" className="text-[11px] text-[#9aa7b8]">
                  Pan
                </label>
                <input
                  id="waveform-pan"
                  type="range"
                  min={0}
                  max={Math.max(0.01, duration - visibleDuration)}
                  step={0.05}
                  value={clampedViewStart}
                  onChange={(e) => setViewStart(Number(e.target.value))}
                  style={
                    {
                      '--control-value': clampedViewStart,
                      '--attr-min': 0,
                      '--attr-max': Math.max(0.01, duration - visibleDuration),
                    } as React.CSSProperties
                  }
                  className="studio-range !w-36"
                />
              </div>
            )}
          </div>
        </>
      )}
    </section>
  );
}
