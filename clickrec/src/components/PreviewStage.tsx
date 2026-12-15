import { useRef, type PointerEvent as ReactPointerEvent, type RefCallback } from 'react';
import type { NormalizedRect, PipLayoutState, PipPreset } from '../types/clickrec';
import { applyPipDragResize, hitTestPipBox } from '../layout/pipLayout';
import type { PipHitTarget } from '../types/clickrec';

export interface PreviewStageProps {
  canvasRef: RefCallback<HTMLCanvasElement>;
  layout: PipLayoutState;
  onPresetChange: (preset: PipPreset) => void;
  onFreeformToggle: (enabled: boolean) => void;
  onRectChange: (rect: NormalizedRect) => void;
  onRectCommit: (rect: NormalizedRect) => void;
}

const PRESETS: Array<{ preset: PipPreset; label: string; testId: string }> = [
  { preset: 'bottom-right', label: '1/3 Bottom-Right', testId: 'preset-bottom-right' },
  { preset: 'swap', label: 'Swap', testId: 'preset-swap' },
  { preset: 'main-only', label: 'Main Only', testId: 'preset-main-only' },
  { preset: 'side-by-side', label: 'Side-by-Side', testId: 'preset-side-by-side' },
];

interface DragState {
  target: PipHitTarget;
  startNx: number;
  startNy: number;
  startRect: NormalizedRect;
  lastRect: NormalizedRect;
}

export function PreviewStage({
  canvasRef,
  layout,
  onPresetChange,
  onFreeformToggle,
  onRectChange,
  onRectCommit,
}: PreviewStageProps) {
  const dragRef = useRef<DragState | null>(null);

  const normalizedFromEvent = (
    event: ReactPointerEvent<HTMLCanvasElement>,
  ): { nx: number; ny: number } => {
    const bounds = event.currentTarget.getBoundingClientRect();
    const nx = bounds.width > 0 ? (event.clientX - bounds.left) / bounds.width : 0;
    const ny = bounds.height > 0 ? (event.clientY - bounds.top) / bounds.height : 0;
    return { nx, ny };
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!layout.freeformEnabled) return;
    const { nx, ny } = normalizedFromEvent(event);
    const target = hitTestPipBox(nx, ny, layout.freeformRect);
    if (target === 'none') return;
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
    onRectCommit(drag.lastRect);
  };

  const rect = layout.freeformRect;

  return (
    <section aria-label="Preview" className="flex flex-col gap-3">
      <div className="relative overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-black">
        <canvas
          ref={canvasRef}
          data-testid="compositor-canvas"
          role="img"
          aria-label="PiP preview canvas"
          className="pip-draggable block h-auto w-full"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
        />
        {layout.freeformEnabled && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute border-2 border-dashed border-[var(--accent-amber)]"
            style={{
              left: `${rect.x * 100}%`,
              top: `${rect.y * 100}%`,
              width: `${rect.w * 100}%`,
              height: `${rect.h * 100}%`,
            }}
          />
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {PRESETS.map(({ preset, label, testId }) => (
          <button
            key={preset}
            type="button"
            data-testid={testId}
            aria-pressed={layout.preset === preset}
            onClick={() => onPresetChange(preset)}
            className={`rounded-lg px-3 py-2 text-sm font-medium ${
              layout.preset === preset
                ? 'bg-[var(--accent-amber)] text-black'
                : 'bg-[var(--bg-elevated)] text-[var(--text-primary)]'
            }`}
          >
            {label}
          </button>
        ))}
        <button
          type="button"
          role="switch"
          aria-checked={layout.freeformEnabled}
          data-testid="freeform-toggle"
          onClick={() => onFreeformToggle(!layout.freeformEnabled)}
          className={`ml-auto rounded-lg px-3 py-2 text-sm font-medium ${
            layout.freeformEnabled
              ? 'bg-[var(--accent-teal)] text-black'
              : 'bg-[var(--bg-elevated)] text-[var(--text-primary)]'
          }`}
        >
          Freeform
        </button>
      </div>
      {layout.freeformEnabled && (
        <p className="text-xs text-[var(--text-muted)]">
          Drag the PiP box on the preview to move it, or drag a corner to resize it. The
          position is saved automatically.
        </p>
      )}
    </section>
  );
}
