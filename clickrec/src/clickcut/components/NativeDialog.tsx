import React, { useEffect, useId, useRef } from 'react';
import { X } from 'lucide-react';

interface NativeDialogProps {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  allowBackdropDismiss?: boolean;
  maxWidthClass?: string;
  children: React.ReactNode;
}

/**
 * Accessible wrapper around native HTML `<dialog>` using `.showModal()`,
 * `closedby="any"` (with pointerdown/pointerup fallback for Safari),
 * `<h1>` modal heading, and zero redundant ARIA dialog attributes.
 */
export function NativeDialog({
  open,
  onClose,
  title,
  subtitle,
  allowBackdropDismiss = true,
  maxWidthClass = 'max-w-2xl',
  children,
}: NativeDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const titleId = useId();
  const pressedOutsideRef = useRef(false);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (open) {
      if (!dialog.open) {
        dialog.showModal();
      }
    } else if (dialog.open) {
      dialog.returnValue = '';
      dialog.close();
    }
  }, [open]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    const handleClose = () => {
      dialog.returnValue = '';
      onClose();
    };

    const handleCancel = (e: Event) => {
      if (!allowBackdropDismiss) {
        e.preventDefault();
        return;
      }
      dialog.returnValue = '';
    };

    dialog.addEventListener('close', handleClose);
    dialog.addEventListener('cancel', handleCancel);

    // Fallback light-dismiss for browsers without HTMLDialogElement.closedBy
    const supportsClosedBy = 'closedBy' in HTMLDialogElement.prototype;
    const isOutside = (e: PointerEvent) => {
      const r = dialog.getBoundingClientRect();
      return (
        e.clientX < r.left ||
        e.clientX > r.right ||
        e.clientY < r.top ||
        e.clientY > r.bottom
      );
    };

    const onPointerDown = (e: PointerEvent) => {
      pressedOutsideRef.current = isOutside(e);
    };
    const onPointerUp = (e: PointerEvent) => {
      if (allowBackdropDismiss && pressedOutsideRef.current && isOutside(e)) {
        dialog.close();
      }
      pressedOutsideRef.current = false;
    };

    if (!supportsClosedBy && allowBackdropDismiss) {
      dialog.addEventListener('pointerdown', onPointerDown);
      dialog.addEventListener('pointerup', onPointerUp);
    }

    return () => {
      dialog.removeEventListener('close', handleClose);
      dialog.removeEventListener('cancel', handleCancel);
      dialog.removeEventListener('pointerdown', onPointerDown);
      dialog.removeEventListener('pointerup', onPointerUp);
    };
  }, [allowBackdropDismiss, onClose]);

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      {...({ closedby: allowBackdropDismiss ? 'any' : 'none' } as Record<string, string>)}
      className={`studio-dialog ${maxWidthClass}`}
    >
      <div className="flex items-start justify-between gap-4 border-b border-[#262c36] px-5 py-4">
        <div className="min-w-0">
          <h1 id={titleId} className="m-0 text-base font-semibold tracking-tight text-[#eef2f6]">
            {title}
          </h1>
          {subtitle && (
            <p className="mt-0.5 text-xs text-[#9aa7b8]">{subtitle}</p>
          )}
        </div>
        <button
          type="button"
          onClick={() => dialogRef.current?.close()}
          aria-label={`Close ${title}`}
          className="inline-flex min-h-8 min-w-8 shrink-0 items-center justify-center rounded-md border border-[#2d3542] bg-[#181c23] text-[#9aa7b8] hover:border-[#414c5e] hover:text-[#eef2f6]"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
      <div className="studio-scroll overflow-y-auto px-5 py-4">{children}</div>
    </dialog>
  );
}
