/**
 * Audio-readiness flows for the studio (used by App.tsx).
 *
 * The audio engine starts lazily: historically it only initialised
 * when the clicker was armed, so choosing a microphone from a cold
 * state merely stored the selection and the Recording audio waveform
 * stayed on its idle line, and Start Recording could build a stream
 * with no audio track at all. These helpers make both entry points
 * initialise the engine first:
 *
 * - `applyMicSelection`: a microphone choice starts the engine with
 *   that device when it is not running yet; when it is running, the
 *   choice is a live device switch.
 * - `buildStreamAfterAudioInit`: recording start initialises audio
 *   (with the selected microphone) before the recording stream is
 *   built, and yields no stream at all when the microphone cannot be
 *   opened, so the caller can refuse to record instead of silently
 *   producing a video-only clip.
 */

export interface MicSelectionDeps {
  /** True once the audio engine has been initialised. */
  isAudioReady: () => boolean;
  /** Live device switch on the running engine. */
  setMicDevice: (deviceId: string) => Promise<void>;
  /** Engine initialiser (the App's ensureAudio): resolves false when
   * the microphone could not be opened; it reports the error itself. */
  ensureAudio: (deviceId?: string) => Promise<boolean>;
  onSwitchError: (err: unknown) => void;
  onSwitchSuccess: () => void;
}

export async function applyMicSelection(
  deviceId: string,
  deps: MicSelectionDeps,
): Promise<void> {
  if (!deviceId) return;
  if (!deps.isAudioReady()) {
    await deps.ensureAudio(deviceId);
    return;
  }
  try {
    await deps.setMicDevice(deviceId);
    deps.onSwitchSuccess();
  } catch (err) {
    deps.onSwitchError(err);
  }
}

export interface RecordingStreamDeps {
  /** Engine initialiser (the App's ensureAudio), as above. */
  ensureAudio: (deviceId?: string) => Promise<boolean>;
  /** The currently selected microphone device id ('' for default). */
  micDeviceId: string;
  /** Builds the stream to record; only called once audio is ready. */
  buildStream: () => MediaStream;
}

export async function buildStreamAfterAudioInit(
  deps: RecordingStreamDeps,
): Promise<MediaStream | null> {
  const ok = await deps.ensureAudio(deps.micDeviceId || undefined);
  if (!ok) return null;
  return deps.buildStream();
}
