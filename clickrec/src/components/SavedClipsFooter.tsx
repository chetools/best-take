interface SavedClipsFooterProps {
  takeCount: number;
  onEdit: () => void;
  onOpenDifferentFolder: () => void;
}

/**
 * The single route from the Record view to the Edit & Export panel.
 * Rendered as the fixed footer of the Saved clips ("Your recordings for
 * this homework") panel: the clips list scrolls in its own region above
 * this footer, so the footer is always visible when the panel is, never
 * scrolls away with a long list, and never overlaps the last clip.
 * With no recordings yet the button stays in place, disabled, with the
 * reason stated beside it, so the layout does not change when the first
 * recording appears.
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
      className="sticky bottom-0 border-t border-[var(--border-subtle)] bg-[var(--bg-panel)] pt-3"
    >
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={!hasRecordings}
          onClick={onEdit}
          className="rounded border px-4 py-2 text-sm font-medium disabled:opacity-40"
        >
          Edit and export these recordings
        </button>
        {!hasRecordings ? (
          <span className="text-sm">Nothing recorded yet</span>
        ) : null}
        <button
          type="button"
          onClick={onOpenDifferentFolder}
          className="rounded border px-4 py-2 text-sm"
        >
          Open a different folder
        </button>
      </div>
    </div>
  );
}
