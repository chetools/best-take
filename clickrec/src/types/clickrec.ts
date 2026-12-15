// ============================================================================
// 1. Core Shared Types (PROJECT.md § Interface Contracts — Section 1)
// ============================================================================

export type PipPreset = 'bottom-right' | 'swap' | 'main-only' | 'side-by-side';

/** Normalized rectangle with values in [0, 1] relative to canvas dimensions. */
export interface NormalizedRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PipLayoutState {
  preset: PipPreset;
  freeformEnabled: boolean;
  freeformRect: NormalizedRect;
}

export type TriggerMode = 'single' | 'double';

export type RecordingMode = 'clip-per-click' | 'continuous';

export type ResolutionPreset = '1080p30' | '720p30';

export type SecondarySourceKind =
  | 'none'
  | 'phone-peerjs'
  | 'phone-qr-sdp'
  | 'vdo-tab'
  | 'local-camera';

export type StorageTier = 'fs-access' | 'opfs' | 'blob';

export interface ClickerDetection {
  timeSec: number;
  peak: number;
  crestFactor: number;
  localRms: number;
}

export interface ClickerTelemetry {
  peak: number;
  crestFactor: number;
  threshold: number;
  noiseFloor: number;
  muted: boolean;
}

export interface CalibrationResult {
  recommendedCutoffHz: number;
  recommendedSensitivity: number;
  baselineRms: number;
  peakDbfs: number;
  bestCrest: number;
  sampleCount: number;
}

/** Features extracted from one transient, shared by calibration
 *  analysis and the real-time template match (dsp/clickTemplate.ts). */
export interface ClickFeatures {
  /** Peak absolute amplitude (raw PCM, 0..1). */
  peak: number;
  /** RMS over the feature window. */
  rms: number;
  /** peak / rms over the feature window. */
  crestFactor: number;
  /** Audible body of the transient, in seconds (block envelope above 20% of peak). */
  durationSec: number;
  /** Fraction of spectral energy at/above 3 kHz. */
  highBandFraction: number;
  /** Spectral centroid, Hz. */
  centroidHz: number;
  /**
   * Sustain ratio: RMS 40–90 ms after the peak divided by RMS
   * around the peak. A click (even an echoing one) has largely
   * decayed by then (≈ 0–0.5); a sustained sound — speech, rustle,
   * noise — is still going (≈ 1). Computed over a longer look than
   * the feature window; 0 when the buffer cannot show it.
   */
  sustainRatio: number;
}

/**
 * The recorded click template built by calibration: medians of the
 * student's own clicks, with the floors/ceilings the match rule
 * enforces. Detection with a template is a match on level + spectrum
 * + shape, not the old level/crest-only trigger.
 */
export interface ClickTemplate {
  version: 2;
  clickCount: number;
  peakMedian: number;
  peakFloor: number;
  peakCeiling: number;
  highBandFractionMedian: number;
  highBandFractionMin: number;
  centroidMedianHz: number;
  centroidMinHz: number;
  crestMedian: number;
  crestMin: number;
  durationMedianSec: number;
  durationMaxSec: number;
  /**
   * The click's measured ring time in the calibration room: how
   * long after onset the loudest calibration click's energy took
   * to fall back to the room's noise floor (milliseconds).
   * Version-1 templates (built before decay was measured) have no
   * such figure; they are not accepted for monitoring — the
   * student recalibrates so the decay can be measured.
   */
  decayMeasuredMs: number;
  /**
   * The guard applied after every click onset in a monitored
   * session: kept spans resume only once onset + decayMs has
   * passed, so the click and its echo sit entirely in discarded
   * media. decayMeasuredMs with a safety margin, capped.
   */
  decayMs: number;
  /**
   * The highest sustain ratio a candidate may have and still
   * match: built from the calibration clicks' own sustain ratios
   * (their max, widened, floored and capped). A sustained sound's
   * onset — the only candidate a sustained sound can produce, as
   * the detector re-arms only after quiet — fails this axis.
   */
  sustainMaxRatio: number;
}

/** What the two-step (clicks + speech) calibration produces. */
export interface CalibrationOutcome {
  result: CalibrationResult;
  template: ClickTemplate | null;
  separationOk: boolean;
  separationMessage: string;
  clickCount: number;
}

export interface PhoneStatusPacket {
  type: 'status';
  recording: boolean;
  armed: boolean;
  /** The one recording workflow: monitoring (see combined/monitoring.ts). */
  mode: 'monitoring';
  elapsedMs: number;
  clipNumber: number;
  markerCount: number;
  timestamp: number;
}

export interface ContinuousMarker {
  id: string;
  timeSec: number;
  source: 'auto' | 'manual';
  crestFactor?: number;
  peak?: number;
}

export interface SavedClipRecord {
  id: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  durationMs: number;
  tier: StorageTier;
  createdAt: number;
  downloadUrl?: string;
  opfsPath?: string;
  markerCount?: number;
  clickCutJsonFilename?: string;
  clickCutJsonUrl?: string;
}

// ============================================================================
// ClickCut Interop Types (exact match to clickcut/src/types/project.ts)
// ============================================================================

export type ClickCutSortMode = 'obs_filename' | 'file_modified' | 'manual';

export type ClickCutSegmentRule = 'bookends' | 'alternating' | 'manual_only';

export type ClickCutPaddingMode = 'symmetric-all' | 'edge-only' | 'asymmetric';

export interface ClickCutMarker {
  id: string;
  time: number; // seconds from take start
  source: 'auto' | 'manual';
  crestFactor?: number;
  peak?: number;
}

export interface ClickCutSegment {
  id: string;
  start: number; // raw boundary time in seconds
  end: number;
  role: 'bookend-start' | 'middle' | 'bookend-end';
  excluded: boolean;
  userOverride?: boolean;
}

export interface ClickCutSettings {
  segmentRule: ClickCutSegmentRule;
  paddingMode: ClickCutPaddingMode;
  globalClickPaddingSec: number;
  preClickPaddingSec: number;
  postClickPaddingSec: number;
  defaultHpfCutoffHz: number;
  defaultAudioTrackIndex: number;
}

export interface ClickCutTake {
  filename: string;
  fileSize: number;
  selectedAudioTrackIndex: number;
  sensitivity: number;
  hpfCutoffHz: number;
  clickPaddingSec: number;
  markers: ClickCutMarker[];
  segments: ClickCutSegment[];
}

export interface ClickCutSerializedSession {
  version: 1;
  savedAt: number;
  sortMode: ClickCutSortMode;
  trimApplied: boolean;
  settings: ClickCutSettings;
  takes: ClickCutTake[];
}

// ============================================================================
// 2. M2 ↔ M5 Supporting Contract Types (DSP, Audio, Trigger FSM)
// ============================================================================

export interface RealtimeClickerConfig {
  sampleRate: number;
  cutoffHz?: number;
  sensitivity?: number;
  baselineRms?: number;
  /**
   * Recorded click template. When set, a candidate transient is
   * emitted only if it matches the template (level + spectrum +
   * shape); when null, the legacy level/crest trigger applies (used
   * before any calibration exists — monitoring itself is gated on a
   * template calibration).
   */
  template?: ClickTemplate | null;
}

export interface TriggerFsmConfig {
  mode: TriggerMode;
  cooldownMs: number;
  doubleClickWindowMs?: number;
  armed: boolean;
}

export type TriggerReason =
  | 'triggered'
  | 'disarmed'
  | 'cooldown'
  | 'awaiting-second';

export interface TriggerResult {
  triggered: boolean;
  reason: TriggerReason;
}

export interface TriggerFsmState {
  armed: boolean;
  awaitingSecond: boolean;
  cooldownRemainingMs: number;
}

export type ChimeKind = 'start' | 'stop' | 'marker';

export interface CalibrationPcmCapture {
  pcm: Float32Array;
  sampleRate: number;
}

// ============================================================================
// 3. M3 ↔ M5 Supporting Contract Types (Layout, Compositor, Sources, WebRTC)
// ============================================================================

export interface VideoDimensions {
  width: number;
  height: number;
}

export interface LayoutDrawOp {
  source: 'main' | 'sub';
  sx: number;
  sy: number;
  sw: number;
  sh: number;
  dx: number;
  dy: number;
  dw: number;
  dh: number;
  border?: boolean;
}

export type PipHitTarget = 'none' | 'body' | 'nw' | 'ne' | 'sw' | 'se';

export type SdpPayloadType = 'offer' | 'answer';

export interface SdpPayload {
  type: SdpPayloadType;
  sdp: string;
}

export type PeerConnectionStatus =
  | 'idle'
  | 'connecting'
  | 'waiting'
  | 'connected'
  | 'disconnected'
  | 'error';

export interface CustomPeerServerConfig {
  host: string;
  port?: number;
  path?: string;
  secure?: boolean;
}

export interface MediaDeviceLists {
  cameras: MediaDeviceInfo[];
  microphones: MediaDeviceInfo[];
}

// ============================================================================
// 4. M4 ↔ M5 Supporting Contract Types (Recorder, Storage, Export)
// ============================================================================

export type RecordingExtension = 'mp4' | 'webm';

export interface NegotiatedMime {
  mimeType: string;
  extension: RecordingExtension;
  codecLabel: string;
}

export interface WritableRecordingHandle {
  tier: StorageTier;
  filename: string;
  write(chunk: Blob): Promise<void>;
  close(): Promise<{ sizeBytes: number; downloadUrl?: string; opfsPath?: string }>;
  abort(): Promise<void>;
  /**
   * Optional: tells the handle the recording's true active duration before
   * close(), so close() can repair the container's duration metadata
   * (Chrome's MediaRecorder writes broken mvhd/mdhd durations for MP4 and
   * no Duration element for WebM) in the finished file.
   */
  setDurationHint?(mimeType: string, durationMs: number): void;
}

export interface SmallTextFileResult {
  downloadUrl?: string;
  savedToDisk: boolean;
}

export interface RecordingStopResult {
  sizeBytes: number;
  durationMs: number;
  downloadUrl?: string;
  opfsPath?: string;
  mimeType: string;
}

export interface ClickCutExportOptions {
  filename: string;
  fileSize: number;
  durationSec: number;
  markers: ContinuousMarker[];
  hpfCutoffHz: number;
  sensitivity: number;
}

// ============================================================================
// Shared Constants
// ============================================================================

export interface ResolutionSpec {
  width: number;
  height: number;
  fps: number;
  label: string;
}

export const RESOLUTION_PRESETS: Record<ResolutionPreset, ResolutionSpec> = {
  '1080p30': { width: 1920, height: 1080, fps: 30, label: '1080p 30fps' },
  '720p30': { width: 1280, height: 720, fps: 30, label: '720p 30fps' },
};

export const DEFAULT_CLICKCUT_SETTINGS: ClickCutSettings = {
  segmentRule: 'alternating',
  paddingMode: 'symmetric-all',
  globalClickPaddingSec: 0.25,
  preClickPaddingSec: 0.25,
  postClickPaddingSec: 0.25,
  defaultHpfCutoffHz: 5000,
  defaultAudioTrackIndex: 0,
};
