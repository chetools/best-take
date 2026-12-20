import { useEffect, useState } from 'react';
import { NativeDialog } from './NativeDialog';
import { generateQrDataUrl } from '../webrtc/qrCodec';

export interface PhoneConnectModalProps {
  open: boolean;
  onClose: () => void;
  peerUrl: string | null;
  peerStatus: string;
  isConnected: boolean;
  pairingError: string | null;
  onEnsurePeerJs: () => void;
  onResetPeerJs: () => void;
}

export function PhoneConnectModal({
  open,
  onClose,
  peerUrl,
  peerStatus,
  isConnected,
  pairingError,
  onEnsurePeerJs,
  onResetPeerJs,
}: PhoneConnectModalProps) {
  const [qrDataUrl, setQrDataUrl] = useState('');

  useEffect(() => {
    if (!open) return;
    onEnsurePeerJs();
    // Ensure a PeerJS session exists each time the modal opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    let cancelled = false;
    if (peerUrl) {
      generateQrDataUrl(peerUrl)
        .then((url) => {
          if (!cancelled) setQrDataUrl(url);
        })
        .catch(() => {
          if (!cancelled) setQrDataUrl('');
        });
    } else {
      setQrDataUrl('');
    }
    return () => {
      cancelled = true;
    };
  }, [peerUrl]);

  if (!open) return null;

  const dialogTitle = isConnected ? 'Switch Phone Camera' : 'Connect Phone Camera';

  return (
    <NativeDialog open={open} onClose={onClose} title={dialogTitle}>
      <div className="flex flex-col items-center gap-3">
        <p className="text-center text-sm text-[var(--text-secondary)]">
          {isConnected
            ? 'Scan with another phone to switch cameras. Your current phone stays live until it joins.'
            : `Scan with your phone to connect its camera. Status: ${peerStatus}`}
        </p>
        {pairingError ? (
          <div
            role="alert"
            className="flex w-full flex-col items-center gap-2 rounded-lg border border-amber-500/45 bg-amber-950/60 p-3 text-center text-xs text-amber-100"
          >
            <p>{pairingError}</p>
            <button
              type="button"
              data-testid="phone-fresh-qr-btn"
              onClick={onResetPeerJs}
              className="min-h-8 rounded-lg bg-[var(--accent)] px-3 text-xs font-bold text-[#090b10] transition hover:bg-amber-400"
            >
              Generate Fresh QR
            </button>
          </div>
        ) : peerUrl && qrDataUrl ? (
          <>
            <img
              src={qrDataUrl}
              alt="QR code for phone camera link"
              data-testid="phone-qr-code"
              className="h-64 w-64 rounded-lg bg-white p-2"
            />
            <div className="flex w-full flex-col gap-1">
              <div className="flex items-center justify-between">
                <label htmlFor="phone-connect-url" className="text-sm font-medium">
                  Phone link
                </label>
                <button
                  type="button"
                  data-testid="phone-fresh-qr-btn"
                  onClick={onResetPeerJs}
                  title="Generate a fresh QR code and disconnect any current phone"
                  className="text-xs font-medium text-[var(--accent)] hover:underline"
                >
                  New link
                </button>
              </div>
              <input
                id="phone-connect-url"
                type="text"
                readOnly
                value={peerUrl}
                onFocus={(event) => event.target.select()}
                className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-2 text-xs"
              />
            </div>
          </>
        ) : (
          <p className="text-sm text-[var(--text-secondary)]">
            Creating pairing link…
          </p>
        )}
      </div>
    </NativeDialog>
  );
}
