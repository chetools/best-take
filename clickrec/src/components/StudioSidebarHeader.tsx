import { useId, useRef } from 'react';
import { Clapperboard, HelpCircle, Scissors, Video } from 'lucide-react';
import type { RecordingPhase } from '../types/clickrec';
import HomeworkGuidance from './HomeworkGuidance';

export interface StudioSidebarHeaderProps {
  mode: 'record' | 'cutexport';
  onModeChange: (mode: 'record' | 'cutexport') => void;
  takeCount: number;
  recordingPhase: RecordingPhase;
  variant: 'sidebar' | 'mobile';
}

export function StudioSidebarHeader({
  mode,
  onModeChange,
  takeCount,
  recordingPhase,
  variant,
}: StudioSidebarHeaderProps) {
  const helpId = useId();
  const helpRef = useRef<HTMLDivElement>(null);
  const lockedByRec = recordingPhase !== 'idle';

  const anchorName =
    variant === 'sidebar' ? '--besttake-sidebar-help' : '--besttake-mobile-help';

  return (
    <div
      className={
        variant === 'sidebar'
          ? 'hidden shrink-0 flex-col gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)]/50 px-3 py-2.5 lg:flex'
          : 'flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3 py-2 lg:hidden'
      }
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-[var(--accent)]/40 bg-[var(--accent)]/15 text-[var(--accent)]">
            <Clapperboard className="h-3.5 w-3.5" aria-hidden="true" />
          </div>
          <span className="text-sm font-bold tracking-tight text-[var(--text-primary)]">
            BestTake Record
          </span>
        </div>

        <button
          type="button"
          popoverTarget={helpId}
          aria-label="Homework folders and markers help"
          title="How folders and markers work"
          style={{ anchorName } as React.CSSProperties}
          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
        >
          <HelpCircle className="h-3.5 w-3.5" aria-hidden="true" />
        </button>

        <div
          ref={helpRef}
          id={helpId}
          popover="auto"
          data-anchor-name={anchorName}
          className="studio-popover studio-popover-anchored max-h-[80vh] w-[min(92vw,30rem)] overflow-y-auto p-4 text-left text-xs text-[var(--text-secondary)] shadow-2xl"
        >
          <div className="mb-2 flex items-center justify-between border-b border-[var(--border-subtle)] pb-2">
            <h3 className="m-0 text-sm font-semibold text-[var(--text-primary)]">
              Homework folders and markers
            </h3>
            <button
              type="button"
              onClick={() => helpRef.current?.hidePopover()}
              className="rounded px-1.5 py-0.5 text-xs text-[var(--text-muted)] hover:bg-white/10 hover:text-[var(--text-primary)]"
            >
              Close
            </button>
          </div>
          <div className="space-y-2.5 leading-relaxed">
            <HomeworkGuidance />
          </div>
        </div>
      </div>

      {/* Unified Mode Switcher */}
      <div
        role="tablist"
        aria-label="Studio workspace mode"
        className="grid grid-cols-2 gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/80 p-1"
      >
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'record'}
          data-testid={variant === 'sidebar' ? 'mode-tab-record' : 'mobile-mode-tab-record'}
          disabled={lockedByRec && mode !== 'record'}
          onClick={() => onModeChange('record')}
          className={`inline-flex items-center justify-center gap-1.5 rounded-lg py-1.5 text-xs font-semibold transition disabled:cursor-not-allowed disabled:opacity-45 ${
            mode === 'record'
              ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-sm ring-1 ring-[var(--border-strong)]'
              : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
          }`}
        >
          <Video className="h-3.5 w-3.5 text-[var(--rec-red)]" aria-hidden="true" />
          <span>Record</span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={mode === 'cutexport'}
          data-testid={variant === 'sidebar' ? 'mode-tab-edit' : 'mobile-mode-tab-edit'}
          disabled={lockedByRec}
          onClick={() => onModeChange('cutexport')}
          title={lockedByRec ? 'Stop recording before editing' : 'Cut segments & export MP4'}
          className={`inline-flex items-center justify-center gap-1.5 rounded-lg py-1.5 text-xs font-semibold transition disabled:cursor-not-allowed disabled:opacity-45 ${
            mode === 'cutexport'
              ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-sm ring-1 ring-[var(--border-strong)]'
              : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
          }`}
        >
          <Scissors className="h-3.5 w-3.5 text-[var(--accent)]" aria-hidden="true" />
          <span>Cut &amp; Export</span>
          {takeCount > 0 && (
            <span className="mono-num rounded-full bg-[var(--accent)]/20 px-1.5 text-[10px] font-bold text-[var(--accent)]">
              {takeCount}
            </span>
          )}
        </button>
      </div>
    </div>
  );
}
