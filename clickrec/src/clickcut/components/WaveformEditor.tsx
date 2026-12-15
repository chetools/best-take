import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Crosshair,
  Plus,
  RotateCcw,
  Trash2,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { computeKeptIntervals, formatTimecode } from '../core/timeline';
import { WAVEFORM_PEAKS_PER_SEC } from '../dsp/clickerDetector';
import { Marker, ProjectSettings, Take } from '../types/project';

interface WaveformEditorProps {
  take: Take | null;
  currentTime: number;
  selectedMarkerId: string | null;
  trimApplied: boolean;
  settings: ProjectSettings;
  onSeek: (timeSec: number) => void;
  onSelectMarker: (markerId: string | null) => void;
  onAddMarker: (takeId: string, timeSec: number) => void;
  onMoveMarker: (takeId: string, markerId: string, timeSec: number) => void;
  onDeleteMarker: (takeId: string, markerId: string) => void;
  onResetAutoMarkers: (takeId: string) => void;
  onToggleSegment: (takeId: string, segmentId: string) => void;
  onChangeSensitivity: (takeId: string, sensitivity: number) => void;
  onCalibrateSlice: (take: Take, startSec: number, endSec: number) => void;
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
  trimApplied,
  settings,
  onSeek,
  onSelectMarker,
  onAddMarker,
  onMoveMarker,
  onDeleteMarker,
  onResetAutoMarkers,
  onToggleSegment,
  onChangeSensitivity,
  onCalibrateSlice,
}: WaveformEditorProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const [canvasWidth, setCanvasWidth] = useState(800);
  const [zoom, setZoom] = useState(1);
  const [viewStart, setViewStart] = useState(0);
  const [sampleMode, setSampleMode] = useState(false);
  const [sampleDrag, setSampleDrag] = useState<{ startSec: number; endSec: number } | null>(null);

  const dragStateRef = useRef<
    | { kind: 'none' }
    | { kind: 'scrub' }
    | { kind: 'marker'; markerId: string }
    | { kind: 'sample'; anchorSec: number }
  >({ kind: 'none' });

  const duration = take?.duration ?? 0;
  const visibleDuration = duration > 0 ? duration / zoom : 1;
  const clampedViewStart =
    duration > 0 ? Math.max(0, Math.min(duration - visibleDuration, viewStart)) : 0;
  const viewEnd = clampedViewStart + visibleDuration;

  // Reset zoom/pan when switching takes
  useEffect(() => {
    setZoom(1);
    setViewStart(0);
    setSampleMode(false);
    setSampleDrag(null);
  }, [take?.id]);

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
    const height = 148;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.max(1, Math.floor(canvasWidth * dpr));
    canvas.height = Math.floor(height * dpr);
    canvas.style.width = `${canvasWidth}px`;
    canvas.style.height = `${height}px`;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const rulerH = 24;
    const bodyTop = rulerH;
    const bodyH = height - rulerH;
    const midY = bodyTop + bodyH * 0.5;

    // Background
    ctx.fillStyle = '#0e1116';
    ctx.fillRect(0, 0, canvasWidth, height);

    // Ruler strip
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
      ctx.fillText('Select or drop an OBS take to inspect its clicker waveform', 16, midY + 4);
      return;
    }

    // 1. Segment background tints & diagonal hatch for excluded regions
    for (const seg of take.segments) {
      if (seg.end < clampedViewStart || seg.start > viewEnd) continue;
      const x1 = Math.max(0, timeToX(seg.start));
      const x2 = Math.min(canvasWidth, timeToX(seg.end));
      const w = x2 - x1;
      if (w <= 0) continue;

      if (seg.excluded) {
        ctx.fillStyle = 'rgba(225, 29, 72, 0.14)';
        ctx.fillRect(x1, bodyTop, w, bodyH);
        ctx.save();
        ctx.beginPath();
        ctx.rect(x1, bodyTop, w, bodyH);
        ctx.clip();
        ctx.strokeStyle = 'rgba(225, 29, 72, 0.22)';
        ctx.lineWidth = 1;
        for (let hx = x1 - bodyH; hx < x2 + bodyH; hx += 12) {
          ctx.beginPath();
          ctx.moveTo(hx, bodyTop + bodyH);
          ctx.lineTo(hx + bodyH, bodyTop);
          ctx.stroke();
        }
        ctx.restore();
      } else {
        ctx.fillStyle = 'rgba(20, 184, 166, 0.06)';
        ctx.fillRect(x1, bodyTop, w, bodyH);
      }
    }

    // 2. Highlight click padding shave margins inside kept segments
    for (let i = 0; i < take.segments.length; i++) {
      const seg = take.segments[i];
      if (seg.excluded) continue;
      const keptMatch = keptIntervals.find((iv) => iv.segmentId === seg.id);
      if (!keptMatch) {
        // Entire kept segment shaved by padding
        const sx1 = Math.max(0, timeToX(seg.start));
        const sx2 = Math.min(canvasWidth, timeToX(seg.end));
        if (sx2 > sx1) {
          ctx.fillStyle = 'rgba(245, 158, 11, 0.16)';
          ctx.fillRect(sx1, bodyTop, sx2 - sx1, bodyH);
        }
        continue;
      }
      if (keptMatch.start > seg.start + 0.001) {
        const px1 = Math.max(0, timeToX(seg.start));
        const px2 = Math.min(canvasWidth, timeToX(keptMatch.start));
        if (px2 > px1) {
          ctx.fillStyle = 'rgba(245, 158, 11, 0.18)';
          ctx.fillRect(px1, bodyTop, px2 - px1, bodyH);
        }
      }
      if (keptMatch.end < seg.end - 0.001) {
        const px1 = Math.max(0, timeToX(keptMatch.end));
        const px2 = Math.min(canvasWidth, timeToX(seg.end));
        if (px2 > px1) {
          ctx.fillStyle = 'rgba(245, 158, 11, 0.18)';
          ctx.fillRect(px1, bodyTop, px2 - px1, bodyH);
        }
      }
    }

    // Center hairline
    ctx.strokeStyle = '#202630';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, midY);
    ctx.lineTo(canvasWidth, midY);
    ctx.stroke();

    // 3. Draw downsampled waveform peaks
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

    // 4. Time Ruler Ticks
    const tickStep = chooseTickStep(visibleDuration);
    const firstTick = Math.ceil(clampedViewStart / tickStep) * tickStep;
    ctx.fillStyle = '#9aa7b8';
    ctx.font = '500 10px ui-monospace, SFMono-Regular, Menlo, monospace';
    for (let t = firstTick; t <= viewEnd + 1e-6; t += tickStep) {
      const x = Math.round(timeToX(t)) + 0.5;
      ctx.strokeStyle = '#333c4a';
      ctx.beginPath();
      ctx.moveTo(x, rulerH - 6);
      ctx.lineTo(x, rulerH);
      ctx.stroke();
      ctx.fillText(formatTimecode(t, tickStep < 1), x + 3, 14);
    }

    // 5. Clicker Marker Pins
    for (const marker of take.markers) {
      if (marker.time < clampedViewStart || marker.time > viewEnd) continue;
      const x = timeToX(marker.time);
      const isSelected = marker.id === selectedMarkerId;
      const color = marker.source === 'manual' ? '#fef08a' : '#f59e0b';

      ctx.strokeStyle = isSelected ? '#ffffff' : color;
      ctx.lineWidth = isSelected ? 2 : 1.5;
      ctx.beginPath();
      ctx.moveTo(x, bodyTop);
      ctx.lineTo(x, height);
      ctx.stroke();

      // Top diamond flag
      ctx.fillStyle = isSelected ? '#ffffff' : color;
      ctx.beginPath();
      ctx.moveTo(x, bodyTop + 1);
      ctx.lineTo(x + 6, bodyTop + 8);
      ctx.lineTo(x, bodyTop + 15);
      ctx.lineTo(x - 6, bodyTop + 8);
      ctx.closePath();
      ctx.fill();
    }

    // 6. Sample-a-Click Selection Highlight
    if (sampleDrag) {
      const sx1 = timeToX(Math.min(sampleDrag.startSec, sampleDrag.endSec));
      const sx2 = timeToX(Math.max(sampleDrag.startSec, sampleDrag.endSec));
      ctx.fillStyle = 'rgba(245, 158, 11, 0.25)';
      ctx.fillRect(sx1, bodyTop, Math.max(2, sx2 - sx1), bodyH);
      ctx.strokeStyle = '#f59e0b';
      ctx.lineWidth = 1.5;
      ctx.strokeRect(sx1, bodyTop, Math.max(2, sx2 - sx1), bodyH);
    }

    // 7. Playhead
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
    currentTime,
    sampleDrag,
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
    const x = getLocalX(e);
    const t = xToTime(x);
    e.currentTarget.setPointerCapture(e.pointerId);

    if (sampleMode) {
      dragStateRef.current = { kind: 'sample', anchorSec: t };
      setSampleDrag({ startSec: t, endSec: t });
      return;
    }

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
    if (drag.kind === 'none') return;

    if (drag.kind === 'scrub') {
      onSeek(t);
    } else if (drag.kind === 'marker') {
      onMoveMarker(take.id, drag.markerId, t);
    } else if (drag.kind === 'sample') {
      setSampleDrag({ startSec: drag.anchorSec, endSec: t });
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const drag = dragStateRef.current;
    dragStateRef.current = { kind: 'none' };
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }

    if (drag.kind === 'sample' && take && sampleDrag) {
      const a = Math.min(sampleDrag.startSec, sampleDrag.endSec);
      const b = Math.max(sampleDrag.startSec, sampleDrag.endSec);
      const startSec = b - a < 0.08 ? Math.max(0, a - 0.15) : a;
      const endSec = b - a < 0.08 ? Math.min(duration, a + 0.15) : Math.min(duration, a + Math.min(1.5, b - a));
      setSampleDrag(null);
      setSampleMode(false);
      onCalibrateSlice(take, startSec, endSec);
    }
  };

  const handleDoubleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!take || duration <= 0 || sampleMode) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const t = xToTime(e.clientX - rect.left);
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

  const selectedMarker = take?.markers.find((m) => m.id === selectedMarkerId) ?? null;

  return (
    <section
      aria-label="Waveform and clicker marker editor"
      className="flex flex-col overflow-hidden rounded-xl border border-[#262c36] bg-[#12151a]"
    >
      {/* Editor Controls Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#262c36] bg-[#151920] px-3.5 py-2">
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-2">
            <label
              htmlFor="sensitivity-slider"
              className="text-xs font-medium text-[#9aa7b8]"
            >
              Sensitivity
            </label>
            <input
              id="sensitivity-slider"
              type="range"
              min={0}
              max={1}
              step={0.01}
              disabled={!take || take.scanStatus !== 'ready'}
              value={take?.sensitivity ?? 0.55}
              onChange={(e) => take && onChangeSensitivity(take.id, Number(e.target.value))}
              style={
                {
                  '--control-value': take?.sensitivity ?? 0.55,
                  '--attr-min': 0,
                  '--attr-max': 1,
                } as React.CSSProperties
              }
              className="studio-range !w-28"
            />
            <span className="mono-num w-9 text-xs text-[#eef2f6]">
              {Math.round((take?.sensitivity ?? 0.55) * 100)}%
            </span>
          </div>

          <div className="flex items-center gap-1 border-l border-[#262c36] pl-3">
            <button
              type="button"
              disabled={!take}
              onClick={() => applyZoomFactor(0.7)}
              aria-label="Zoom out waveform"
              className="inline-flex min-h-7 min-w-7 items-center justify-center rounded border border-[#262c36] bg-[#181c23] text-[#cbd5e1] hover:border-[#3b4556] disabled:opacity-40"
            >
              <ZoomOut className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
            <span className="mono-num min-w-10 text-center text-[11px] text-[#9aa7b8]">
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
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            disabled={!take || take.duration <= 0}
            onClick={() => take && onAddMarker(take.id, currentTime)}
            className="inline-flex min-h-7 items-center gap-1 rounded-md border border-[#2d3542] bg-[#181c23] px-2.5 text-xs font-medium text-[#eef2f6] hover:border-[#f59e0b]/70 disabled:opacity-40"
          >
            <Plus className="h-3.5 w-3.5 text-[#f59e0b]" aria-hidden="true" />
            <span>Add Marker (M)</span>
          </button>

          {selectedMarker && take && (
            <button
              type="button"
              onClick={() => onDeleteMarker(take.id, selectedMarker.id)}
              className="inline-flex min-h-7 items-center gap-1 rounded-md border border-[#881337] bg-[#4c0519]/70 px-2.5 text-xs font-medium text-[#fecdd3] hover:bg-[#4c0519]"
            >
              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Delete Pin ({formatTimecode(selectedMarker.time)})</span>
            </button>
          )}

          <button
            type="button"
            disabled={!take || !take.envelope}
            onClick={() => take && onResetAutoMarkers(take.id)}
            title="Recompute automatic click markers and reset manual segment overrides"
            className="inline-flex min-h-7 items-center gap-1 rounded-md border border-[#2d3542] bg-[#181c23] px-2.5 text-xs text-[#9aa7b8] hover:text-[#eef2f6] disabled:opacity-40"
          >
            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Reset Auto</span>
          </button>

          <button
            type="button"
            disabled={!take || take.scanStatus !== 'ready'}
            aria-pressed={sampleMode}
            onClick={() => setSampleMode((s) => !s)}
            className={`inline-flex min-h-7 items-center gap-1 rounded-md border px-2.5 text-xs font-medium transition-colors disabled:opacity-40 ${
              sampleMode
                ? 'border-[#f59e0b] bg-[#78350f]/50 text-[#fef3c7]'
                : 'border-[#2d3542] bg-[#181c23] text-[#cbd5e1] hover:border-[#f59e0b]/60'
            }`}
          >
            <Crosshair className="h-3.5 w-3.5 text-[#f59e0b]" aria-hidden="true" />
            <span>{sampleMode ? 'Drag over a click…' : 'Sample a Click'}</span>
          </button>
        </div>
      </div>

      {/* Clickable Segment Toggle Strip aligned to waveform viewport */}
      {take && duration > 0 && (
        <div
          aria-label="Segment keep/cut toggles"
          className="relative h-7 w-full border-b border-[#262c36] bg-[#101318]"
        >
          {take.segments.map((seg) => {
            if (seg.end < clampedViewStart || seg.start > viewEnd) return null;
            const leftPct = Math.max(0, ((seg.start - clampedViewStart) / visibleDuration) * 100);
            const rightPct = Math.min(100, ((seg.end - clampedViewStart) / visibleDuration) * 100);
            const widthPct = rightPct - leftPct;
            if (widthPct <= 0.2) return null;

            const label =
              seg.role === 'bookend-start'
                ? 'Start'
                : seg.role === 'bookend-end'
                  ? 'End'
                  : 'Clip';

            return (
              <button
                key={seg.id}
                type="button"
                aria-pressed={!seg.excluded}
                onClick={() => onToggleSegment(take.id, seg.id)}
                title={`${seg.excluded ? 'Cut' : 'Kept'} (${formatTimecode(seg.start)} – ${formatTimecode(seg.end)}) — click to toggle`}
                style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                className={`absolute top-0.5 bottom-0.5 flex items-center justify-center overflow-hidden border-r border-[#0b0d10] px-1 text-[10px] font-semibold uppercase tracking-wide transition-colors ${
                  seg.excluded
                    ? 'bg-[#4c0519]/85 text-[#fda4af] hover:bg-[#881337]/75'
                    : 'bg-[#0f3a37]/85 text-[#5eead4] hover:bg-[#115e59]'
                }`}
              >
                <span className="truncate">
                  {widthPct > 6 ? `${label}: ${seg.excluded ? 'CUT' : 'KEEP'}` : seg.excluded ? '×' : '✓'}
                </span>
              </button>
            );
          })}
        </div>
      )}

      {/* Waveform Canvas */}
      <div ref={containerRef} className="relative w-full select-none bg-[#0e1116]">
        <canvas
          ref={canvasRef}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onDoubleClick={handleDoubleClick}
          onWheel={handleWheel}
          className={`block w-full touch-pan-y ${
            sampleMode ? 'cursor-crosshair' : 'cursor-pointer'
          }`}
        />
      </div>

      {/* Pan bar when zoomed in + subtle legend */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[#262c36] bg-[#12151a] px-3.5 py-1.5 text-[11px] text-[#9aa7b8]">
        <div className="flex flex-wrap items-center gap-3">
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-sm bg-[#14b8a6]" aria-hidden="true" />
            Kept ({keptIntervals.length} regions)
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-sm bg-[#e11d48]/70" aria-hidden="true" />
            Excluded
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-sm bg-[#f59e0b]" aria-hidden="true" />
            Click Marker / Shave Margin ({settings.paddingMode})
          </span>
          <span className="hidden text-[#6e7b8e] sm:inline">
            Double-click to place marker · Drag pin to adjust · {trimApplied ? 'Trimmed Preview ON' : 'Full Take View'}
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
    </section>
  );
}
