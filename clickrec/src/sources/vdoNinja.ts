/**
 * Helpers for the two external phone paths offered as secondary sources:
 *
 * - VDO.Ninja: the phone sends its camera to a VDO.Ninja room in its own
 *   browser; the student opens the room's director page in a desktop tab
 *   and ClickRec captures that tab (see `openDisplayTabCapture`). Only the
 *   room id is generated here — no accounts, no typed room names.
 * - Iriun Webcam: an external phone app + desktop driver that presents the
 *   phone as an ordinary system camera, so it arrives as a normal camera
 *   device whose label contains "Iriun". There is no separate transport.
 */

const ROOM_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

/** Generates a fresh, hard-to-guess VDO.Ninja room id for one page session. */
export function generateVdoRoomId(): string {
  let suffix = '';
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(12);
    crypto.getRandomValues(bytes);
    for (const byte of bytes) {
      suffix += ROOM_ALPHABET[byte % ROOM_ALPHABET.length];
    }
  } else {
    for (let i = 0; i < 12; i += 1) {
      suffix += ROOM_ALPHABET[Math.floor(Math.random() * ROOM_ALPHABET.length)];
    }
  }
  return `clickrec-${suffix}`;
}

/**
 * The desktop tab to open and then capture: the VDO.Ninja director page
 * for the room. The director page itself shows the invite link/QR the
 * phone uses to join the same room, so ClickRec surfaces no second link.
 */
export function buildVdoDirectorUrl(roomId: string): string {
  const clean = roomId.trim();
  if (!clean) {
    throw new Error('VDO.Ninja room id must be a non-empty string.');
  }
  return `https://vdo.ninja/?director=${encodeURIComponent(clean)}`;
}

/** True when a camera device label belongs to the Iriun Webcam driver. */
export function isIriunCameraLabel(label: string | null | undefined): boolean {
  return typeof label === 'string' && label.toLowerCase().includes('iriun');
}

/** Finds the Iriun phone camera among enumerated cameras, if present. */
export function findIriunCamera(
  cameras: Array<Pick<MediaDeviceInfo, 'label'>>,
): number {
  return cameras.findIndex((camera) => isIriunCameraLabel(camera.label));
}
