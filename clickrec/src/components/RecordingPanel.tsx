import type { MonitorPhase } from '../combined/monitoring';
import type { ResolutionPreset, StorageTier } from '../types/clickrec';
import { formatElapsedMmSs } from './ClassroomFeedbackHud';

export interface RecordingPanelProps {
  resolution: ResolutionPreset;
  onResolutionChange: (preset: ResolutionPreset) => void;
  /** The monitoring phase; 'idle' means no session is running. */
  monitorPhase: MonitorPhase;
  onStartMonitoring: () => void;
  onStopMonitoring: () => void;
  /** The on-screen mirror of a clicker click (same state machine). */
  onMirrorToggle: () => void;
  elapsedMs: number;
  storageTier: StorageTier;
  directoryName: string | null;
  folderPermissionPending: boolean;
  folderError: string | null;
  folderBlocked?: boolean;
  onPickFolder: () => void;
  recordError: string | null;
  /**
   * Why monitoring cannot start right now (folder gate or
   * calibration), or null when it can. When set, Start Monitoring is
   * disabled and this reason stands beside it — visible without
   * clicking anything.
   */
  monitorBlockReason?: string | null;
}

const TIER_LABELS: Record<StorageTier, string> = {
  'fs-access': 'File System (direct to disk)',
  opfs: 'OPFS storage',
  blob: 'Blob Download storage',
};

const PHASE_LABEL: Record<Exclude<MonitorPhase, 'idle'>, string> = {
  listening: 'Listening — nothing is being recorded yet. Click your clicker to start recording.',
  recording: 'Recording',
  paused: 'Paused — click your clicker to resume.',
};

export function RecordingPanel({
  resolution,
  onResolutionChange,
  monitorPhase,
  onStartMonitoring,
  onStopMonitoring,
  onMirrorToggle,
  elapsedMs,
  storageTier,
  directoryName,
  folderPermissionPending,
  folderError,
  folderBlocked,
  onPickFolder,
  recordError,
  monitorBlockReason,
}: RecordingPanelProps) {
  const monitoring = monitorPhase !== 'idle';
  return (
    <section aria-label="Recording" className="flex flex-col gap-3">
      <h2 className="text-sm font-semibold uppercase tracking-wide text-[var(--text-secondary)]">
        Recording
      </h2>

      {recordError && <p className="text-sm text-[var(--rec-red)]">{recordError}</p>}

      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium">Resolution:</span>
        <button
          type="button"
          data-testid="res-1080p"
          aria-pressed={resolution === '1080p30'}
          disabled={monitoring}
          onClick={() => onResolutionChange('1080p30')}
          className={`rounded-lg px-3 py-2 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-50 ${
            resolution === '1080p30'
              ? 'bg-[var(--accent-amber)] text-black'
              : 'bg-[var(--bg-elevated)] text-[var(--text-primary)]'
          }`}
        >
          1080p30
        </button>
        <button
          type="button"
          data-testid="res-720p"
          aria-pressed={resolution === '720p30'}
          disabled={monitoring}
          onClick={() => onResolutionChange('720p30')}
          className={`rounded-lg px-3 py-2 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-50 ${
            resolution === '720p30'
              ? 'bg-[var(--accent-amber)] text-black'
              : 'bg-[var(--bg-elevated)] text-[var(--text-primary)]'
          }`}
        >
          720p30
        </button>
      </div>

      <div className="flex flex-col gap-1">
        <span className="text-sm font-medium">Save recordings to folder</span>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="pick-folder-btn"
            onClick={onPickFolder}
            className="rounded-lg bg-[var(--bg-elevated)] px-3 py-2 text-sm font-medium"
          >
            {folderPermissionPending ? 'Reconnect Folder' : 'Choose folder…'}
          </button>
          <span data-testid="storage-tier" className="text-sm text-[var(--text-secondary)]">
            Storage: {TIER_LABELS[storageTier]}
          </span>
        </div>
        {folderPermissionPending && directoryName && (
          <span className="text-sm text-[var(--text-secondary)]">
            Click Reconnect Folder to grant access again.
          </span>
        )}
        <p data-testid="folder-hint" className="text-sm text-[var(--text-secondary)]">
          First create a folder for recordings — for example ClickRec
          Recordings inside Documents — then choose that folder here. Chrome blocks Documents, Downloads and Desktop
          themselves.
        </p>
        {folderError && (
          <p role="alert" className="text-sm text-[var(--rec-red)]">
            {folderError}
          </p>
        )}
        {folderBlocked && (
          <button
            type="button"
            data-testid="pick-folder-retry-btn"
            onClick={onPickFolder}
            className="self-start rounded-lg bg-[var(--bg-elevated)] px-3 py-2 text-sm font-medium"
          >
            Choose a different folder
          </button>
        )}
      </div>

      {/* While monitoring, this row stacks ABOVE the full-window
          HUD layers (border z-60, PAUSED word z-61, pill z-62, all
          pointer-events-none): Stop Monitoring and the mirror toggle
          stay visible and clickable in every phase, PAUSED included.
          The solid background keeps the row readable where the
          PAUSED word's band overlaps the panel's position. */}
      <div
        className={`flex flex-wrap items-center gap-2 ${
          monitoring
            ? 'relative z-[70] rounded-xl bg-[var(--bg-elevated)] p-2 shadow-lg'
            : ''
        }`}
        data-testid="monitor-controls"
      >
        {monitoring ? (
          <>
            <button
              type="button"
              data-testid="stop-monitoring-btn"
              onClick={onStopMonitoring}
              className="rounded-lg bg-[var(--rec-red-strong)] px-4 py-2 text-sm font-bold text-white"
            >
              Stop Monitoring
            </button>
            <button
              type="button"
              data-testid="monitor-toggle-btn"
              onClick={onMirrorToggle}
              className="rounded-lg bg-[var(--accent-amber)] px-4 py-2 text-sm font-bold text-black"
              title="Exactly what a clicker click does — use this if the clicker fails (the space bar works too)"
            >
              {monitorPhase === 'recording' ? 'Pause (like a click)' : 'Record (like a click)'}
            </button>
            <span data-testid="monitor-status" className="text-sm font-semibold">
              {PHASE_LABEL[monitorPhase as Exclude<MonitorPhase, 'idle'>]}
            </span>
            <span data-testid="monitor-elapsed" className="mono-num text-sm text-[var(--text-secondary)]">
              {formatElapsedMmSs(elapsedMs)} recorded
            </span>
          </>
        ) : (
          <>
            <button
              type="button"
              data-testid="start-monitoring-btn"
              onClick={onStartMonitoring}
              disabled={monitorBlockReason != null}
              className="rounded-lg bg-[var(--rec-red)] px-4 py-2 text-sm font-bold text-white disabled:cursor-not-allowed disabled:opacity-40"
            >
              Start Monitoring
            </button>
            {monitorBlockReason != null && (
              <span data-testid="start-block-reason" className="text-sm">
                {monitorBlockReason}
              </span>
            )}
          </>
        )}
      </div>

      {!monitoring && (
        <p className="text-sm text-[var(--text-secondary)]">
          Press Start Monitoring here at the laptop, then use your clicker as a remote
          control: one click starts recording, the next click pauses, and so on. Only the
          recorded parts are kept, joined into one recording when you press Stop
          Monitoring.
        </p>
      )}
    </section>
  );
}
