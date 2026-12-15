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
  Trash2,
} from 'lucide-react';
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

  return (
    <li
      ref={setNodeRef}
      style={style}
      className={`rounded-lg border p-2.5 transition-colors ${
        isActive
          ? 'border-[#f59e0b]/70 bg-[#1c212b]'
          : 'border-[#262c36] bg-[#161a22] hover:border-[#374151]'
      }`}
    >
      <div className="flex items-start gap-2">
        <button
          type="button"
          {...attributes}
          {...listeners}
          aria-label={`Reorder take ${index + 1}: ${take.filename}`}
          className="mt-0.5 inline-flex min-h-7 min-w-7 shrink-0 cursor-grab items-center justify-center rounded text-[#6e7b8e] hover:bg-[#222732] hover:text-[#eef2f6] active:cursor-grabbing"
        >
          <GripVertical className="h-4 w-4" aria-hidden="true" />
        </button>

        <button
          type="button"
          onClick={onSelect}
          className="min-w-0 flex-1 text-left"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="truncate text-xs font-semibold text-[#eef2f6]">
              <span className="mono-num mr-1.5 text-[#9aa7b8]">#{index + 1}</span>
              {take.filename}
            </span>
            {isMismatched && (
              <span
                title="Stream parameters differ from Take #1"
                className="inline-flex shrink-0 items-center gap-1 rounded bg-[#4c0519] px-1.5 py-0.5 text-[10px] font-medium text-[#fda4af]"
              >
                <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                Mismatch
              </span>
            )}
          </div>

          <div className="mono-num mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px] text-[#9aa7b8]">
            <span>
              Kept <strong className="text-[#2dd4bf]">{formatTimecode(keptSec)}</strong> /{' '}
              {formatTimecode(take.duration)}
            </span>
            <span>{take.markers.length} clicks</span>
            {take.streamInfo.width > 0 && (
              <span>
                {take.streamInfo.width}×{take.streamInfo.height} ·{' '}
                {Math.round(take.streamInfo.fps)}fps
              </span>
            )}
          </div>
        </button>

        <button
          type="button"
          onClick={onRemove}
          aria-label={`Remove ${take.filename}`}
          className="inline-flex min-h-7 min-w-7 shrink-0 items-center justify-center rounded text-[#6e7b8e] hover:bg-[#2b1520] hover:text-[#fda4af]"
        >
          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>

      {take.scanStatus === 'scanning' && (
        <div className="mt-2">
          <div className="mb-1 flex justify-between text-[11px] text-[#9aa7b8]">
            <span>Scanning audio for clicks…</span>
            <span className="mono-num">{Math.round(take.scanProgress * 100)}%</span>
          </div>
          <progress
            value={take.scanProgress}
            max={1}
            className="studio-progress w-full"
          />
        </div>
      )}

      {take.scanStatus === 'error' && (
        <p className="mt-1.5 rounded bg-[#4c0519]/70 px-2 py-1 text-[11px] text-[#fecdd3]">
          {take.scanError ?? 'Scan failed'}
        </p>
      )}

      {take.streamInfo.audioTracks.length > 1 && (
        <div className="mt-2 flex items-center gap-2 border-t border-[#262c36] pt-2">
          <label
            htmlFor={`track-select-${take.id}`}
            className="text-[11px] text-[#9aa7b8]"
          >
            Audio track
          </label>
          <select
            id={`track-select-${take.id}`}
            value={take.selectedAudioTrackIndex}
            onChange={(e) => onChangeAudioTrack(Number(e.target.value))}
            className="min-h-7 flex-1 rounded border border-[#2d3542] bg-[#12151a] px-2 text-[11px] text-[#eef2f6]"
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
    <aside
      aria-label="Takes bin and ordering"
      className="flex min-h-0 flex-col overflow-hidden rounded-xl border border-[#262c36] bg-[#12151a]"
    >
      <div className="flex items-center justify-between gap-2 border-b border-[#262c36] bg-[#151920] px-3.5 py-2.5">
        <div>
          <h2 className="m-0 text-xs font-semibold uppercase tracking-wider text-[#eef2f6]">
            Takes ({takes.length})
          </h2>
          <p className="m-0 text-[11px] text-[#9aa7b8]">
            Drag handle to reorder whole takes
          </p>
        </div>
      </div>

      {/* Sort mode segmented buttons */}
      <div className="border-b border-[#262c36] px-3 py-2">
        <div
          role="group"
          aria-label="Sort takes by"
          className="grid grid-cols-3 gap-1 rounded-lg border border-[#262c36] bg-[#0e1014] p-0.5 text-[11px]"
        >
          {(
            [
              { id: 'obs_filename', label: 'OBS Date' },
              { id: 'file_modified', label: 'Modified' },
              { id: 'manual', label: 'Manual' },
            ] as const
          ).map((opt) => (
            <button
              key={opt.id}
              type="button"
              aria-pressed={sortMode === opt.id}
              onClick={() => onChangeSortMode(opt.id)}
              className={`min-h-7 rounded-md px-2 font-medium transition-colors ${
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

      {/* Stream Compatibility Summary Banner */}
      {takes.length > 0 && (
        <div className="border-b border-[#262c36] px-3 py-2 text-[11px]">
          {compatibility.smartCutCompatible ? (
            <div className="flex items-center gap-1.5 text-[#2dd4bf]">
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>Smart Cut ready · Uniform OBS stream parameters</span>
            </div>
          ) : (
            <div className="flex items-start gap-1.5 text-[#fda4af]">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>
                Stream mismatch detected — use Compatibility Mode (B) or Script Export (C).
              </span>
            </div>
          )}
        </div>
      )}

      {/* Sortable list of takes */}
      <div className="studio-scroll min-h-0 flex-1 overflow-y-auto p-3">
        {takes.length === 0 ? (
          <div className="rounded-lg border border-dashed border-[#2d3542] px-4 py-8 text-center text-xs text-[#9aa7b8]">
            Add Takes — select files, or drop files or a folder.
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
              <ol role="list" className="m-0 flex list-none flex-col gap-2 p-0">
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
    </aside>
  );
}
