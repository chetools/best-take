import type { RecordingPhase, ResolutionPreset } from '../types/clickrec';
import { formatElapsedMmSs } from './ClassroomFeedbackHud';

export interface RecordingPanelProps {
  resolution: ResolutionPreset;
  onResolutionChange: (preset: ResolutionPreset) => void;
  recordingPhase: RecordingPhase;
  onStartRecording: () => void;
  onStopRecording: () => void;
  onPauseResume: () => void;
  elapsedMs: number;
  directoryName: string | null;
  folderPermissionPending: boolean;
  onPickFolder: () => void;
  recordError: string | null;
  recordBlockReason?: string | null;
}

export function RecordingPanel({
  resolution,
  onResolutionChange,
  recordingPhase,
  onStartRecording,
  onStopRecording,
  onPauseResume,
  elapsedMs,
  directoryName,
  folderPermissionPending,
  onPickFolder,
  recordError,
  recordBlockReason,
}: RecordingPanelProps) {
  const recording = recordingPhase !== 'idle';

  const blockActionLabel = folderPermissionPending
    ? `Reconnect “${directoryName ?? 'Folder'}”`
    : 'Choose Folder…';

  return (
    <div
      className={`flex flex-wrap items-center justify-end gap-2 ${
        recording
          ? 'relative z-[70] rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2 py-1 shadow-xl'
          : ''
      }`}
      data-testid="record-controls"
    >
      {recordError && (
        <span role="alert" className="max-w-xs truncate text-[11px] text-rose-300" title={recordError}>
          {recordError}
        </span>
      )}

      {recording ? (
        <>
          <button
            type="button"
            data-testid="stop-recording-btn"
            onClick={onStopRecording}
            className="min-h-8 rounded-lg bg-[var(--rec-red-strong)] px-3.5 text-xs font-bold text-white shadow hover:bg-rose-600"
          >
            Stop
          </button>
          <button
            type="button"
            data-testid="record-pause-toggle-btn"
            onClick={onPauseResume}
            className="min-h-8 rounded-lg bg-[var(--accent)] px-3 text-xs font-bold text-[#090b10] hover:bg-amber-400"
            title="Pause or resume (Space)"
          >
            {recordingPhase === 'recording' ? 'Pause' : 'Resume'}
          </button>
          <span
            data-testid="record-status"
            className="text-xs font-semibold text-[var(--text-primary)]"
          >
            {recordingPhase === 'paused' ? 'Paused' : 'Recording'}
          </span>
          <span
            data-testid="record-elapsed"
            className="mono-num text-xs text-[var(--text-secondary)]"
          >
            {formatElapsedMmSs(elapsedMs)}
          </span>
        </>
      ) : (
        <>
          {recordBlockReason != null && (
            <div className="flex items-center gap-1.5">
              <span
                data-testid="start-block-reason"
                className="text-[11px] font-medium text-amber-200/90"
                title={recordBlockReason}
              >
                {folderPermissionPending ? 'Folder access paused' : 'Set up a folder'}
              </span>
              <button
                type="button"
                onClick={onPickFolder}
                className="min-h-7 rounded-md border border-amber-400/45 bg-amber-500/15 px-2 text-[11px] font-semibold text-amber-200 hover:bg-amber-500/25"
              >
                {blockActionLabel}
              </button>
            </div>
          )}

          <button
            type="button"
            data-testid="start-recording-btn"
            onClick={onStartRecording}
            disabled={recordBlockReason != null}
            className="inline-flex min-h-8 items-center gap-1.5 rounded-lg bg-[var(--rec-red)] px-3.5 text-xs font-bold text-white shadow hover:bg-rose-500 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <span className="h-2 w-2 rounded-full bg-white/90" aria-hidden="true" />
            <span>Start Recording</span>
          </button>
        </>
      )}

      {/* Resolution Pill Toggle */}
      <div className="flex items-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-0.5 text-xs">
        <button
          type="button"
          data-testid="res-1080p"
          aria-pressed={resolution === '1080p30'}
          disabled={recording}
          onClick={() => onResolutionChange('1080p30')}
          className={`min-h-7 rounded-md px-2 text-xs font-semibold transition disabled:cursor-not-allowed disabled:opacity-45 ${
            resolution === '1080p30'
              ? 'bg-[var(--bg-elevated)] text-[var(--accent)] ring-1 ring-[var(--border-strong)]'
              : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
          }`}
        >
          1080p
        </button>
        <button
          type="button"
          data-testid="res-720p"
          aria-pressed={resolution === '720p30'}
          disabled={recording}
          onClick={() => onResolutionChange('720p30')}
          className={`min-h-7 rounded-md px-2 text-xs font-semibold transition disabled:cursor-not-allowed disabled:opacity-45 ${
            resolution === '720p30'
              ? 'bg-[var(--bg-elevated)] text-[var(--accent)] ring-1 ring-[var(--border-strong)]'
              : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
          }`}
        >
          720p
        </button>
      </div>
    </div>
  );
}
