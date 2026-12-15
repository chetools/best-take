import { useEffect, useRef, type ReactNode, type MouseEvent } from 'react';

export interface NativeDialogProps {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
}

/**
 * Accessible modal wrapper around the native <dialog> element.
 * Uses showModal() so the dialog enters the top layer, traps focus, and
 * supports Escape-to-close via the native `cancel` event.
 */
export function NativeDialog({ open, onClose, title, children }: NativeDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      try {
        dialog.showModal();
      } catch {
        // Already open or detached; ignore.
      }
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open ]);

  if (!open) return null;

  const handleBackdropClick = (event: MouseEvent<HTMLDialogElement>) => {
    if (event.target === dialogRef.current) {
      onClose();
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="studio-dialog"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={handleBackdropClick}
    >
      <div className="flex items-center justify-between gap-4 border-b border-[var(--border-subtle)] px-5 py-3">
        <h2 className="text-base font-semibold text-[var(--text-primary)]">{title}</h2>
        <button
          type="button"
          onClick={onClose}
          className="rounded-md px-2 py-1 text-sm text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]"
        >
          Close
        </button>
      </div>
      <div className="overflow-y-auto px-5 py-4">{children}</div>
    </dialog>
  );
}
