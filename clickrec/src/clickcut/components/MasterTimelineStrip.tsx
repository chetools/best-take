import { useMemo, useRef } from 'react';
import {
  formatTimecode,
  MasterTimeline,
  masterTimeToTakeTime,
  takeTimeToMasterTime,
} from '../core/timeline';
import { Take } from '../types/project';

export interface HoveredSegmentTarget {
  takeId: string;
  segmentId: string;
}

interface MasterTimelineStripProps {
  takes: Take[];
  activeTakeId: string | null;
  currentTime: number;
  trimApplied: boolean;
  timeline: MasterTimeline;
  onScrubMaster: (takeId: string, sourceTime: number) => void;
  onHoverSegment?: (target: HoveredSegmentTarget | null) => void;
}

export function MasterTimelineStrip({
  takes,
  activeTakeId,
  currentTime,
  trimApplied,
  timeline,
  onScrubMaster,
  onHoverSegment,
}: MasterTimelineStripProps) {
  const barRef = useRef<HTMLDivElement | null>(null);
  const scrubbingRef = useRef(false);

  const takeGroups = useMemo(() => {
    const groups: Array<{
      takeId: string;
      filename: string;
      masterStart: number;
      masterEnd: number;
      slices: typeof timeline.slices;
    }> = [];

    for (const s of timeline.slices) {
      const last = groups[groups.length - 1];
      if (last && last.takeId === s.takeId) {
        last.masterEnd = s.masterEnd;
        last.slices.push(s);
      } else {
        const take = takes.find((t) => t.id === s.takeId);
        groups.push({
          takeId: s.takeId,
          filename: take?.filename ?? 'Take',
          masterStart: s.masterStart,
          masterEnd: s.masterEnd,
          slices: [s],
        });
      }
    }
    return groups;
  }, [timeline, takes]);

  const masterPlayhead = useMemo(() => {
    if (!activeTakeId || timeline.totalDuration <= 0) return 0;
    return takeTimeToMasterTime(timeline, activeTakeId, currentTime) ?? 0;
  }, [activeTakeId, currentTime, timeline]);

  const handleScrubClientX = (clientX: number) => {
    const bar = barRef.current;
    if (!bar || timeline.totalDuration <= 0) return;
    const rect = bar.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
    const targetMaster = frac * timeline.totalDuration;
    const hit = masterTimeToTakeTime(timeline, targetMaster);
    if (hit) {
      onScrubMaster(hit.takeId, hit.sourceTime);
    }
  };

  return (
    <section
      aria-label="Stitched master timeline"
      className="shrink-0 rounded-xl border border-[#262c36] bg-[#12151a] px-3 py-1.5"
    >
      <div className="mb-1 flex flex-wrap items-center justify-between gap-2 text-[11px]">
        <div className="flex items-center gap-2">
          <span className="font-semibold uppercase tracking-wider text-[#9aa7b8]">
            Master Timeline
          </span>
          <span className="rounded bg-[#1b2029] px-1.5 py-0.5 text-[10px] text-[#cbd5e1]">
            {trimApplied ? 'Trimmed Output' : 'Full Sequence'}
          </span>
        </div>
        <div className="mono-num text-[#9aa7b8]">
          Kept:{' '}
          <strong className="text-[#2dd4bf]">
            {formatTimecode(timeline.keptDuration)}
          </strong>{' '}
          / {formatTimecode(timeline.rawDuration)}
        </div>
      </div>

      <div
        ref={barRef}
        onPointerDown={(e) => {
          scrubbingRef.current = true;
          e.currentTarget.setPointerCapture(e.pointerId);
          handleScrubClientX(e.clientX);
        }}
        onPointerMove={(e) => {
          if (scrubbingRef.current) {
            handleScrubClientX(e.clientX);
          }
        }}
        onPointerUp={(e) => {
          scrubbingRef.current = false;
          if (e.currentTarget.hasPointerCapture(e.pointerId)) {
            e.currentTarget.releasePointerCapture(e.pointerId);
          }
        }}
        onPointerCancel={(e) => {
          scrubbingRef.current = false;
          if (e.currentTarget.hasPointerCapture(e.pointerId)) {
            e.currentTarget.releasePointerCapture(e.pointerId);
          }
        }}
        onPointerLeave={() => onHoverSegment?.(null)}
        role="slider"
        aria-label="Master timeline scrubber"
        aria-valuemin={0}
        aria-valuemax={Number(timeline.totalDuration.toFixed(2))}
        aria-valuenow={Number(masterPlayhead.toFixed(2))}
        tabIndex={0}
        onKeyDown={(e) => {
          if (timeline.totalDuration <= 0) return;
          const step = e.shiftKey ? 2 : 0.25;
          if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
            e.preventDefault();
            const delta = e.key === 'ArrowLeft' ? -step : step;
            const nextMaster = Math.max(
              0,
              Math.min(timeline.totalDuration, masterPlayhead + delta),
            );
            const mapped = masterTimeToTakeTime(timeline, nextMaster);
            if (mapped) {
              onScrubMaster(mapped.takeId, mapped.sourceTime);
            }
          }
        }}
        className="relative h-7 w-full cursor-pointer select-none overflow-hidden rounded-lg border border-[#262c36] bg-[#0b0d10]"
      >
        {timeline.totalDuration <= 0 ? (
          <div className="flex h-full items-center justify-center text-[11px] text-[#6e7b8e]">
            {takes.length > 0 ? 'No kept segments remaining' : 'Master timeline empty'}
          </div>
        ) : (
          <>
            {timeline.slices.map((slice, idx) => {
              const left = (slice.masterStart / timeline.totalDuration) * 100;
              const width =
                ((slice.masterEnd - slice.masterStart) / timeline.totalDuration) * 100;
              const isActive = slice.takeId === activeTakeId;
              return (
                <div
                  key={`${slice.takeId}-${idx}`}
                  style={{ left: `${left}%`, width: `${width}%` }}
                  onPointerEnter={() => {
                    if (slice.segmentId) {
                      onHoverSegment?.({ takeId: slice.takeId, segmentId: slice.segmentId });
                    }
                  }}
                  onPointerLeave={() => {
                    if (slice.segmentId) {
                      onHoverSegment?.(null);
                    }
                  }}
                  title={
                    slice.segmentId
                      ? `${slice.excluded ? 'Cut' : 'Kept'} — press X to toggle`
                      : undefined
                  }
                  className={`absolute top-0 bottom-0 border-r border-[#0b0d10]/70 transition-[filter] hover:brightness-125 ${
                    slice.excluded
                      ? 'bg-[#4c0519]/65'
                      : isActive
                        ? 'bg-[#14b8a6]/35'
                        : 'bg-[#0f3a37]/75'
                  }`}
                />
              );
            })}

            {takeGroups.map((grp, gIdx) => {
              const left = (grp.masterStart / timeline.totalDuration) * 100;
              const width =
                ((grp.masterEnd - grp.masterStart) / timeline.totalDuration) * 100;
              const isActive = grp.takeId === activeTakeId;
              return (
                <div
                  key={`${grp.takeId}-${gIdx}`}
                  style={{ left: `${left}%`, width: `${width}%` }}
                  className={`pointer-events-none absolute top-0 bottom-0 flex items-center border-r-2 border-[#0b0d10] px-2 text-[11px] font-medium ${
                    isActive ? 'text-[#fef3c7]' : 'text-[#cbd5e1]'
                  }`}
                >
                  <span className="truncate drop-shadow">
                    {width > 7 ? `#${gIdx + 1} ${grp.filename}` : `#${gIdx + 1}`}
                  </span>
                </div>
              );
            })}

            <div
              aria-hidden="true"
              style={{
                transform: `translate3d(${Math.min(100, Math.max(0, (masterPlayhead / timeline.totalDuration) * 100))}%, 0, 0)`,
              }}
              className="pointer-events-none absolute inset-0 will-change-transform"
            >
              <div className="h-full w-0.5 bg-[#f59e0b]" />
            </div>
          </>
        )}
      </div>
    </section>
  );
}
