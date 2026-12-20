import {
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefCallback,
} from 'react';
import { ArrowLeftRight, RotateCcw } from 'lucide-react';
import type { PipHitTarget, PipLayoutState, PipPreset, RecordingPhase } from '../types/clickrec';
import type { NormalizedRect } from '../types/clickrec';
import {
  applyPipDragResize,
  DEFAULT_PIP_RECT,
  hitTestPipBox,
} from '../layout/pipLayout';
import { formatElapsedMmSs } from './ClassroomFeedbackHud';

export interface PreviewStageProps {
  canvasRef: RefCallback<HTMLCanvasElement>;
  layout: PipLayoutState;
  recordingPhase: RecordingPhase;
  elapsedMs: number;
  onPresetChange: (preset: PipPreset) => void;
  onSwapToggle: () => void;
  onRectReset: () => void;
  onRectChange: (rect: NormalizedRect) => void;
  onRectCommit: (rect: NormalizedRect) => void;
  /** Combined recording transport rendered on the right side of the unified bottom dock. */
  transportSlot?: ReactNode;
}

const PRESETS: Array<{ preset: PipPreset; label: string; testId: string; title: string }> = [
  {
    preset: 'bottom-right',
    label: 'PiP',
    testId: 'preset-bottom-right',
    title: 'Picture-in-Picture overlay (drag or resize box on video)',
  },
  {
    preset: 'side-by-side',
    label: 'Split',
    testId: 'preset-side-by-side',
    title: 'Side-by-side split view',
  },
  {
    preset: 'main-only',
    label: 'Main Only',
    testId: 'preset-main-only',
    title: 'Full-screen primary camera only',
  },
];

interface DragSession {
  target: Exclude<PipHitTarget, 'none'>;
  startNx: number;
  startNy: number;
  startRect: NormalizedRect;
  lastRect: NormalizedRect;
}

export function PreviewStage({
  canvasRef,
  layout,
  recordingPhase,
  elapsedMs,
  onPresetChange,
  onSwapToggle,
  onRectReset,
  onRectChange,
  onRectCommit,
  transportSlot,
}: PreviewStageProps) {
  const dragRef = useRef<DragSession | null>(null);
  const [dragging, setDragging] = useState(false);

  const canDragPip = layout.preset === 'bottom-right';
  const activePreset = layout.preset === 'swap' ? 'bottom-right' : layout.preset;
  const swapped = layout.preset === 'swap' ? !Boolean(layout.swapped) : Boolean(layout.swapped);

  const pipMoved =
    Math.abs(layout.freeformRect.x - DEFAULT_PIP_RECT.x) > 0.015 ||
    Math.abs(layout.freeformRect.y - DEFAULT_PIP_RECT.y) > 0.015 ||
    Math.abs(layout.freeformRect.w - DEFAULT_PIP_RECT.w) > 0.015 ||
    Math.abs(layout.freeformRect.h - DEFAULT_PIP_RECT.h) > 0.015;

  const normalizedFromEvent = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    const bounds = event.currentTarget.getBoundingClientRect();
    const nx = bounds.width > 0 ? (event.clientX - bounds.left) / bounds.width : 0;
    const ny = bounds.height > 0 ? (event.clientY - bounds.top) / bounds.height : 0;
    return { nx, ny };
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!canDragPip) return;
    const { nx, ny } = normalizedFromEvent(event);
    const target = hitTestPipBox(nx, ny, layout.freeformRect);
    if (target === 'none') return;
    setDragging(true);
    dragRef.current = {
      target,
      startNx: nx,
      startNy: ny,
      startRect: { ...layout.freeformRect },
      lastRect: { ...layout.freeformRect },
    };
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Pointer capture is best-effort.
    }
    event.preventDefault();
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    const { nx, ny } = normalizedFromEvent(event);
    const next = applyPipDragResize(drag.startRect, drag.target, nx - drag.startNx, ny - drag.startNy);
    drag.lastRect = next;
    onRectChange(next);
  };

  const endDrag = () => {
    const drag = dragRef.current;
    if (!drag) return;
    dragRef.current = null;
    setDragging(false);
    onRectCommit(drag.lastRect);
  };

  const rect = layout.freeformRect;
  const recording = recordingPhase === 'recording';
  const paused = recordingPhase === 'paused';

  return (
    <section
      aria-label="Preview"
      className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-panel)]"
    >
      {/* Container-query viewport keeps exact 16:9 canvas + PiP drag bounds fitted inside laptop screen */}
      <div
        style={{ containerType: 'size' }}
        className="relative flex min-h-[160px] flex-1 items-center justify-center overflow-hidden bg-black p-1"
      >
        <div
          className="group relative aspect-video overflow-hidden rounded"
          style={{
            width: 'min(100cqw, calc(100cqh * 16 / 9))',
            height: 'min(100cqh, calc(100cqw * 9 / 16))',
          }}
        >
          <canvas
            ref={canvasRef}
            data-testid="compositor-canvas"
            role="img"
            aria-label="PiP preview canvas"
            className={`block h-full w-full ${canDragPip ? 'pip-draggable' : ''}`}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
          />
          {canDragPip && (
            <div
              aria-hidden="true"
              className={`pointer-events-none absolute border-2 border-dashed border-[var(--accent-amber)] transition-opacity ${
                dragging ? 'opacity-100' : 'opacity-45 group-hover:opacity-90'
              }`}
              style={{
                left: `${rect.x * 100}%`,
                top: `${rect.y * 100}%`,
                width: `${rect.w * 100}%`,
                height: `${rect.h * 100}%`,
              }}
            />
          )}
        </div>

        <div className="pointer-events-none absolute top-2 left-2 flex items-center gap-1.5">
          {recording ? (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-rose-950/90 px-2.5 py-0.5 text-[11px] font-bold tracking-wider text-rose-200 ring-1 ring-rose-500/60">
              <span className="h-2 w-2 rounded-full bg-rose-400" />
              REC {formatElapsedMmSs(elapsedMs)}
            </span>
          ) : paused ? (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-950/90 px-2.5 py-0.5 text-[11px] font-bold tracking-wider text-amber-200 ring-1 ring-amber-500/60">
              PAUSED {formatElapsedMmSs(elapsedMs)}
            </span>
          ) : (
            <span className="rounded-full border border-white/10 bg-black/75 px-2.5 py-0.5 text-[11px] font-medium text-[var(--text-secondary)]">
              Preview
            </span>
          )}
        </div>
      </div>

      {/* Unified bottom layout + recording transport dock */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-canvas)]/60 px-2.5 py-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <div
            role="group"
            aria-label="Camera layout"
            className="flex items-center gap-0.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-0.5"
          >
            {PRESETS.map(({ preset, label, testId, title }) => (
              <button
                key={preset}
                type="button"
                data-testid={testId}
                aria-pressed={activePreset === preset}
                title={title}
                onClick={() => onPresetChange(preset)}
                className={`min-h-7 rounded-md px-2.5 text-xs font-medium transition ${
                  activePreset === preset
                    ? 'bg-[var(--accent)] font-semibold text-[#090b10]'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <button
            type="button"
            data-testid="preset-swap"
            aria-pressed={swapped}
            onClick={onSwapToggle}
            title="Swap primary and secondary cameras"
            className={`inline-flex min-h-8 items-center gap-1 rounded-lg border px-2.5 text-xs font-medium transition ${
              swapped
                ? 'border-[var(--accent-teal)]/70 bg-[var(--accent-teal)] text-[#090b10]'
                : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]'
            }`}
          >
            <ArrowLeftRight className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Swap Cams</span>
          </button>

          {canDragPip && pipMoved && (
            <button
              type="button"
              onClick={onRectReset}
              title="Reset PiP box size & position"
              className="inline-flex min-h-8 items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            >
              <RotateCcw className="h-3 w-3" aria-hidden="true" />
              <span>Reset</span>
            </button>
          )}
        </div>

        {transportSlot}
      </div>
    </section>
  );
}
