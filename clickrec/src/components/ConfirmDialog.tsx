import { NativeDialog } from './NativeDialog';

export interface ConfirmDialogProps {
  open: boolean;
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: 'primary' | 'danger';
  onConfirm: () => void;
  onCancel: () => void;
}

export function ConfirmDialog({
  open,
  title,
  message,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  tone = 'primary',
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  return (
    <NativeDialog
      open={open}
      onClose={onCancel}
      title={title}
      maxWidthClass="max-w-md"
    >
      <div className="space-y-4 text-sm">
        <p className="leading-relaxed text-[var(--text-secondary)]">{message}</p>
        <div className="flex justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={onCancel}
            className="min-h-9 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-4 text-xs font-medium text-[var(--text-primary)] hover:bg-white/10"
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            onClick={onConfirm}
            className={`min-h-9 rounded-lg px-4 text-xs font-semibold transition-colors ${
              tone === 'danger'
                ? 'bg-rose-600 text-white hover:bg-rose-500'
                : 'bg-[var(--accent)] text-[#090b10] hover:bg-amber-400'
            }`}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </NativeDialog>
  );
}
