import {
  RESOLUTION_PRESETS,
  type MediaDeviceLists,
  type ResolutionPreset,
} from '../types/clickrec';

export interface EnumeratedMediaDevices extends MediaDeviceLists {
  videoInputs: MediaDeviceInfo[];
  audioInputs: MediaDeviceInfo[];
}

function assertMediaDevicesAvailable(requireDisplayMedia = false): void {
  if (typeof window !== 'undefined' && window.isSecureContext === false) {
    throw new Error(
      'Camera and capture access requires a secure context (HTTPS or localhost).',
    );
  }

  if (typeof navigator === 'undefined' || !navigator.mediaDevices) {
    throw new Error(
      'Media device APIs are unavailable in this browser or context.',
    );
  }

  if (
    requireDisplayMedia &&
    typeof navigator.mediaDevices.getDisplayMedia !== 'function'
  ) {
    throw new Error(
      'Tab / screen capture (getDisplayMedia) is not supported in this browser.',
    );
  }
}

function getErrorName(err: unknown): string {
  if (err && typeof err === 'object' && 'name' in err && typeof err.name === 'string') {
    return err.name;
  }
  return '';
}

function isOverconstrainedError(err: unknown): boolean {
  const name = getErrorName(err);
  return name === 'OverconstrainedError' || name === 'ConstraintNotSatisfiedError';
}

function formatMediaError(err: unknown, contextLabel: string): Error {
  const name = getErrorName(err);
  switch (name) {
    case 'NotAllowedError':
    case 'PermissionDeniedError':
      return new Error(
        `${contextLabel} permission was denied. Allow access in your browser site settings and retry.`,
      );
    case 'NotFoundError':
    case 'DevicesNotFoundError':
      return new Error(
        `No matching ${contextLabel.toLowerCase()} device was found. Check that your camera is connected.`,
      );
    case 'NotReadableError':
    case 'TrackStartError':
      return new Error(
        `${contextLabel} is busy or could not be opened. Close other apps using the camera and retry.`,
      );
    case 'OverconstrainedError':
    case 'ConstraintNotSatisfiedError':
      return new Error(
        `${contextLabel} does not support the requested device or resolution settings.`,
      );
    case 'AbortError':
      return new Error(`${contextLabel} request was canceled.`);
    case 'SecurityError':
      return new Error(
        `${contextLabel} was blocked by browser security policy (HTTPS or localhost required).`,
      );
    default:
      if (err instanceof Error) {
        return err;
      }
      return new Error(`Failed to open ${contextLabel.toLowerCase()}: ${String(err)}`);
  }
}

/**
 * Enumerates connected video and audio input devices.
 * Returns both `cameras`/`microphones` (matching MediaDeviceLists) and
 * `videoInputs`/`audioInputs` aliases.
 */
export async function listMediaDevices(): Promise<EnumeratedMediaDevices> {
  assertMediaDevicesAvailable();
  let devices: MediaDeviceInfo[];
  try {
    devices = await navigator.mediaDevices.enumerateDevices();
  } catch (err) {
    throw formatMediaError(err, 'Media devices');
  }
  const cameras = devices.filter((device) => device.kind === 'videoinput');
  const microphones = devices.filter((device) => device.kind === 'audioinput');
  return {
    cameras,
    microphones,
    videoInputs: cameras,
    audioInputs: microphones,
  };
}

/**
 * Opens the primary laptop/studio camera (video-only) at the requested preset.
 * Retries once with relaxed constraints if OverconstrainedError occurs.
 */
export async function openMainCamera(
  deviceId?: string,
  preset: ResolutionPreset = '1080p30',
): Promise<MediaStream> {
  assertMediaDevicesAvailable();
  const spec = RESOLUTION_PRESETS[preset];

  const videoConstraints: MediaTrackConstraints = {
    width: { ideal: spec.width },
    height: { ideal: spec.height },
    frameRate: { ideal: spec.fps },
    ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
  };

  try {
    return await navigator.mediaDevices.getUserMedia({
      video: videoConstraints,
      audio: false,
    });
  } catch (err) {
    if (isOverconstrainedError(err)) {
      try {
        return await navigator.mediaDevices.getUserMedia({
          video: deviceId ? { deviceId: { ideal: deviceId } } : true,
          audio: false,
        });
      } catch (retryErr) {
        throw formatMediaError(retryErr, 'Main camera');
      }
    }
    throw formatMediaError(err, 'Main camera');
  }
}

/**
 * Opens a second local camera or Continuity Camera (video-only).
 * Retries once with relaxed constraints if OverconstrainedError occurs.
 */
export async function openSecondCamera(deviceId?: string): Promise<MediaStream> {
  assertMediaDevicesAvailable();

  const videoConstraints: MediaTrackConstraints = deviceId
    ? {
        deviceId: { exact: deviceId },
        width: { ideal: 1280 },
        height: { ideal: 720 },
        frameRate: { ideal: 30 },
      }
    : {
        width: { ideal: 1280 },
        height: { ideal: 720 },
        frameRate: { ideal: 30 },
      };

  try {
    return await navigator.mediaDevices.getUserMedia({
      video: videoConstraints,
      audio: false,
    });
  } catch (err) {
    if (isOverconstrainedError(err)) {
      try {
        return await navigator.mediaDevices.getUserMedia({
          video: deviceId ? { deviceId: { ideal: deviceId } } : true,
          audio: false,
        });
      } catch (retryErr) {
        throw formatMediaError(retryErr, 'Secondary camera');
      }
    }
    throw formatMediaError(err, 'Secondary camera');
  }
}

/**
 * Opens the phone rear (or front) camera for `?mode=phone` capture.
 */
export async function openPhoneRearCamera(
  facingMode: 'environment' | 'user' = 'environment',
  includeAudio = false,
): Promise<MediaStream> {
  assertMediaDevicesAvailable();

  try {
    return await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: { ideal: facingMode },
        width: { ideal: 1280 },
        height: { ideal: 720 },
        frameRate: { ideal: 30 },
      },
      audio: includeAudio,
    });
  } catch (err) {
    if (isOverconstrainedError(err)) {
      try {
        return await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: facingMode } },
          audio: includeAudio,
        });
      } catch (retryErr) {
        throw formatMediaError(retryErr, 'Phone camera');
      }
    }
    throw formatMediaError(err, 'Phone camera');
  }
}

/**
 * Opens a browser tab / display capture stream (e.g. for VDO.Ninja) and invokes
 * `onEnded` at most once when the user stops sharing.
 */
export async function openDisplayTabCapture(onEnded?: () => void): Promise<MediaStream> {
  assertMediaDevicesAvailable(true);

  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: true,
      audio: false,
    });
  } catch (err) {
    throw formatMediaError(err, 'Tab capture');
  }

  if (onEnded) {
    let fired = false;
    const handleEnded = () => {
      if (fired) return;
      fired = true;
      onEnded();
    };

    const videoTracks = stream.getVideoTracks();
    for (const track of videoTracks) {
      track.addEventListener('ended', handleEnded, { once: true });
    }
  }

  return stream;
}

/**
 * Safely stops all tracks on a MediaStream.
 */
export function stopStream(stream: MediaStream | null | undefined): void {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // Ignore already-stopped track errors.
    }
  }
}
