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
  swapped?: boolean;
}

export type ResolutionPreset = '1080p30' | '720p30';

/** Manual recording phases in the Record panel. */
export type RecordingPhase = 'idle' | 'recording' | 'paused';

export type SecondarySourceKind =
  | 'none'
  | 'phone-peerjs'
  | 'phone-qr-sdp'
  | 'vdo-tab'
  | 'local-camera';

export type StorageTier = 'fs-access' | 'opfs' | 'blob';

export interface PhoneStatusPacket {
  type: 'status';
  recording: boolean;
  armed: boolean;
  /** The one recording workflow: manual recording from the Record panel. */
  mode: 'manual';
  elapsedMs: number;
  clipNumber: number;
  markerCount: number;
  timestamp: number;
}

export interface ContinuousMarker {
  id: string;
  timeSec: number;
  source: 'manual';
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



export interface ClickCutMarker {
  id: string;
  time: number; // seconds from take start
  source: 'manual';
}

export interface ClickCutSegment {
  id: string;
  start: number; // raw boundary time in seconds
  end: number;
  role: 'middle';
  excluded: boolean;
  userOverride?: boolean;
}

export interface ClickCutSettings {
  defaultAudioTrackIndex: number;
}

export interface ClickCutTake {
  filename: string;
  fileSize: number;
  selectedAudioTrackIndex: number;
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
// 2. Supporting Contract Types (Layout, Compositor, Sources, WebRTC)
// ============================================================================

export type ChimeKind = 'start' | 'stop' | 'marker';

// ============================================================================
// (continued)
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
  defaultAudioTrackIndex: 0,
};
