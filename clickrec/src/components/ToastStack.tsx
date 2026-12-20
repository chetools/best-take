import { AlertTriangle, CheckCircle2, Info, X } from 'lucide-react';
import type { ToastItem } from '../hooks/useToastQueue';

interface ToastStackProps {
  toasts: ToastItem[];
  onDismiss: (id: string) => void;
}

export function ToastStack({ toasts, onDismiss }: ToastStackProps) {
  if (toasts.length === 0) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      className="pointer-events-none fixed right-4 bottom-4 z-[80] flex max-w-sm flex-col gap-2"
    >
      {toasts.map((toast) => {
        const toneClasses =
          toast.tone === 'error'
            ? 'border-rose-500/40 bg-rose-950/95 text-rose-100'
            : toast.tone === 'warning'
              ? 'border-amber-500/40 bg-amber-950/95 text-amber-100'
              : toast.tone === 'success'
                ? 'border-emerald-500/40 bg-emerald-950/95 text-emerald-100'
                : 'border-[var(--border-strong)] bg-[var(--bg-elevated)]/95 text-[var(--text-primary)]';

        const Icon =
          toast.tone === 'error' || toast.tone === 'warning'
            ? AlertTriangle
            : toast.tone === 'success'
              ? CheckCircle2
              : Info;

        return (
          <div
            key={toast.id}
            className={`pointer-events-auto flex items-start gap-2.5 rounded-xl border px-3.5 py-2.5 text-xs shadow-xl backdrop-blur-md ${toneClasses}`}
          >
            <Icon className="mt-0.5 h-4 w-4 shrink-0 opacity-90" aria-hidden="true" />
            <p className="min-w-0 flex-1 leading-snug">{toast.message}</p>
            <button
              type="button"
              onClick={() => onDismiss(toast.id)}
              aria-label="Dismiss notification"
              className="shrink-0 rounded p-0.5 opacity-70 transition hover:bg-white/10 hover:opacity-100"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
        );
      })}
    </div>
  );
}
