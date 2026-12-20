import type { PeerConnectionStatus } from '../types/clickrec';
import type { SourceKindUi } from '../components/SourcePanel';

/** Returns true when a phone WebRTC stream is connected and live. */
export function isWebRtcPhoneLive(
  connectionState: PeerConnectionStatus,
  cachedStream: MediaStream | null,
): boolean {
  return connectionState === 'connected' && cachedStream !== null;
}

/**
 * Decides what happens when the WebRTC secondary camera toggle is clicked:
 * if a phone session is still live, reinstate its cached stream immediately
 * without opening the QR pairing modal; otherwise open the QR modal.
 */
export function resolveWebRtcToggle(input: {
  turningOn: boolean;
  currentSource: SourceKindUi | 'none';
  connectionState: PeerConnectionStatus;
  cachedPhoneStream: MediaStream | null;
}): {
  nextSource: SourceKindUi | 'none';
  attachStream: MediaStream | null;
  openQrModal: boolean;
} {
  if (!input.turningOn) {
    return {
      nextSource: input.currentSource === 'phone' ? 'none' : input.currentSource,
      attachStream: null,
      openQrModal: false,
    };
  }
  if (isWebRtcPhoneLive(input.connectionState, input.cachedPhoneStream)) {
    return {
      nextSource: 'phone',
      attachStream: input.cachedPhoneStream,
      openQrModal: false,
    };
  }
  return {
    nextSource: 'phone',
    attachStream: null,
    openQrModal: true,
  };
}
