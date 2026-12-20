interface SavedClipsFooterProps {
  takeCount: number;
  onEdit: () => void;
  onOpenDifferentFolder: () => void;
}

/**
 * Fixed footer inside the Takes sidebar section offering a direct route to Cut & Export.
 */
export default function SavedClipsFooter({
  takeCount,
  onEdit,
  onOpenDifferentFolder,
}: SavedClipsFooterProps) {
  const hasRecordings = takeCount > 0;
  return (
    <div
      data-testid="saved-clips-footer"
      className="shrink-0 border-t border-[var(--border-subtle)] bg-[var(--bg-panel)] pt-2"
    >
      <div className="flex flex-col gap-1.5">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={!hasRecordings}
            onClick={onEdit}
            className="min-h-8 flex-1 rounded-lg bg-[var(--accent)] px-2.5 text-xs font-bold text-[#090b10] transition hover:bg-amber-400 disabled:cursor-not-allowed disabled:opacity-40"
          >
            Edit and export these recordings
          </button>
          <button
            type="button"
            onClick={onOpenDifferentFolder}
            className="min-h-8 shrink-0 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 text-[11px] font-medium text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
          >
            Open a different folder
          </button>
        </div>
        {!hasRecordings ? (
          <span className="text-[11px] text-[var(--text-muted)]">Nothing recorded yet</span>
        ) : null}
      </div>
    </div>
  );
}
