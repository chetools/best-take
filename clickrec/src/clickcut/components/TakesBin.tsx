import React from 'react';
import {
  closestCenter,
  DndContext,
  DragEndEvent,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
} from '@dnd-kit/core';
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import {
  AlertTriangle,
  CheckCircle2,
  GripVertical,
  Image as ImageIcon,
  ImagePlus,
  Trash2,
} from 'lucide-react';
import {
  formatCompactRecordedAt,
  formatFullRecordedAt,
  resolveTakeRecordedTimestamp,
} from '../../combined/recordedTime';
import { computeKeptIntervals, formatTimecode } from '../core/timeline';
import {
  CompatibilityReport,
  ProjectSettings,
  SortMode,
  Take,
} from '../types/project';

interface SortableTakeRowProps {
  take: Take;
  index: number;
  isActive: boolean;
  isMismatched: boolean;
  settings: ProjectSettings;
  onSelect: () => void;
  onRemove: () => void;
  onChangeAudioTrack: (trackIndex: number) => void;
}

function SortableTakeRow({
  take,
  index,
  isActive,
  isMismatched,
  settings,
  onSelect,
  onRemove,
  onChangeAudioTrack,
}: SortableTakeRowProps) {
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: take.id });

  const style: React.CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.65 : 1,
  };

  const keptSec = computeKeptIntervals(take, settings).reduce(
    (sum, iv) => sum + (iv.end - iv.start),
    0,
  );
  const isSlide = take.kind === 'image';
  const overlayCount = take.overlays?.length ?? 0;
  const recordedTs = isSlide ? null : resolveTakeRecordedTimestamp(take);
  const recordedLabel = formatCompactRecordedAt(recordedTs);
  const recordedTitle = formatFullRecordedAt(recordedTs);

  return (
    <li
      ref={setNodeRef}
      style={style}
      data-testid={`take-row-${take.id}`}
      className={`rounded-lg border p-2 transition-colors ${
        isActive
          ? 'border-[#f59e0b]/70 bg-[#1c212b]'
          : 'border-[#262c36] bg-[#161a22] hover:border-[#374151]'
      }`}
    >
      <div className="flex items-start gap-1.5">
        <button
          type="button"
          {...attributes}
          {...listeners}
          aria-label={`Reorder take ${index + 1}: ${take.filename}`}
          className="mt-0.5 inline-flex min-h-6 min-w-6 shrink-0 cursor-grab items-center justify-center rounded text-[#6e7b8e] hover:bg-[#222732] hover:text-[#eef2f6] active:cursor-grabbing"
        >
          <GripVertical className="h-3.5 w-3.5" aria-hidden="true" />
        </button>

        <button
          type="button"
          onClick={onSelect}
          className="min-w-0 flex-1 text-left"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="flex min-w-0 items-center gap-1 truncate text-xs font-semibold text-[#eef2f6]">
              <span className="mono-num shrink-0 text-[#9aa7b8]">#{index + 1}</span>
              {isSlide && (
                <ImageIcon className="h-3 w-3 shrink-0 text-[#f59e0b]" aria-hidden="true" />
              )}
              <span className="truncate">{take.filename}</span>
            </span>
            {!isSlide && isMismatched && (
              <span
                title="Stream parameters differ from Take #1"
                className="inline-flex shrink-0 items-center gap-1 rounded bg-[#4c0519] px-1.5 py-0.5 text-[10px] font-medium text-[#fda4af]"
              >
                <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                Mismatch
              </span>
            )}
          </div>

          <div className="mono-num mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-[#9aa7b8]">
            {isSlide ? (
              <>
                <span className="rounded bg-[#451a03] px-1.5 py-0.25 text-[10px] font-semibold text-[#fde68a]">
                  Slide · {take.duration.toFixed(1)}s
                </span>
                <span>
                  Kept <strong className="text-[#2dd4bf]">{formatTimecode(keptSec)}</strong>
                </span>
              </>
            ) : (
              <>
                <span>
                  Kept <strong className="text-[#2dd4bf]">{formatTimecode(keptSec)}</strong> /{' '}
                  {formatTimecode(take.duration)}
                </span>
                {recordedLabel && recordedTs ? (
                  <time
                    dateTime={new Date(recordedTs).toISOString()}
                    title={recordedTitle ? `Recorded ${recordedTitle}` : undefined}
                    data-testid={`take-recorded-time-${take.id}`}
                    className="text-[10px] text-[#9aa7b8]"
                  >
                    {recordedLabel}
                  </time>
                ) : null}
                <span>{take.markers.length} markers</span>
                {overlayCount > 0 && (
                  <span className="rounded bg-[#451a03] px-1.5 py-0.25 text-[10px] font-semibold text-[#fde68a]">
                    {overlayCount} img
                  </span>
                )}
                {take.streamInfo.width > 0 && (
                  <span>
                    {take.streamInfo.width}×{take.streamInfo.height} ·{' '}
                    {Math.round(take.streamInfo.fps)}fps
                  </span>
                )}
              </>
            )}
          </div>
        </button>

        <button
          type="button"
          onClick={onRemove}
          aria-label={`Remove ${take.filename}`}
          className="inline-flex min-h-6 min-w-6 shrink-0 items-center justify-center rounded text-[#6e7b8e] hover:bg-[#2b1520] hover:text-[#fda4af]"
        >
          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>

      {!isSlide && take.scanStatus === 'scanning' && (
        <div className="mt-1.5">
          <div className="mb-1 flex justify-between text-[11px] text-[#9aa7b8]">
            <span>Scanning waveform…</span>
            <span className="mono-num">{Math.round(take.scanProgress * 100)}%</span>
          </div>
          <progress
            value={take.scanProgress}
            max={1}
            className="studio-progress w-full"
          />
        </div>
      )}

      {!isSlide && take.scanStatus === 'error' && (
        <p className="mt-1.5 rounded bg-[#4c0519]/70 px-2 py-1 text-[11px] text-[#fecdd3]">
          {take.scanError ?? 'Scan failed'}
        </p>
      )}

      {!isSlide && take.streamInfo.audioTracks.length > 1 && (
        <div className="mt-1.5 flex items-center gap-2 border-t border-[#262c36] pt-1.5">
          <label
            htmlFor={`track-select-${take.id}`}
            className="text-[11px] text-[#9aa7b8]"
          >
            Audio
          </label>
          <select
            id={`track-select-${take.id}`}
            value={take.selectedAudioTrackIndex}
            onChange={(e) => onChangeAudioTrack(Number(e.target.value))}
            className="min-h-6 flex-1 rounded border border-[#2d3542] bg-[#12151a] px-2 text-[11px] text-[#eef2f6]"
          >
            {take.streamInfo.audioTracks.map((tr) => (
              <option key={tr.id} value={tr.trackIndex}>
                Track {tr.trackIndex + 1}
                {tr.name ? ` · ${tr.name}` : ''} ({tr.channels}ch · {tr.codec})
              </option>
            ))}
          </select>
        </div>
      )}
    </li>
  );
}

interface TakesBinProps {
  takes: Take[];
  activeTakeId: string | null;
  sortMode: SortMode;
  settings: ProjectSettings;
  compatibility: CompatibilityReport;
  onSelectTake: (id: string) => void;
  onReorder: (activeId: string, overId: string) => void;
  onChangeSortMode: (mode: SortMode) => void;
  onRemoveTake: (id: string) => void;
  onChangeAudioTrack: (takeId: string, trackIndex: number) => void;
  onAddSlideClick?: () => void;
}

export function TakesBin({
  takes,
  activeTakeId,
  sortMode,
  settings,
  compatibility,
  onSelectTake,
  onReorder,
  onChangeSortMode,
  onRemoveTake,
  onChangeAudioTrack,
  onAddSlideClick,
}: TakesBinProps) {
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    if (over && active.id !== over.id) {
      onReorder(String(active.id), String(over.id));
    }
  };

  return (
    <section
      aria-label="Takes bin and ordering"
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[#262c36] px-3 py-1.5">
        <h2 className="m-0 text-xs font-semibold uppercase tracking-wider text-[#eef2f6]">
          Takes ({takes.length})
        </h2>
        <div className="flex items-center gap-2">
          {onAddSlideClick && (
            <button
              type="button"
              data-testid="takesbin-add-slide-btn"
              onClick={onAddSlideClick}
              title="Add standalone silent image slide(s)"
              className="inline-flex min-h-6 items-center gap-1 rounded border border-[#2d3542] bg-[#181c23] px-2 text-[11px] font-medium text-[#eef2f6] hover:border-[#f59e0b]/70"
            >
              <ImagePlus className="h-3 w-3 text-[#f59e0b]" aria-hidden="true" />
              <span>+ Slide</span>
            </button>
          )}
          <span className="text-[11px] text-[#6e7b8e]">Drag</span>
        </div>
      </div>

      {/* Sort mode segmented buttons */}
      <div className="shrink-0 border-b border-[#262c36] px-3 py-1.5">
        <div
          role="group"
          aria-label="Sort takes by"
          className="grid grid-cols-3 gap-1 rounded-lg border border-[#262c36] bg-[#0e1014] p-0.5 text-[11px]"
        >
          {(
            [
              { id: 'obs_filename', label: 'Date' },
              { id: 'file_modified', label: 'Modified' },
              { id: 'manual', label: 'Manual' },
            ] as const
          ).map((opt) => (
            <button
              key={opt.id}
              type="button"
              aria-pressed={sortMode === opt.id}
              onClick={() => onChangeSortMode(opt.id)}
              className={`min-h-6 rounded-md px-2 font-medium transition-colors ${
                sortMode === opt.id
                  ? 'bg-[#222732] text-[#f59e0b]'
                  : 'text-[#9aa7b8] hover:text-[#eef2f6]'
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      {/* Stream Compatibility Summary */}
      {takes.length > 0 && (
        <div className="shrink-0 border-b border-[#262c36] px-3 py-1.5 text-[11px]">
          {compatibility.smartCutCompatible ? (
            <div className="flex items-center gap-1.5 text-[#2dd4bf]">
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>Fast export ready</span>
            </div>
          ) : (
            <div className="flex items-start gap-1.5 text-[#fda4af]">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>Format mismatch: use Compatibility export</span>
            </div>
          )}
        </div>
      )}

      {/* Sortable list of takes */}
      <div className="studio-scroll min-h-0 flex-1 overflow-y-auto p-2.5">
        {takes.length === 0 ? (
          <div className="rounded-lg border border-dashed border-[#2d3542] px-3 py-5 text-center text-xs text-[#9aa7b8]">
            Drop video files here, or click Sync.
          </div>
        ) : (
          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            onDragEnd={handleDragEnd}
          >
            <SortableContext
              items={takes.map((t) => t.id)}
              strategy={verticalListSortingStrategy}
            >
              <ol role="list" className="m-0 flex list-none flex-col gap-1.5 p-0">
                {takes.map((take, idx) => (
                  <SortableTakeRow
                    key={take.id}
                    take={take}
                    index={idx}
                    isActive={take.id === activeTakeId}
                    isMismatched={compatibility.mismatchedTakeIds.includes(take.id)}
                    settings={settings}
                    onSelect={() => onSelectTake(take.id)}
                    onRemove={() => onRemoveTake(take.id)}
                    onChangeAudioTrack={(trackIdx) =>
                      onChangeAudioTrack(take.id, trackIdx)
                    }
                  />
                ))}
              </ol>
            </SortableContext>
          </DndContext>
        )}
      </div>
    </section>
  );
}
