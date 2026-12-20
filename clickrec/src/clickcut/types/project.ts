import type { CleanMainStatus, TakePipSnapshot } from '../../combined/project';
import type {
  ImageTransform,
  SerializedTakeOverlay,
  TakeImageOverlay,
} from './images';

export type SortMode = 'obs_filename' | 'file_modified' | 'manual';
export type ExportMode = 'smart_cut' | 'compatibility';

export interface AudioTrackInfo {
  trackIndex: number;
  id: number;
  codec: string;
  sampleRate: number;
  channels: number;
  language: string | null;
  name: string | null;
}

export interface Marker {
  id: string;
  time: number; // seconds from take start
  source: 'manual';
}

export interface Segment {
  id: string;
  start: number; // raw boundary time in seconds
  end: number;
  role: 'bookend-start' | 'middle' | 'bookend-end';
  excluded: boolean;
  userOverride?: boolean;
}

export interface StreamInfo {
  videoCodec: string;
  videoCodecString: string;
  width: number;
  height: number;
  fps: number;
  colorSpace?: VideoColorSpaceInit;
  rotation: number;
  descriptionHex: string;
  audioCodec: string;
  sampleRate: number;
  channels: number;
  audioTracks: AudioTrackInfo[];
}

export type ScanStatus = 'pending' | 'scanning' | 'ready' | 'error';

export interface Take {
  id: string;
  file: File;
  filename: string;
  fileSize: number;
  container: 'mp4' | 'mkv';
  duration: number;
  obsTimestamp: number | null; // parsed from YYYY-MM-DD HH-MM-SS
  lastModified: number;
  streamInfo: StreamInfo;
  selectedAudioTrackIndex: number; // 0 = Track 1
  markers: Marker[];
  segments: Segment[];
  waveformPeaks: Float32Array; // interleaved min/max pairs at 40 pairs/sec
  scanStatus: ScanStatus;
  scanProgress: number;
  scanError?: string;
  /** 'video' by default (absent on legacy takes); 'image' for standalone slides. */
  kind?: 'video' | 'image';
  imageFilename?: string;
  imageTransform?: ImageTransform;
  naturalWidth?: number;
  naturalHeight?: number;
  overlays?: TakeImageOverlay[];
  cleanMainFile?: File | null;
  cleanMainStatus?: CleanMainStatus;
  pipHistory?: TakePipSnapshot[];
  recordedAt?: number;
}

export interface ProjectSettings {
  defaultAudioTrackIndex: number;
}

export interface ProjectState {
  takes: Take[];
  activeTakeId: string | null;
  selectedMarkerId: string | null;
  selectedOverlayId: string | null;
  sortMode: SortMode;
  trimApplied: boolean;
  settings: ProjectSettings;
}

export interface KeptInterval {
  takeId: string;
  segmentId: string;
  start: number;
  end: number;
}

export interface MasterSlice {
  takeId: string;
  segmentId: string | null;
  sourceStart: number;
  sourceEnd: number;
  masterStart: number;
  masterEnd: number;
  excluded: boolean;
}

export interface CompatibilityReport {
  smartCutCompatible: boolean;
  reasons: string[];
  warnings: string[];
  mismatchedTakeIds: string[];
  requiresInBandParamSets: boolean;
}

export interface PreflightResult {
  compatible: boolean;
  recommendedMode: ExportMode;
  reasons: string[];
  warnings: string[];
  encoderSupported: boolean;
  encoderMatchedConfig: boolean;
  requiresInBandParamSets: boolean;
  usedSoftwareFallback: boolean;
  usedWasmAac: boolean;
  testedCodecString: string;
}

export interface ExportProgress {
  phase: 'preflight' | 'video' | 'audio' | 'finalizing';
  progress: number; // 0..1
  detail: string;
  copiedFrames: number;
  reencodedFrames: number;
}

export interface ExportResult {
  mode: ExportMode;
  copiedFrames: number;
  reencodedFrames: number;
  copyRatio: number;
  outputBytes: number;
  elapsedMs: number;
  usedAvc3: boolean;
  usedHev1: boolean;
  usedWasmAac: boolean;
  durationSec: number;
  destination: 'file_picker' | 'opfs_download' | 'memory_download';
  blob?: Blob;
  opfsFilename?: string;
}

export interface SerializedTakeState {
  filename: string;
  fileSize: number;
  selectedAudioTrackIndex: number;
  markers: Marker[];
  segments: Segment[];
  kind?: 'video' | 'image';
  duration?: number;
  imageFilename?: string;
  imageTransform?: ImageTransform;
  naturalWidth?: number;
  naturalHeight?: number;
  overlays?: SerializedTakeOverlay[];
}

export interface SerializedProjectSession {
  version: 1;
  savedAt: number;
  sortMode: SortMode;
  trimApplied: boolean;
  settings: ProjectSettings;
  takes: SerializedTakeState[];
}
