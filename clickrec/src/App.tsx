import { useCallback, useEffect, useRef, useState } from 'react';
import { Folder } from 'lucide-react';
import type {
  NormalizedRect,
  PeerConnectionStatus,
  PhoneStatusPacket,
  PipLayoutState,
  PipPreset,
  RecordingPhase,
  ResolutionPreset,
  StorageTier,
} from './types/clickrec';
import {
  detectBestActiveMicrophone,
  rankMicrophonesForAutoSelect,
} from './audio/micAutoSelect';
import { AudioEngine } from './audio/audioEngine';
import {
  applyMicSelection,
  buildStreamAfterAudioInit,
} from './audio/audioReadiness';
import { PipCompositor } from './video/compositor';
import { DEFAULT_PIP_RECT, loadPipLayout, savePipLayout } from './layout/pipLayout';
import {
  listMediaDevices,
  openDisplayTabCapture,
  openMainCamera,
  openSecondCamera,
  stopStream,
} from './sources/cameraSources';
import { findIriunCamera } from './sources/vdoNinja';
import { PhoneHostSession } from './webrtc/signaling';
import { resolveWebRtcToggle } from './webrtc/phoneSourceState';
import { buildPhoneConnectUrl, parsePhoneConnectUrl } from './webrtc/qrCodec';
import { SourceStreamCache, type CachedSourceKind } from './sources/sourceStreams';
import { RecorderEngine } from './recording/recorderEngine';
import {
  negotiateCleanMainWebmMime,
  negotiateWebmRecorderMime,
} from './recording/mimeNegotiator';
import { StorageSinkManager } from './storage/storageSink';
import {
  loadDirectoryHandle,
  loadWorkspaceHandle,
  saveDirectoryHandle,
  saveWorkspaceHandle,
} from './storage/directoryStore';
import {
  isStandaloneHomeworkFolder,
  listHomeworkSubfolders,
  queryDirPermission,
} from './storage/workspaceFolders';
import { buildClickCutProjectJson } from './export/clickcutExport';
import { WakeLockManager } from './utils/wakeLock';
import { PreviewStage } from './components/PreviewStage';
import { SourcePanel, type SourceKindUi } from './components/SourcePanel';
import { FolderSetupModal } from './components/FolderSetupModal';
import { PhoneConnectModal } from './components/PhoneConnectModal';
import { AudioPanel } from './components/AudioPanel';
import { RecordingPanel } from './components/RecordingPanel';
import { AudioWaveform } from './components/AudioWaveform';
import { ClassroomFeedbackHud } from './components/ClassroomFeedbackHud';
import { PhoneCameraView } from './components/PhoneCameraView';
import {
  ClickCutPanel,
  type DualExportFilesPrep,
  type ImportedImageResult,
  type PanelTakeInput,
} from './clickcut/PanelApp';
import { applyEditorSessionToManifest } from './clickcut/editorBridge';
import type { SerializedProjectSession } from './clickcut/types/project';
import SavedClipsFooter from './components/SavedClipsFooter';
import { StudioSidebarHeader } from './components/StudioSidebarHeader';
import { ToastStack } from './components/ToastStack';
import { useToastQueue } from './hooks/useToastQueue';
import { assessFolderGate, startRecordingBlockReason } from './combined/folderGate';
import {
  allocateTakeNumber,
  CLEAN_MAIN_FOLDER_NAME,
  checkFormatLock,
  createProjectManifest,
  IMAGES_FOLDER_NAME,
  loadProject,
  rebuildProjectFromScan,
  saveProject,
  takeIdentity,
  updateTake,
  writeFileAtomic,
  type CleanMainStatus,
  type ProjectFormat,
  type ProjectManifest,
  type TakePipSnapshot,
} from './combined/project';
import {
  closedNameForBase,
  companionNameForBase,
  intermediateNameForBase,
  recordingBaseName,
} from './combined/takeNaming';
import { DELETED_FOLDER_NAME, moveFileToDeleted } from './combined/moveToDeleted';
import { countCuts, deleteTakeImpact, removeTakeSegments } from './combined/editState';
import { fingerprint, fingerprintBlob, matchFilesToTakes } from './combined/identity';
import {
  closedFileFor,
  formatHomeworkExportName,
  formatMainOnlyExportName,
  intermediateFileFor,
  nextExportName,
  nextExportNumber,
  sanitizeExportBaseName,
} from './combined/lifecycle';
import {
  closeCleanMainTakeInStore,
  closeTakeBlobInStore,
  reconcileAndRecoverCleanMain,
  reconcileStuckIntermediates,
  recoverOrphansBlobInStore,
  registerIntermediateTake,
  type CloseBlobFn,
  type ProbeMp4Fn,
} from './combined/closeTake';
import {
  closeIntermediateToMp4Async,
  probeDurationSec,
  readEmbeddedTakeId,
} from './combined/transcode';
import { FsProjectStore } from './combined/fsProjectStore';
import { newStableId } from './combined/project';
import {
  formatCompactRecordedAt,
  formatFullRecordedAt,
} from './combined/recordedTime';

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error ? err.message : fallback;
}

export function App() {
  const parsedUrl = parsePhoneConnectUrl(
    typeof window !== 'undefined' ? window.location.href : '',
  );
  if (parsedUrl.isPhoneMode) {
    return <PhoneCameraView />;
  }
  return <DesktopStudio />;
}

function DesktopStudio() {
  // ----- Engine instances (created once) -----
  const compositorRef = useRef<PipCompositor | null>(null);
  const audioRef = useRef<AudioEngine | null>(null);
  const recorderRef = useRef<RecorderEngine | null>(null);
  const sinkRef = useRef<StorageSinkManager | null>(null);
  const cleanRecorderRef = useRef<RecorderEngine | null>(null);
  const cleanSinkRef = useRef<StorageSinkManager | null>(null);
  const hostRef = useRef<PhoneHostSession | null>(null);
  const wakeLockRef = useRef<WakeLockManager | null>(null);

  if (!recorderRef.current) recorderRef.current = new RecorderEngine();
  if (!sinkRef.current) sinkRef.current = new StorageSinkManager();
  if (!cleanRecorderRef.current) cleanRecorderRef.current = new RecorderEngine();
  if (!cleanSinkRef.current) cleanSinkRef.current = new StorageSinkManager();
  if (!wakeLockRef.current) wakeLockRef.current = new WakeLockManager();

  // ----- Media element / stream refs -----
  const canvasElRef = useRef<HTMLCanvasElement | null>(null);
  const mainVideoRef = useRef<HTMLVideoElement | null>(null);
  const subVideoRef = useRef<HTMLVideoElement | null>(null);
  const mainStreamRef = useRef<MediaStream | null>(null);
  // Per-source stream cache: switching the selected secondary source never
  // tears down the other sources; each kind keeps its live stream here and
  // re-attaches it to the sub-video element when selected again.
  const subStreamsRef = useRef<SourceStreamCache | null>(null);
  if (!subStreamsRef.current) subStreamsRef.current = new SourceStreamCache();
  const subOwnedRef = useRef(new Map<CachedSourceKind, MediaStream>());
  const sourceKindRef = useRef<SourceKindUi | 'none'>('none');

  // ----- UI state -----
  const [layout, setLayout] = useState<PipLayoutState>(() => loadPipLayout());
  const layoutRef = useRef(layout);
  layoutRef.current = layout;

  const [resolution, setResolution] = useState<ResolutionPreset>('1080p30');
  const resolutionRef = useRef(resolution);
  resolutionRef.current = resolution;

  const [cameras, setCameras] = useState<MediaDeviceInfo[]>([]);
  const [microphones, setMicrophones] = useState<MediaDeviceInfo[]>([]);
  const [mainDeviceId, setMainDeviceId] = useState('');
  const mainDeviceIdRef = useRef('');
  const [secondDeviceId, setSecondDeviceId] = useState('');
  const [micDeviceId, setMicDeviceId] = useState('');
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [sourceKind, setSourceKind] = useState<SourceKindUi | 'none'>('none');
  const [sourceNote, setSourceNote] = useState<string | null>(null);
  const [vdoCaptured, setVdoCaptured] = useState(false);

  const [audioError, setAudioError] = useState<string | null>(null);
  const audioReadyRef = useRef(false);
  const [autoDetectedMic, setAutoDetectedMic] = useState(false);
  const userSelectedMicRef = useRef(false);

  // ----- Manual recording (the one recording workflow) -----
  const [recordPhase, setRecordPhase] = useState<RecordingPhase>('idle');
  const recordPhaseRef = useRef<RecordingPhase>('idle');
  const [elapsedMs, setElapsedMs] = useState(0);
  const recordingTakeRef = useRef<{
    id: string;
    base: string;
    intermediateFile: string;
    closedFile: string;
    cleanMainFile: string;
    cleanMainIntermediateFile: string;
    cleanMainActive: boolean;
    cleanMainFailed: boolean;
    sawSecondary: boolean;
    pipHistory: TakePipSnapshot[];
    /** True once the take stands registered in project.json. */
    registered: boolean;
  } | null>(null);
  /** The counter number of the most recent take (phone status). */
  const lastTakeNumberRef = useRef(1);
  const [storageTier, setStorageTier] = useState<StorageTier>('blob');
  const [directoryName, setDirectoryName] = useState<string | null>(null);
  const [folderPermissionPending, setFolderPermissionPending] = useState(false);
  const [folderError, setFolderError] = useState<string | null>(null);
  const [folderBlocked, setFolderBlocked] = useState(false);
  const [folderSelected, setFolderSelected] = useState(false);
  const folderSelectedRef = useRef(false);
  const markFolderSelected = useCallback(() => {
    folderSelectedRef.current = true;
    setFolderSelected(true);
  }, []);
  const [recordError, setRecordError] = useState<string | null>(null);
  // ----- Combined BestTake Record app (Record / Cut & Export) -----
  const [activePanel, setActivePanel] = useState<'record' | 'cutexport'>('record');
  const activePanelRef = useRef(activePanel);
  activePanelRef.current = activePanel;
  const handleModeChange = useCallback((mode: 'record' | 'cutexport') => {
    setActivePanel(mode);
  }, []);
  const [panelTakes, setPanelTakes] = useState<PanelTakeInput[]>([]);
  const [imageFiles, setImageFiles] = useState<Map<string, File>>(() => new Map());
  /**
   * Record-panel rows for every manifest take (including ones whose
   * file is missing), parallel to panelTakes' editing inputs.
   */
  const [recordTakes, setRecordTakes] = useState<
    Array<{
      id: string;
      title: string;
      closedFileName: string;
      durationSec: number;
      createdAt?: number;
      missing: boolean;
      status?: 'intermediate' | 'closed' | 'recovered';
    }>
  >([]);
  const [closingTakeIds, setClosingTakeIds] = useState<string[]>([]);
  const [projectNotice, setProjectNotice] = useState<string | null>(null);
  const [projectSummary, setProjectSummary] = useState<{
    folderName: string;
    lastSaved: number;
    takeCount: number;
    cutCount: number;
  } | null>(null);
  const [existingExportNames, setExistingExportNames] = useState<string[]>([]);
  const [projectKey, setProjectKey] = useState<string>('none');
  const [recoveredTakes, setRecoveredTakes] = useState<Array<{ id: string; closedFile: string }>>([]);
  const projectRef = useRef<ProjectManifest | null>(null);
  const manifestQueueRef = useRef<Promise<unknown>>(Promise.resolve());
  const { toasts, pushToast, dismissToast } = useToastQueue();
  /**
   * The take ids the editor panel has been seeded with for the
   * current project — the set the editor-session bridge treats as
   * authoritative (see clickcut/editorBridge.ts).
   */
  const editorSeededIdsRef = useRef<Set<string>>(new Set());

  const [phoneModalOpen, setPhoneModalOpen] = useState(false);
  const [phoneStatus, setPhoneStatus] = useState('Not connected');
  const [phoneConnState, setPhoneConnState] = useState<PeerConnectionStatus>('idle');
  const [phoneHasStream, setPhoneHasStream] = useState(false);
  const [phonePairingError, setPhonePairingError] = useState<string | null>(null);
  const [peerUrl, setPeerUrl] = useState<string | null>(null);
  const phoneTrackCleanupRef = useRef<(() => void) | null>(null);
  const peerRequestSeqRef = useRef(0);
  const phoneConnected = phoneConnState === 'connected' && phoneHasStream;

  const workspaceHandleRef = useRef<FileSystemDirectoryHandle | null>(null);
  const [workspaceName, setWorkspaceName] = useState<string | null>(null);
  const [workspacePending, setWorkspacePending] = useState(false);
  const [workspaceSubfolders, setWorkspaceSubfolders] = useState<string[]>([]);
  const [folderModalOpen, setFolderModalOpen] = useState(false);
  const [folderModalBusy, setFolderModalBusy] = useState(false);

  // ----- Helpers -----
  const getAudio = useCallback((): AudioEngine => {
    if (!audioRef.current) audioRef.current = new AudioEngine();
    return audioRef.current;
  }, []);

  const snapshotCurrentPip = useCallback(
    (timeSec: number, hasSecondaryOverride?: boolean): TakePipSnapshot => {
      const cur = compositorRef.current?.getLayout() ?? layoutRef.current;
      const subSrc = subVideoRef.current?.srcObject;
      const subLive =
        typeof MediaStream !== 'undefined' &&
        subSrc instanceof MediaStream &&
        subSrc.getVideoTracks().some((tr) => tr.readyState === 'live');
      const hasSecondary =
        hasSecondaryOverride ??
        Boolean(compositorRef.current?.hasActiveSecondarySource() || subLive);
      const effectivePreset: TakePipSnapshot['preset'] =
        cur.preset === 'swap' ? 'bottom-right' : cur.preset;
      const effectiveSwapped =
        cur.preset === 'swap' ? !Boolean(cur.swapped) : Boolean(cur.swapped);
      return {
        timeSec: Math.max(0, Math.round(timeSec * 1000) / 1000),
        preset: effectivePreset,
        freeformRect: { ...cur.freeformRect },
        swapped: effectiveSwapped,
        hasSecondary,
      };
    },
    [],
  );

  const showSubStream = useCallback(
    (stream: MediaStream | null) => {
      if (subVideoRef.current) {
        subVideoRef.current.srcObject = stream;
        if (stream) subVideoRef.current.play().catch(() => {});
      }
      if (recordingTakeRef.current && recordPhaseRef.current !== 'idle') {
        const hasLive =
          stream !== null &&
          stream.getVideoTracks().some((tr) => tr.readyState === 'live');
        if (hasLive) {
          recordingTakeRef.current.sawSecondary = true;
        }
        const tSec = (recorderRef.current?.getActiveElapsedMs() ?? 0) / 1000;
        recordingTakeRef.current.pipHistory.push(
          snapshotCurrentPip(tSec, hasLive),
        );
      }
    },
    [snapshotCurrentPip],
  );

  const getHost = useCallback((): PhoneHostSession => {
    if (!hostRef.current) {
      const host = new PhoneHostSession();
      host.onRemoteStream((stream) => {
        phoneTrackCleanupRef.current?.();
        phoneTrackCleanupRef.current = null;
        // Cache the phone stream under its own kind; show it only when Phone
        // is the selected source, and never disturb the other sources.
        subStreamsRef.current?.set('phone', stream);
        if (sourceKindRef.current === 'phone') {
          showSubStream(stream);
        }
        if (stream) {
          const tracks =
            typeof stream.getVideoTracks === 'function' ? stream.getVideoTracks() : [];
          if (tracks.length > 0) {
            const onTrackEnded = () => {
              if (!subStreamsRef.current?.has('phone')) {
                setPhoneHasStream(false);
                setPhoneStatus('Disconnected');
                if (sourceKindRef.current === 'phone') {
                  showSubStream(null);
                }
              }
            };
            for (const track of tracks) {
              track.addEventListener('ended', onTrackEnded);
            }
            phoneTrackCleanupRef.current = () => {
              for (const track of tracks) {
                track.removeEventListener('ended', onTrackEnded);
              }
            };
          }
          setPhoneHasStream(true);
          setPhoneStatus('Connected');
          setPhonePairingError(null);
          // Pairing succeeded: close the pairing modal immediately and
          // return to the main studio view (Phone source stays toggled on).
          setPhoneModalOpen(false);
        } else {
          setPhoneHasStream(false);
        }
      });
      host.onConnectionState((state) => {
        setPhoneConnState(state);
        const label =
          state === 'idle'
            ? 'Not connected'
            : state === 'waiting'
              ? 'Waiting for phone'
              : state === 'connecting'
                ? 'Connecting'
                : state === 'connected'
                  ? 'Connected'
                  : state === 'disconnected'
                    ? 'Disconnected'
                    : 'Connection failed';
        setPhoneStatus(label);
      });
      hostRef.current = host;
    }
    return hostRef.current;
  }, [showSubStream]);

  /**
   * Caches a stream under its source kind and shows it when that kind is the
   * selected source. Replacing a kind's own locally-owned stream (local
   * camera / tab capture) stops the replaced stream; the phone stream is
   * owned by the host session and is never stopped here.
   */
  const attachSubStream = useCallback(
    (stream: MediaStream | null, kind: CachedSourceKind, owned: boolean) => {
      const cache = subStreamsRef.current;
      if (owned) {
        const previous = subOwnedRef.current.get(kind);
        if (previous && previous !== stream) {
          stopStream(previous);
        }
        if (stream) subOwnedRef.current.set(kind, stream);
        else subOwnedRef.current.delete(kind);
      }
      cache?.set(kind, stream);
      if (sourceKindRef.current === kind) {
        showSubStream(stream);
      }
    },
    [showSubStream],
  );

  const refreshDevices = useCallback(async (preferredMainId?: string) => {
    const lists = await listMediaDevices();
    setCameras(lists.cameras);
    setMicrophones(lists.microphones);
    if (lists.cameras.length > 0) {
      const match =
        (preferredMainId &&
          lists.cameras.find((c) => c.deviceId === preferredMainId)?.deviceId) ||
        mainDeviceIdRef.current ||
        lists.cameras[0].deviceId;
      mainDeviceIdRef.current = match;
      setMainDeviceId(match);
      setSecondDeviceId((prev) =>
        prev && lists.cameras.some((c) => c.deviceId === prev)
          ? prev
          : lists.cameras[1]?.deviceId || lists.cameras[0].deviceId,
      );
    }
    if (lists.microphones.length > 0) {
      const ranked = rankMicrophonesForAutoSelect(lists.microphones);
      const preferredMicId = ranked[0]?.deviceId ?? lists.microphones[0].deviceId;
      setMicDeviceId((prev) =>
        prev && lists.microphones.some((m) => m.deviceId === prev)
          ? prev
          : preferredMicId,
      );
    }
    return lists;
  }, []);

  const ensureAudio = useCallback(
    async (micId?: string): Promise<boolean> => {
      const audio = getAudio();
      try {
        await audio.init(micId || undefined);
        audioReadyRef.current = true;
        setAudioError(null);
        return true;
      } catch (err) {
        setAudioError(
          `Microphone error: ${errorMessage(err, 'unable to open the microphone.')}`,
        );
        return false;
      }
    },
    [getAudio],
  );

  // ----- Studio bootstrap -----
  useEffect(() => {
    const compositor = new PipCompositor();
    compositorRef.current = compositor;
    if (canvasElRef.current) compositor.attachCanvas(canvasElRef.current);
    compositor.setSources(mainVideoRef.current, subVideoRef.current);
    compositor.setLayout(layoutRef.current);
    compositor.setResolution(resolutionRef.current);
    compositor.start();

    setStorageTier(sinkRef.current?.getActiveTier() ?? 'blob');

    let cancelled = false;
    let detachGestureWake = () => {};

    const initCameras = async () => {
      try {
        const stream = await openMainCamera(undefined, resolutionRef.current);
        if (cancelled) {
          stopStream(stream);
          return;
        }
        mainStreamRef.current = stream;
        if (mainVideoRef.current) {
          mainVideoRef.current.srcObject = stream;
          mainVideoRef.current.play().catch(() => {});
        }
        setCameraError(null);
        const trackDeviceId = stream.getVideoTracks()[0]?.getSettings().deviceId;
        await refreshDevices(trackDeviceId).catch(() => {});
      } catch (err) {
        if (cancelled) return;
        setCameraError(errorMessage(err, 'Unable to open the main camera.'));
        await refreshDevices().catch(() => {});
      }
    };

    const initMicrophone = async () => {
      try {
        const lists = await listMediaDevices();
        if (cancelled || lists.microphones.length === 0) return;
        setMicrophones(lists.microphones);

        const best = await detectBestActiveMicrophone(lists.microphones, {
          sampleWindowMs: 110,
        });
        if (cancelled || !best) return;

        if (!userSelectedMicRef.current) {
          setMicDeviceId(best.deviceId);
          setAutoDetectedMic(true);
        }

        if (best.active) {
          if (!userSelectedMicRef.current) {
            void ensureAudio(best.deviceId);
          }
          return;
        }

        // Autoplay-suspended AudioContext requires a user gesture before resuming
        // when no mic signal was measured during startup; initialize on first gesture.
        const onGesture = () => {
          detachGestureWake();
          if (!cancelled && !audioReadyRef.current) {
            void ensureAudio(userSelectedMicRef.current ? undefined : best.deviceId);
          }
        };
        detachGestureWake = () => {
          window.removeEventListener('pointerdown', onGesture);
          window.removeEventListener('keydown', onGesture);
        };
        window.addEventListener('pointerdown', onGesture, { once: true });
        window.addEventListener('keydown', onGesture, { once: true });
      } catch {
        // Startup mic probe is best-effort; recording start re-initializes audio.
      }
    };

    void (async () => {
      await initCameras();
      if (!cancelled) await initMicrophone();
    })();

    const onDeviceChange = () => {
      void refreshDevices().catch(() => {});
    };
    navigator.mediaDevices?.addEventListener?.('devicechange', onDeviceChange);

    return () => {
      cancelled = true;
      detachGestureWake();
      navigator.mediaDevices?.removeEventListener?.('devicechange', onDeviceChange);
      compositor.dispose();
      stopStream(mainStreamRef.current);
      for (const owned of subOwnedRef.current.values()) {
        stopStream(owned);
      }
      subOwnedRef.current.clear();
      mainStreamRef.current = null;
      phoneTrackCleanupRef.current?.();
      phoneTrackCleanupRef.current = null;
      hostRef.current?.dispose();
      void audioRef.current?.dispose();
      void wakeLockRef.current?.release();
    };
    // Bootstrap runs once on mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ----- Layout / resolution -----
  const applyLayout = useCallback((next: PipLayoutState, persist: boolean) => {
    setLayout(next);
    layoutRef.current = next;
    compositorRef.current?.setLayout(next);
    if (persist) savePipLayout(next);
    if (recordingTakeRef.current && recordPhaseRef.current !== 'idle') {
      const timeSec = (recorderRef.current?.getActiveElapsedMs() ?? 0) / 1000;
      const subSrc = subVideoRef.current?.srcObject;
      const hasSecondary = Boolean(
        compositorRef.current?.hasActiveSecondarySource() ||
          (typeof MediaStream !== 'undefined' &&
            subSrc instanceof MediaStream &&
            subSrc.getVideoTracks().some((tr) => tr.readyState === 'live')),
      );
      const effectivePreset: TakePipSnapshot['preset'] =
        next.preset === 'swap' ? 'bottom-right' : next.preset;
      const effectiveSwapped =
        next.preset === 'swap' ? !Boolean(next.swapped) : Boolean(next.swapped);
      recordingTakeRef.current.pipHistory.push({
        timeSec: Math.max(0, Math.round(timeSec * 1000) / 1000),
        preset: effectivePreset,
        freeformRect: { ...next.freeformRect },
        swapped: effectiveSwapped,
        hasSecondary,
      });
    }
  }, []);

  const handlePresetChange = useCallback(
    (preset: PipPreset) => {
      const cur = layoutRef.current;
      applyLayout(
        {
          ...cur,
          preset,
          freeformEnabled: preset === 'bottom-right' ? true : cur.freeformEnabled,
        },
        true,
      );
    },
    [applyLayout],
  );

  const handleSwapToggle = useCallback(() => {
    const cur = layoutRef.current;
    const preset: PipPreset = cur.preset === 'swap' ? 'bottom-right' : cur.preset;
    const currentSwapped =
      cur.preset === 'swap' ? !Boolean(cur.swapped) : Boolean(cur.swapped);
    applyLayout({ ...cur, preset, swapped: !currentSwapped }, true);
  }, [applyLayout]);

  const handleRectReset = useCallback(() => {
    applyLayout(
      {
        ...layoutRef.current,
        freeformEnabled: true,
        freeformRect: { ...DEFAULT_PIP_RECT },
      },
      true,
    );
  }, [applyLayout]);

  const handleRectChange = useCallback(
    (rect: NormalizedRect) => {
      applyLayout({ ...layoutRef.current, freeformRect: rect }, false);
    },
    [applyLayout],
  );

  const handleRectCommit = useCallback(
    (rect: NormalizedRect) => {
      applyLayout({ ...layoutRef.current, freeformRect: rect }, true);
    },
    [applyLayout],
  );

  const handleResolutionChange = useCallback((preset: ResolutionPreset) => {
    if (recordPhaseRef.current !== 'idle') return;
    setResolution(preset);
    resolutionRef.current = preset;
    compositorRef.current?.setResolution(preset);
  }, []);

  // ----- Camera source handlers -----
  const handleMainDeviceChange = useCallback(async (deviceId: string) => {
    mainDeviceIdRef.current = deviceId;
    setMainDeviceId(deviceId);
    if (!deviceId) return;
    try {
      const stream = await openMainCamera(deviceId, resolutionRef.current);
      stopStream(mainStreamRef.current);
      mainStreamRef.current = stream;
      if (mainVideoRef.current) {
        mainVideoRef.current.srcObject = stream;
        mainVideoRef.current.play().catch(() => {});
      }
      setCameraError(null);
    } catch (err) {
      setCameraError(errorMessage(err, 'Unable to open the main camera.'));
    }
  }, []);

  const openLocalSecondCamera = useCallback(
    async (deviceId: string) => {
      if (!deviceId || deviceId === mainDeviceIdRef.current) {
        attachSubStream(null, 'local', true);
        return;
      }
      try {
        const stream = await openSecondCamera(deviceId);
        attachSubStream(stream, 'local', true);
        setSourceNote(null);
      } catch (err) {
        setSourceNote(`Second camera error: ${errorMessage(err, 'unable to open.')}`);
      }
    },
    [attachSubStream],
  );

  /**
   * Opens the Iriun phone camera (an ordinary system camera whose label
   * contains "Iriun") as the secondary source. Iriun has no separate
   * transport: the phone app + desktop driver present it as a local
   * camera, so this is the same open path as Webcam 2, cached under its
   * own kind so switching away preserves it.
   */
  const openIriunCamera = useCallback(
    async (deviceId: string) => {
      if (!deviceId || deviceId === mainDeviceIdRef.current) return;
      try {
        const stream = await openSecondCamera(deviceId);
        attachSubStream(stream, 'iriun', true);
        setSourceNote(null);
      } catch (err) {
        setSourceNote(`Iriun camera error: ${errorMessage(err, 'unable to open.')}`);
      }
    },
    [attachSubStream],
  );

  /**
   * Captures the VDO.Ninja browser tab into the secondary preview. The
   * captured stream is cached under its own kind; when the student stops
   * sharing the tab, the source clears itself and says so in plain words.
   */
  const handleCaptureVdoTab = useCallback(async () => {
    try {
      const stream = await openDisplayTabCapture(() => {
        attachSubStream(null, 'vdo', true);
        setVdoCaptured(false);
        setSourceNote(
          'Tab sharing stopped, so the VDO.Ninja picture is off. Capture the tab again to bring it back.',
        );
      });
      attachSubStream(stream, 'vdo', true);
      setVdoCaptured(true);
      setSourceNote(null);
    } catch (err) {
      setVdoCaptured(false);
      setSourceNote(
        `Tab capture did not start: ${errorMessage(err, 'unable to capture the tab.')}`,
      );
    }
  }, [attachSubStream]);

  /**
   * Re-enumerates devices (the Iriun "Check again" button); no reload.
   * When the Iriun source is on and still nothing is found, say so —
   * a re-check that changes nothing on screen reads as a dead end.
   */
  const handleRecheckDevices = useCallback(() => {
    void refreshDevices()
      .then((lists) => {
        if (
          sourceKindRef.current === 'iriun' &&
          findIriunCamera(lists.cameras) < 0
        ) {
          setSourceNote(
            'Checked again just now — still no Iriun phone camera found. Check that Iriun is open on both the phone and this computer, and that the phone is plugged in by USB cable or on the same Wi-Fi network. If it still does not appear, click WebRTC at the top of this panel instead.',
          );
        }
      })
      .catch(() => {});
  }, [refreshDevices]);

  const handleSecondDeviceChange = useCallback(
    (deviceId: string) => {
      setSecondDeviceId(deviceId);
      if (sourceKindRef.current === 'local') {
        void openLocalSecondCamera(deviceId);
      }
    },
    [openLocalSecondCamera],
  );

  /**
   * Secondary-source toggles: at most one source is shown at a time.
   * Toggling a source OFF only hides it — its connection/stream stays alive
   * in the per-source cache (the phone host session is not disposed, the
   * local camera stream is not stopped) — and toggling it back ON
   * re-attaches its cached stream to the preview immediately.
   */
  const handleToggleSource = useCallback(
    (kind: SourceKindUi, on: boolean) => {
      setSourceNote(null);
      if (kind === 'phone') {
        const decision = resolveWebRtcToggle({
          turningOn: on,
          currentSource: sourceKindRef.current,
          connectionState: hostRef.current?.getState() ?? 'idle',
          cachedPhoneStream: subStreamsRef.current?.get('phone') ?? null,
        });
        sourceKindRef.current = decision.nextSource;
        setSourceKind(decision.nextSource);
        showSubStream(decision.attachStream);
        if (decision.openQrModal) {
          setPhonePairingError(null);
          setPhoneModalOpen(true);
        }
        return;
      }
      if (!on) {
        if (sourceKindRef.current === kind) {
          sourceKindRef.current = 'none';
          setSourceKind('none');
          showSubStream(null);
        }
        return;
      }
      sourceKindRef.current = kind;
      setSourceKind(kind);
      const cached = subStreamsRef.current?.get(kind) ?? null;
      if (cached) {
        showSubStream(cached);
      } else {
        showSubStream(null);
      }
      if (kind === 'iriun' && !cached) {
        const idx = findIriunCamera(cameras);
        if (idx >= 0) {
          void openIriunCamera(cameras[idx].deviceId);
        }
        // When no Iriun camera is present yet, the panel shows the
        // 3-step instruction; the device-appear effect below opens it
        // automatically as soon as it shows up.
      } else if (kind === 'local' && !cached) {
        const target =
          secondDeviceId && secondDeviceId !== mainDeviceIdRef.current
            ? secondDeviceId
            : cameras.find((c) => c.deviceId !== mainDeviceIdRef.current)?.deviceId || '';
        if (target) {
          setSecondDeviceId(target);
          void openLocalSecondCamera(target);
        }
      }
    },
    [cameras, openIriunCamera, openLocalSecondCamera, secondDeviceId, showSubStream],
  );

  // The Iriun phone camera appearing while the Iriun source is on (the
  // student plugged in the USB cable, or pressed "Check again") opens it
  // automatically — no page reload, no extra click.
  const iriunCameraIndex = findIriunCamera(cameras);
  const iriunCamera = iriunCameraIndex >= 0 ? cameras[iriunCameraIndex] : null;
  useEffect(() => {
    if (sourceKind !== 'iriun' || !iriunCamera) return;
    if (subStreamsRef.current?.has('iriun')) return;
    void openIriunCamera(iriunCamera.deviceId);
  }, [sourceKind, iriunCamera, openIriunCamera]);

  // ----- Phone host handlers -----
  const handleEnsurePeerJs = useCallback(() => {
    const seq = ++peerRequestSeqRef.current;
    const host = getHost();
    setPhonePairingError(null);
    if (host.getState() !== 'connected') {
      setPhoneStatus('Connecting');
    }
    host
      .ensurePeerJsForPairing()
      .then(({ peerId }) => {
        if (peerRequestSeqRef.current !== seq) return;
        // The QR code encodes the full connect URL, peer id included, so
        // scanning it opens the phone page and auto-connects.
        setPeerUrl(buildPhoneConnectUrl(window.location.href, peerId));
        if (host.getState() !== 'connected') {
          setPhoneStatus('Waiting for phone');
        }
      })
      .catch((err) => {
        if (peerRequestSeqRef.current !== seq) return;
        setPhonePairingError(
          errorMessage(err, 'Could not connect to pairing server.'),
        );
        if (host.getState() !== 'connected') {
          setPhoneStatus('PeerJS unavailable');
        }
      });
  }, [getHost]);

  const handleResetPeerJs = useCallback(() => {
    const seq = ++peerRequestSeqRef.current;
    const host = getHost();
    setPhonePairingError(null);
    setPeerUrl(null);
    setPhoneStatus('Connecting');
    host
      .startPeerJs()
      .then((peerId) => {
        if (peerRequestSeqRef.current !== seq) return;
        setPeerUrl(buildPhoneConnectUrl(window.location.href, peerId));
        setPhoneStatus('Waiting for phone');
      })
      .catch((err) => {
        if (peerRequestSeqRef.current !== seq) return;
        setPhonePairingError(
          errorMessage(err, 'Could not connect to pairing server.'),
        );
        setPhoneStatus('PeerJS unavailable');
      });
  }, [getHost]);

  const handleDisconnectPhone = useCallback(() => {
    peerRequestSeqRef.current += 1;
    phoneTrackCleanupRef.current?.();
    phoneTrackCleanupRef.current = null;
    hostRef.current?.disconnect();
    subStreamsRef.current?.set('phone', null);
    if (sourceKindRef.current === 'phone') {
      showSubStream(null);
    }
    setPhoneHasStream(false);
    setPhoneConnState('idle');
    setPhoneStatus('Not connected');
    setPeerUrl(null);
    setPhonePairingError(null);
  }, [showSubStream]);

  // ----- Audio handlers -----
  const handleMicChange = useCallback(
    async (deviceId: string) => {
      userSelectedMicRef.current = true;
      setAutoDetectedMic(false);
      setMicDeviceId(deviceId);
      // From a cold state, choosing a microphone is what starts the
      // audio engine, so the Recording audio waveform goes live at
      // once; on a running engine the choice is a live device switch.
      await applyMicSelection(deviceId, {
        isAudioReady: () => audioReadyRef.current,
        setMicDevice: (id) => getAudio().setMicDevice(id),
        ensureAudio,
        onSwitchSuccess: () => setAudioError(null),
        onSwitchError: (err) => {
          setAudioError(
            `Microphone error: ${errorMessage(err, 'unable to switch microphone.')}`,
          );
        },
      });
    },
    [getAudio, ensureAudio],
  );

  // The one active-time clock for the whole studio: the
  // RecorderEngine excludes paused intervals, so the REC timer, the
  // HUD and the phone status can never drift apart.
  const activeElapsedNow = useCallback((): number => {
    return recorderRef.current?.getActiveElapsedMs() ?? 0;
  }, []);

  // ----- Combined app: project, recovery, transfer -----
  const currentProjectFormat = useCallback((): ProjectFormat => {
    const preset = resolutionRef.current;
    return {
      resolution: preset,
      width: preset === '1080p30' ? 1920 : 1280,
      height: preset === '1080p30' ? 1080 : 720,
      fps: 30,
      layout: String(layoutRef.current.preset),
    };
  }, []);

  const projectStore = useCallback((): FsProjectStore | null => {
    const handle = sinkRef.current?.getDirectoryHandle();
    return handle ? new FsProjectStore(handle) : null;
  }, []);

  const runManifestOp = useCallback(
    async <T,>(fn: () => Promise<T>): Promise<T> => {
      const next = manifestQueueRef.current.then(fn, fn);
      manifestQueueRef.current = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    },
    [],
  );

  /** Loads the project manifest from the granted folder, or creates one. */
  const ensureProject = useCallback(async (): Promise<ProjectManifest | null> => {
    const store = projectStore();
    if (!store) return null;
    if (projectRef.current) return projectRef.current;
    const loaded = await loadProject(store);
    if (loaded) {
      projectRef.current = loaded.manifest;
      return projectRef.current;
    }
    const manifest = createProjectManifest('BestTake Project', currentProjectFormat());
    projectRef.current = await runManifestOp(() => saveProject(store, manifest));
    return projectRef.current;
  }, [projectStore, currentProjectFormat, runManifestOp]);

  const mediabunnyCloseBlob: CloseBlobFn = useCallback(
    async (blob, expectedDurationSec, takeId) => {
      const result = await closeIntermediateToMp4Async(blob, expectedDurationSec, takeId);
      return {
        mp4: result.mp4,
        durationSec: result.durationSec,
        verified: result.verified,
        problems: result.problems,
      };
    },
    [],
  );

  const probeMp4InStore: ProbeMp4Fn = useCallback(async (store, closedFile) => {
    const file =
      typeof store.getFile === 'function' ? await store.getFile(closedFile) : null;
    if (file) {
      if (file.size <= 0) return { sizeBytes: 0, durationSec: null };
      const durationSec = await probeDurationSec(file);
      const fp =
        durationSec !== null ? await fingerprintBlob(file, durationSec) : undefined;
      return {
        sizeBytes: file.size,
        durationSec,
        ...(fp ? { fingerprint: fp } : {}),
      };
    }
    const bytes = await store.readFile(closedFile);
    if (!bytes) return null;
    if (bytes.byteLength <= 0) return { sizeBytes: 0, durationSec: null };
    const blob = new Blob([bytes as BlobPart], { type: 'video/mp4' });
    const durationSec = await probeDurationSec(blob);
    return {
      sizeBytes: bytes.byteLength,
      durationSec,
      ...(durationSec !== null
        ? { fingerprint: fingerprint(bytes, durationSec, bytes.byteLength) }
        : {}),
    };
  }, []);

  const syncProjectFromFolderRef = useRef<() => Promise<void>>(async () => {});

  /** Launch scan: heal stuck intermediates & close orphan intermediates automatically. */
  const runRecoveryScan = useCallback(async () => {
    const store = projectStore();
    if (!store) return;
    try {
      await runManifestOp(async () => {
        const loaded = await loadProject(store);
        if (loaded) {
          const reconciled = await reconcileStuckIntermediates(
            store,
            loaded.manifest,
            probeMp4InStore,
          );
          projectRef.current = reconciled.manifest;
          if (reconciled.healedTakeIds.length > 0) {
            pushToast(
              `Healed ${reconciled.healedTakeIds.length} recording(s).`,
              'success',
            );
          }
        }
      });

      const { manifest, recovered, problems } = await recoverOrphansBlobInStore(
        store,
        mediabunnyCloseBlob,
      );
      if (manifest) projectRef.current = manifest;

      const rootDir = sinkRef.current?.getDirectoryHandle();
      if (rootDir && projectRef.current) {
        try {
          const cleanDir = await rootDir.getDirectoryHandle(CLEAN_MAIN_FOLDER_NAME, {
            create: false,
          });
          const cleanStore = new FsProjectStore(cleanDir);
          const cleanRecovered = await reconcileAndRecoverCleanMain(
            cleanStore,
            store,
            projectRef.current,
            probeMp4InStore,
            mediabunnyCloseBlob,
            Date.now(),
            {
              commitManifest: (apply) =>
                runManifestOp(async () => {
                  const cur =
                    projectRef.current ?? (await loadProject(store))?.manifest ?? manifest!;
                  const next = await saveProject(store, apply(cur));
                  projectRef.current = next;
                  return next;
                }),
            },
          );
          projectRef.current = cleanRecovered.manifest;
        } catch {
          // CleanMainSource folder absent or inaccessible; non-blocking
        }
      }

      if (recovered.length > 0) {
        setRecoveredTakes(recovered.map((t) => ({ id: t.id, closedFile: t.closedFile })));
        pushToast(
          `Recovered ${recovered.length} unfinished recording(s).`,
          'info',
        );
      }
      if (problems.length > 0) {
        pushToast(problems.join(' '), 'error');
      }
      await syncProjectFromFolderRef.current();
    } catch {
      // Recovery is best-effort at launch; the files remain on disk for
      // the next launch's scan.
    }
  }, [projectStore, runManifestOp, probeMp4InStore, mediabunnyCloseBlob, pushToast]);

  const handleRecoveredKeep = useCallback((id: string) => {
    setRecoveredTakes((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const handleRecoveredDelete = useCallback(async (id: string) => {
    const store = projectStore();
    if (store) {
      // Delete the files under the names the project recorded for this
      // take (folder-and-counter names for new recordings); the
      // take-id-derived names remain as a fallback for takes recorded
      // before names were recorded.
      const recorded = projectRef.current?.takes.find((t) => t.id === id);
      const recoveredEntry = recoveredTakes.find((t) => t.id === id);
      const closedName = recorded?.closedFile ?? recoveredEntry?.closedFile ?? closedFileFor(id);
      const intermediateName = recorded?.intermediateFile ?? intermediateFileFor(id);
      await store.deleteFile(closedName).catch(() => {});
      await store.deleteFile(intermediateName).catch(() => {});
      const rootDir = sinkRef.current?.getDirectoryHandle();
      if (rootDir && (recorded?.cleanMainFile || recorded?.cleanMainIntermediateFile)) {
        try {
          const cleanDir = await rootDir.getDirectoryHandle(CLEAN_MAIN_FOLDER_NAME, {
            create: false,
          });
          const cleanStore = new FsProjectStore(cleanDir);
          if (recorded.cleanMainFile) {
            await cleanStore.deleteFile(recorded.cleanMainFile).catch(() => {});
          }
          if (recorded.cleanMainIntermediateFile) {
            await cleanStore.deleteFile(recorded.cleanMainIntermediateFile).catch(() => {});
          }
        } catch {
          // Ignore if CleanMainSource absent
        }
      }
      if (projectRef.current) {
        await runManifestOp(async () => {
          const cur = projectRef.current;
          if (!cur) return;
          const next = {
            ...cur,
            takes: cur.takes.filter((t) => t.id !== id),
          };
          projectRef.current = await saveProject(store, next).catch(() => next);
        });
      }
    }
    setRecoveredTakes((prev) => prev.filter((t) => t.id !== id));
  }, [projectStore, recoveredTakes, runManifestOp]);

  // ----- Folder sync: load, reconcile, summarise -----

  /**
   * Builds the panel inputs from the manifest: the editor's takes
   * (closed takes whose files are in the folder, with their lazy blobs)
   * and the Record panel's rows (every take, missing/intermediate flagged).
   */
  const buildPanelTakes = useCallback(
    async (
      manifest: ProjectManifest,
      store: FsProjectStore,
    ): Promise<{
      inputs: PanelTakeInput[];
      rows: Array<{
        id: string;
        title: string;
        closedFileName: string;
        durationSec: number;
        createdAt?: number;
        missing: boolean;
        status: 'intermediate' | 'closed' | 'recovered';
      }>;
    }> => {
      const present = new Set(await store.listFiles());
      let cleanStore: FsProjectStore | null = null;
      let cleanPresent = new Set<string>();
      const needsCleanStore = manifest.takes.some(
        (tk) => tk.cleanMainStatus === 'closed' && Boolean(tk.cleanMainFile),
      );
      if (needsCleanStore) {
        const rootDir = sinkRef.current?.getDirectoryHandle();
        if (rootDir) {
          try {
            const cleanDir = await rootDir.getDirectoryHandle(CLEAN_MAIN_FOLDER_NAME, {
              create: false,
            });
            cleanStore = new FsProjectStore(cleanDir);
            cleanPresent = new Set(await cleanStore.listFiles());
          } catch {
            cleanStore = null;
          }
        }
      }

      const inputs: PanelTakeInput[] = [];
      const rows: Array<{
        id: string;
        title: string;
        closedFileName: string;
        durationSec: number;
        createdAt?: number;
        missing: boolean;
        status: 'intermediate' | 'closed' | 'recovered';
      }> = [];
      for (const [i, take] of manifest.takes.entries()) {
        const missing =
          take.status !== 'intermediate' && !present.has(take.closedFile);
        let createdAt =
          typeof take.createdAt === 'number' &&
          Number.isFinite(take.createdAt) &&
          take.createdAt > 0
            ? take.createdAt
            : undefined;
        rows.push({
          id: take.id,
          title: `Take ${i + 1}`,
          closedFileName: take.closedFile,
          durationSec: take.durationSec,
          createdAt,
          missing,
          status: take.status,
        });
        if (missing || take.status === 'intermediate') continue;
        let videoBlob: Blob | null =
          typeof store.getFile === 'function' ? await store.getFile(take.closedFile) : null;
        if (!videoBlob) {
          const bytes = await store.readFile(take.closedFile);
          if (!bytes) {
            rows[rows.length - 1].missing = true;
            continue;
          }
          videoBlob = new Blob([bytes as BlobPart], { type: 'video/mp4' });
        }
        if (
          createdAt === undefined &&
          typeof File !== 'undefined' &&
          videoBlob instanceof File &&
          Number.isFinite(videoBlob.lastModified) &&
          videoBlob.lastModified > 0
        ) {
          createdAt = videoBlob.lastModified;
          rows[rows.length - 1].createdAt = createdAt;
        }

        let cleanMainBlob: Blob | null = null;
        let cleanMainStatus = take.cleanMainStatus;
        if (
          take.cleanMainStatus === 'closed' &&
          take.cleanMainFile &&
          cleanStore &&
          cleanPresent.has(take.cleanMainFile)
        ) {
          const cleanFile = await cleanStore.getFile(take.cleanMainFile);
          if (cleanFile) {
            cleanMainBlob = cleanFile;
          } else {
            const cleanBytes = await cleanStore.readFile(take.cleanMainFile);
            if (cleanBytes) {
              cleanMainBlob = new Blob([cleanBytes as BlobPart], { type: 'video/mp4' });
            } else {
              cleanMainStatus = 'unavailable';
            }
          }
        } else if (take.cleanMainStatus === 'closed') {
          cleanMainStatus = 'unavailable';
        }

        inputs.push({
          id: take.id,
          closedFileName: take.closedFile,
          videoBlob,
          durationSec: take.durationSec,
          createdAt,
          cleanMainBlob,
          cleanMainStatus,
          pipHistory: take.pipHistory,
        });
      }
      return { inputs, rows };
    },
    [],
  );

  /** Applies a freshly built panel-take set to state + the seeded set. */
  const applyPanelTakes = useCallback(
    (built: {
      inputs: PanelTakeInput[];
      rows: Array<{
        id: string;
        title: string;
        closedFileName: string;
        durationSec: number;
        missing: boolean;
        status: 'intermediate' | 'closed' | 'recovered';
      }>;
    }) => {
      setPanelTakes(built.inputs);
      setRecordTakes(built.rows);
      for (const input of built.inputs) editorSeededIdsRef.current.add(input.id);
    },
    [],
  );

  const exportsStore = useCallback(async (): Promise<FsProjectStore | null> => {
    const root = sinkRef.current?.getDirectoryHandle();
    if (!root) return null;
    const dir = await root.getDirectoryHandle('Exports', { create: true });
    return new FsProjectStore(dir);
  }, []);

  const refreshExportNames = useCallback(async () => {
    const st = await exportsStore().catch(() => null);
    if (st) setExistingExportNames(await st.listFiles());
  }, [exportsStore]);

  // ----- Cut & Export panel host channels -----
  /**
   * The panel's autosave: the serialized editor session is stored
   * in project.json, and the manifest's timeline and per-take
   * markers are derived from it on the same save (editorBridge).
   */
  const handleEditorSessionChange = useCallback(
    (session: SerializedProjectSession) => {
      void runManifestOp(async () => {
        const store = projectStore();
        const manifest = projectRef.current;
        if (!store || !manifest) return;
        const next = applyEditorSessionToManifest(
          manifest,
          session,
          editorSeededIdsRef.current,
        );
        const saved = await saveProject(store, next);
        projectRef.current = saved;
        setProjectSummary((prev) =>
          prev
            ? {
                ...prev,
                lastSaved: saved.updatedAt,
                takeCount: saved.takes.length,
                cutCount: countCuts(saved),
              }
            : prev,
        );
      });
    },
    [runManifestOp, projectStore],
  );

  /** Registers one folder MP4 as a closed take; returns its panel input. */
  const adoptFolderFile = useCallback(
    async (
      manifest: ProjectManifest,
      store: FsProjectStore,
      name: string,
    ): Promise<{ manifest: ProjectManifest; input: PanelTakeInput | null }> => {
      const file = await store.getFile(name);
      if (!file) return { manifest, input: null };
      const embeddedId = await readEmbeddedTakeId(file);
      const durationSec = (await probeDurationSec(file)) ?? 0;
      const fp = await fingerprintBlob(file, durationSec);
      const id =
        embeddedId && !manifest.takes.some((t) => t.id === embeddedId)
          ? embeddedId
          : newStableId('take');
      const createdAt =
        typeof File !== 'undefined' &&
        file instanceof File &&
        Number.isFinite(file.lastModified) &&
        file.lastModified > 0
          ? file.lastModified
          : Date.now();
      const take = {
        id,
        intermediateFile: intermediateFileFor(id),
        closedFile: name,
        durationSec,
        sizeBytes: file.size,
        status: 'closed' as const,
        createdAt,
        fingerprint: fp,
      };
      const next: ProjectManifest = { ...manifest, takes: [...manifest.takes, take] };
      return {
        manifest: next,
        input: { id, closedFileName: name, videoBlob: file, durationSec, createdAt },
      };
    },
    [],
  );

  const persistProject = useCallback(
    async (manifest: ProjectManifest) => {
      const store = projectStore();
      if (!store) return;
      const saved = await runManifestOp(async () => {
        const written = await saveProject(store, manifest);
        projectRef.current = written;
        return written;
      });
      setProjectSummary((prev) =>
        prev
          ? { ...prev, lastSaved: saved.updatedAt, takeCount: saved.takes.length, cutCount: countCuts(saved) }
          : prev,
      );
    },
    [projectStore, runManifestOp],
  );

  /**
   * Panel "Sync / Add Takes": video files in the folder that the project
   * does not know (copied in by hand, or left by another tool) are
   * registered as takes. Intermediates are recovery's business and
   * are never adopted.
   */
  const handleAdoptFolderFiles = useCallback(async (): Promise<PanelTakeInput[]> => {
    const store = projectStore();
    let manifest = await ensureProject();
    if (!store || !manifest) return [];
    const names = await store.listFiles();
    const claimed = new Set(
      manifest.takes.flatMap((t) => [t.closedFile, t.intermediateFile]),
    );
    const added: PanelTakeInput[] = [];
    for (const name of names) {
      if (!name.toLowerCase().endsWith('.mp4')) continue;
      if (claimed.has(name)) continue;
      const result = await adoptFolderFile(manifest, store, name);
      manifest = result.manifest;
      if (result.input) {
        added.push(result.input);
        editorSeededIdsRef.current.add(result.input.id);
      }
    }
    if (added.length > 0) {
      await persistProject(manifest);
      applyPanelTakes(await buildPanelTakes(projectRef.current ?? manifest, store));
    }
    return added;
  }, [projectStore, ensureProject, adoptFolderFile, persistProject, buildPanelTakes, applyPanelTakes]);

  /**
   * Panel import: files from elsewhere are copied into the folder
   * first (a name clash gets a numbered suffix), then registered.
   */
  const handleImportFiles = useCallback(
    async (files: File[]): Promise<PanelTakeInput[]> => {
      const store = projectStore();
      let manifest = await ensureProject();
      if (!store || !manifest) return [];
      const added: PanelTakeInput[] = [];
      for (const file of files) {
        const existing = new Set(await store.listFiles());
        let name = file.name;
        if (existing.has(name)) {
          const dot = name.lastIndexOf('.');
          const stem = dot > 0 ? name.slice(0, dot) : name;
          const ext = dot > 0 ? name.slice(dot) : '';
          let n = 2;
          while (existing.has(`${stem} (${n})${ext}`)) n += 1;
          name = `${stem} (${n})${ext}`;
        }
        await writeFileAtomic(store, name, new Uint8Array(await file.arrayBuffer()));
        const result = await adoptFolderFile(manifest, store, name);
        manifest = result.manifest;
        if (result.input) {
          added.push(result.input);
          editorSeededIdsRef.current.add(result.input.id);
        }
      }
      if (added.length > 0) {
        await persistProject(manifest);
        applyPanelTakes(await buildPanelTakes(projectRef.current ?? manifest, store));
      }
      return added;
    },
    [projectStore, ensureProject, adoptFolderFile, persistProject, buildPanelTakes, applyPanelTakes],
  );

  /**
   * Panel export delivery: the finished video's file is created in
   * the folder's Exports subfolder under the next Exports number,
   * and the export worker streams into it.
   */
  const handlePrepareExportFile = useCallback(
    async (filename: string): Promise<{ handle: FileSystemFileHandle; filename: string }> => {
      const st = await exportsStore();
      if (!st) {
        throw new Error('No homework folder is open, so the finished video could not be saved.');
      }
      const existing = await st.listFiles();
      const finalName = nextExportName(existing, filename);
      const handle = await st.createFileHandle(finalName);
      await refreshExportNames();
      return { handle, filename: finalName };
    },
    [exportsStore, refreshExportNames],
  );

  const handlePrepareDualExportFiles = useCallback(
    async (baseName: string, includeMainOnly: boolean): Promise<DualExportFilesPrep> => {
      const st = await exportsStore();
      if (!st) {
        throw new Error('No homework folder is open, so the finished video could not be saved.');
      }
      const existing = await st.listFiles();
      const safeBase = sanitizeExportBaseName(
        baseName,
        projectSummary?.folderName || 'Homework',
      );
      const exportNumber = nextExportNumber(existing, safeBase);
      const homeworkName = formatHomeworkExportName(safeBase, exportNumber);
      const hwHandle = await st.createFileHandle(homeworkName);
      let mainOnlyPrep: { handle: FileSystemFileHandle; filename: string } | undefined;
      if (includeMainOnly) {
        const mainOnlyName = formatMainOnlyExportName(safeBase, exportNumber);
        const mainHandle = await st.createFileHandle(mainOnlyName);
        mainOnlyPrep = { handle: mainHandle, filename: mainOnlyName };
      }
      await refreshExportNames();
      return {
        exportNumber,
        homework: { handle: hwHandle, filename: homeworkName },
        ...(mainOnlyPrep ? { mainOnly: mainOnlyPrep } : {}),
      };
    },
    [exportsStore, projectSummary?.folderName, refreshExportNames],
  );

  const loadProjectImages = useCallback(async () => {
    const rootDir = sinkRef.current?.getDirectoryHandle();
    if (!rootDir) {
      setImageFiles(new Map());
      return;
    }
    try {
      const imgDir = await rootDir.getDirectoryHandle(IMAGES_FOLDER_NAME, {
        create: false,
      });
      const imgStore = new FsProjectStore(imgDir);
      const names = await imgStore.listFiles();
      const loaded = new Map<string, File>();
      for (const name of names) {
        const file = await imgStore.getFile(name);
        if (file) loaded.set(name, file);
      }
      setImageFiles(loaded);
    } catch {
      setImageFiles(new Map());
    }
  }, []);

  const handleImportImages = useCallback(
    async (files: File[]): Promise<ImportedImageResult[]> => {
      const measure = async (file: File): Promise<{ width: number; height: number }> => {
        if (typeof createImageBitmap === 'function') {
          try {
            const bmp = await createImageBitmap(file);
            const res = { width: bmp.width || 1920, height: bmp.height || 1080 };
            bmp.close();
            return res;
          } catch {
            // Fallback below
          }
        }
        const url = URL.createObjectURL(file);
        try {
          return await new Promise<{ width: number; height: number }>((resolve) => {
            const img = new Image();
            img.onload = () =>
              resolve({
                width: img.naturalWidth || 1920,
                height: img.naturalHeight || 1080,
              });
            img.onerror = () => resolve({ width: 1920, height: 1080 });
            img.src = url;
          });
        } finally {
          URL.revokeObjectURL(url);
        }
      };

      const store = projectStore();
      if (!store) {
        return Promise.all(
          files.map(async (file) => ({
            filename: file.name,
            file,
            ...(await measure(file)),
          })),
        );
      }

      const imgStore = await store.openSubfolder(IMAGES_FOLDER_NAME);
      const existing = new Set(await imgStore.listFiles());
      const results: ImportedImageResult[] = [];
      const nextEntries: Array<[string, File]> = [];

      for (const file of files) {
        let name = file.name || `image-${Date.now()}.png`;
        if (existing.has(name)) {
          const dot = name.lastIndexOf('.');
          const stem = dot > 0 ? name.slice(0, dot) : name;
          const ext = dot > 0 ? name.slice(dot) : '';
          let n = 2;
          while (existing.has(`${stem}-${n}${ext}`)) n += 1;
          name = `${stem}-${n}${ext}`;
        }
        existing.add(name);
        await writeFileAtomic(imgStore, name, new Uint8Array(await file.arrayBuffer()));
        const storedFile = (await imgStore.getFile(name)) ?? file;
        const dims = await measure(storedFile);
        nextEntries.push([name, storedFile]);
        results.push({ filename: name, file: storedFile, ...dims });
      }

      if (nextEntries.length > 0) {
        setImageFiles((prev) => {
          const updated = new Map(prev);
          for (const [k, f] of nextEntries) updated.set(k, f);
          return updated;
        });
      }
      return results;
    },
    [projectStore],
  );

  /**
   * Loads the project from the granted folder: heals stuck intermediates,
   * falls back to backup when needed, rebuilds from disk when both copies
   * are unreadable, and reconciles files renamed outside the app.
   */
  const syncProjectFromFolder = useCallback(async () => {
    const store = projectStore();
    if (!store) return;
    const notices: string[] = [];
    let manifest: ProjectManifest;
    const loaded = await loadProject(store);
    if (loaded) {
      manifest = loaded.manifest;
      if (loaded.recoveredFrom === 'backup') {
        pushToast('Opened from project backup copy.', 'info');
      }
    } else {
      const names = await store.listFiles();
      const mp4s = names.filter((n) => n.toLowerCase().endsWith('.mp4'));
      if (mp4s.length > 0) {
        manifest = rebuildProjectFromScan(
          sinkRef.current?.getDirectoryName() ?? 'BestTake Project',
          currentProjectFormat(),
          mp4s.map((name) => ({ name })),
        );
        manifest = await runManifestOp(() => saveProject(store, manifest));
        pushToast('Rebuilt project from folder recordings.', 'warning');
      } else {
        manifest = await runManifestOp(() =>
          saveProject(
            store,
            createProjectManifest('BestTake Project', currentProjectFormat()),
          ),
        );
      }
    }

    const reconciled = await runManifestOp(() =>
      reconcileStuckIntermediates(store, manifest, probeMp4InStore),
    );
    manifest = reconciled.manifest;
    if (reconciled.healedTakeIds.length > 0) {
      pushToast(`Finished syncing ${reconciled.healedTakeIds.length} recording(s).`, 'success');
    }

    // Identity reconciliation: a file renamed outside the app is found
    // by the identity inside the video file, then by fingerprint.
    const fileNames = await store.listFiles();
    const scanned = [];
    const scannedLastModified = new Map<string, number>();
    for (const name of fileNames) {
      if (!name.toLowerCase().endsWith('.mp4')) continue;
      const file = await store.getFile(name);
      if (!file) continue;
      if (
        typeof File !== 'undefined' &&
        file instanceof File &&
        Number.isFinite(file.lastModified) &&
        file.lastModified > 0
      ) {
        scannedLastModified.set(name, file.lastModified);
      }
      const embeddedId = await readEmbeddedTakeId(file);
      const durationSec = (await probeDurationSec(file)) ?? 0;
      const fp = await fingerprintBlob(file, durationSec);
      scanned.push({
        name,
        sizeBytes: file.size,
        durationSec,
        ...(embeddedId ? { embeddedId } : {}),
        fingerprint: fp,
      });
    }
    const matches = matchFilesToTakes(manifest.takes, scanned);
    let changed = false;
    const missingNames: string[] = [];
    for (const match of matches) {
      const take = manifest.takes.find((t) => t.id === match.takeId);
      if (!take) continue;
      if (match.status === 'found' && match.fileName) {
        if (match.renamed) {
          const takeNo = manifest.takes.findIndex((t) => t.id === take.id) + 1;
          pushToast(`Take ${takeNo} linked to renamed file "${match.fileName}".`, 'info');
          take.closedFile = match.fileName;
          changed = true;
        }
        if (!take.fingerprint) {
          const sc = scanned.find((f) => f.name === match.fileName);
          if (sc) {
            take.fingerprint = sc.fingerprint;
            changed = true;
          }
        }
      } else if (match.status === 'missing' && take.status !== 'intermediate') {
        const takeNo = manifest.takes.findIndex((t) => t.id === take.id) + 1;
        missingNames.push(`Take ${takeNo} (${take.closedFile})`);
      }
    }
    const claimedNames = new Set(
      matches.filter((mm) => mm.status === 'found').map((mm) => mm.fileName),
    );
    for (const sc of scanned) {
      if (claimedNames.has(sc.name)) continue;
      if (!sc.embeddedId) continue;
      if (manifest.takes.some((t) => takeIdentity(t) === sc.embeddedId)) continue;
      manifest = {
        ...manifest,
        takes: [
          ...manifest.takes,
          {
            id: sc.embeddedId,
            intermediateFile: `${sc.embeddedId}.partial.webm`,
            closedFile: sc.name,
            durationSec: sc.durationSec,
            sizeBytes: sc.sizeBytes,
            status: 'closed' as const,
            createdAt: scannedLastModified.get(sc.name) || Date.now(),
            fingerprint: sc.fingerprint,
          },
        ],
      };
      changed = true;
      pushToast(`Added "${sc.name}" from folder.`, 'info');
    }
    if (missingNames.length === 1) {
      notices.push(`Missing file: ${missingNames[0]}.`);
    } else if (missingNames.length > 1) {
      notices.push(`Missing files: ${missingNames.join(', ')}.`);
    }
    if (changed) manifest = await runManifestOp(() => saveProject(store, manifest));

    projectRef.current = manifest;
    const cuts = countCuts(manifest);
    setProjectSummary({
      folderName: sinkRef.current?.getDirectoryName() ?? manifest.name,
      lastSaved: manifest.updatedAt,
      takeCount: manifest.takes.length,
      cutCount: cuts,
    });
    await loadProjectImages();
    applyPanelTakes(await buildPanelTakes(manifest, store));
    setProjectKey(`${manifest.projectId}-${Date.now()}`);
    await refreshExportNames();
    setProjectNotice(notices.length > 0 ? notices.join(' ') : null);
  }, [
    projectStore,
    currentProjectFormat,
    runManifestOp,
    probeMp4InStore,
    loadProjectImages,
    buildPanelTakes,
    applyPanelTakes,
    refreshExportNames,
    pushToast,
  ]);
  syncProjectFromFolderRef.current = syncProjectFromFolder;

  const handleDeleteProjectTake = useCallback(
    async (takeId: string) => {
      const manifest = projectRef.current;
      const store = projectStore();
      if (!manifest || !store) return;
      const take = manifest.takes.find((t) => t.id === takeId);
      if (!take) return;
      const impact = deleteTakeImpact(manifest.timeline, takeId);
      const takeTitle = `Take ${manifest.takes.findIndex((t) => t.id === takeId) + 1}`;
      if (impact.length > 0) {
        const mmss = (sec: number) =>
          `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(Math.round(sec % 60)).padStart(2, '0')}`;
        const parts = impact
          .map((seg) => {
            const pos = manifest.timeline.findIndex((x) => x.id === seg.id) + 1;
            return `part ${pos} of the finished video (${mmss(seg.startSec)}\u2013${mmss(seg.endSec)})`;
          })
          .join('; ');
        const ok = window.confirm(
          `${takeTitle} is used in the finished video (${parts}). Delete ${takeTitle}? Its file moves to \u201C${DELETED_FOLDER_NAME}\u201D in your homework folder and those parts are removed from the timeline.`,
        );
        if (!ok) return;
      } else {
        const ok = window.confirm(
          `Delete ${takeTitle}? It is not used in the finished video. Its file moves to \u201C${DELETED_FOLDER_NAME}\u201D in your homework folder.`,
        );
        if (!ok) return;
      }
      // Move, never hard-delete: the file goes to the Deleted folder
      // inside this homework folder (a web page cannot use the
      // computer's Recycle Bin or Trash).
      try {
        const deletedStore = await store.openSubfolder(DELETED_FOLDER_NAME);
        await moveFileToDeleted(store, deletedStore, take.closedFile);
        const present = new Set(await store.listFiles());
        if (present.has(take.intermediateFile)) {
          await moveFileToDeleted(store, deletedStore, take.intermediateFile);
        }
        const rootDir = sinkRef.current?.getDirectoryHandle();
        if (rootDir && (take.cleanMainFile || take.cleanMainIntermediateFile)) {
          try {
            const cleanDir = await rootDir.getDirectoryHandle(CLEAN_MAIN_FOLDER_NAME, {
              create: false,
            });
            const cleanStore = new FsProjectStore(cleanDir);
            const cleanFiles = new Set(await cleanStore.listFiles());
            const deletedCleanStore = await deletedStore.openSubfolder(
              CLEAN_MAIN_FOLDER_NAME,
            );
            if (take.cleanMainFile && cleanFiles.has(take.cleanMainFile)) {
              await moveFileToDeleted(cleanStore, deletedCleanStore, take.cleanMainFile);
            }
            if (
              take.cleanMainIntermediateFile &&
              cleanFiles.has(take.cleanMainIntermediateFile)
            ) {
              await moveFileToDeleted(
                cleanStore,
                deletedCleanStore,
                take.cleanMainIntermediateFile,
              );
            }
          } catch {
            // Ignore when CleanMainSource folder is absent
          }
        }
      } catch (err) {
        setProjectNotice(
          `${takeTitle} was not deleted because moving its file to ${DELETED_FOLDER_NAME} failed (${errorMessage(err, 'unknown error')}).`,
        );
        return;
      }
      const next: ProjectManifest = {
        ...manifest,
        takes: manifest.takes.filter((t) => t.id !== takeId),
        timeline: removeTakeSegments(manifest.timeline, takeId),
      };
      projectRef.current = next;
      await persistProject(next);
      applyPanelTakes(await buildPanelTakes(next, store));
    },
    [projectStore, persistProject, buildPanelTakes, applyPanelTakes],
  );

  const handleRemoveMissingTake = useCallback(
    async (takeId: string) => {
      const manifest = projectRef.current;
      const store = projectStore();
      if (!manifest || !store) return;
      const next: ProjectManifest = {
        ...manifest,
        takes: manifest.takes.filter((t) => t.id !== takeId),
        timeline: removeTakeSegments(manifest.timeline, takeId),
      };
      projectRef.current = next;
      await persistProject(next);
      applyPanelTakes(await buildPanelTakes(next, store));
      pushToast('Removed missing recording from project.', 'info');
    },
    [projectStore, persistProject, buildPanelTakes, applyPanelTakes, pushToast],
  );

  // ----- Recording -----
  const buildRecordingStream = useCallback((): MediaStream => {
    const compositor = compositorRef.current;
    if (!compositor) throw new Error('Compositor is not ready yet.');
    const canvasStream = compositor.getStream();
    const tracks: MediaStreamTrack[] = [...canvasStream.getVideoTracks()];
    const audioTrack = audioReadyRef.current
      ? audioRef.current?.getRecordingAudioTrack()
      : null;
    if (audioTrack) tracks.push(audioTrack);
    return new MediaStream(tracks);
  }, []);

  const setRecordPhaseBoth = useCallback((phase: RecordingPhase) => {
    recordPhaseRef.current = phase;
    setRecordPhase(phase);
  }, []);

  /**
   * Starts the recorder for a take: the stream is built after the
   * audio engine is running (a video-only recording is refused, as
   * before), the recorder writes the take's crash-safe intermediate,
   * and the take is registered in project.json at once — a take the
   * app knows about from its first second can never be orphaned
   * (the S9 guarantee).
   */
  const beginRecording = useCallback(async (): Promise<boolean> => {
    const take = recordingTakeRef.current;
    if (!take) return false;
    const mime = negotiateWebmRecorderMime();
    const stream = await buildStreamAfterAudioInit({
      ensureAudio,
      micDeviceId,
      buildStream: buildRecordingStream,
    });
    if (!stream) {
      setRecordError(
        'Recording could not start: the microphone could not be opened. See the microphone error above.',
      );
      return false;
    }
    await recorderRef.current?.startRecording(stream, take.intermediateFile, sinkRef.current!, {
      resolution: resolutionRef.current,
      mime,
      onWriteError: (err) => {
        setRecordError(
          `Recording stopped: writing to the recordings folder failed (${errorMessage(err, 'unknown error')}). Check the folder, the disk space, and that the drive or folder is still connected, then record the section again.`,
        );
        void stopRecordingRef.current();
      },
    });

    const rootDir = sinkRef.current?.getDirectoryHandle();
    if (
      take.sawSecondary &&
      rootDir &&
      compositorRef.current &&
      cleanRecorderRef.current &&
      cleanSinkRef.current
    ) {
      try {
        const cleanDir = await rootDir.getDirectoryHandle(CLEAN_MAIN_FOLDER_NAME, {
          create: true,
        });
        cleanSinkRef.current.setActiveDirectory(cleanDir);
        compositorRef.current.setCleanMainCapture(true);
        const cleanStream = compositorRef.current.getCleanMainStream();
        await cleanRecorderRef.current.startRecording(
          cleanStream,
          take.cleanMainIntermediateFile,
          cleanSinkRef.current,
          {
            resolution: resolutionRef.current,
            mime: negotiateCleanMainWebmMime(),
            skipDurationPatch: true,
            onWriteError: () => {
              take.cleanMainFailed = true;
              take.cleanMainActive = false;
              compositorRef.current?.setCleanMainCapture(false);
              void cleanRecorderRef.current?.stopRecording().catch(() => {});
              pushToast(
                'Clean main-screen capture paused (your homework PiP recording is unaffected).',
                'warning',
              );
            },
            onRecorderError: () => {
              take.cleanMainFailed = true;
              take.cleanMainActive = false;
              compositorRef.current?.setCleanMainCapture(false);
              pushToast(
                'Clean main-screen capture paused (your homework PiP recording is unaffected).',
                'warning',
              );
            },
          },
        );
        take.cleanMainActive = true;
      } catch {
        take.cleanMainFailed = true;
        take.cleanMainActive = false;
        compositorRef.current?.setCleanMainCapture(false);
        cleanSinkRef.current?.clearDirectory();
        pushToast(
          'Could not start clean main-screen capture (your homework PiP recording is unaffected).',
          'warning',
        );
      }
    }

    const store = projectStore();
    const manifest0 = await ensureProject();
    if (store && manifest0) {
      await runManifestOp(async () => {
        const cur = projectRef.current ?? manifest0;
        const cleanMainStatus: CleanMainStatus = take.cleanMainActive
          ? 'intermediate'
          : take.sawSecondary
            ? 'unavailable'
            : 'same-as-primary';
        const next = registerIntermediateTake(cur, take.id, 0, 0, Date.now(), {
          intermediateFile: take.intermediateFile,
          closedFile: take.closedFile,
          cleanMainIntermediateFile: take.cleanMainActive
            ? take.cleanMainIntermediateFile
            : undefined,
          cleanMainFile: take.cleanMainActive ? take.cleanMainFile : undefined,
          cleanMainStatus,
          pipHistory: take.pipHistory,
        });
        projectRef.current = await saveProject(store, next);
      });
      take.registered = true;
    }
    return true;
  }, [
    buildRecordingStream,
    ensureAudio,
    micDeviceId,
    ensureProject,
    projectStore,
    runManifestOp,
    pushToast,
  ]);

  /**
   * Start Recording, pressed at the laptop: the folder gate is the
   * only requirement. The take's counter number is allocated and
   * saved before recording starts, so the number is never reused —
   * not after a deletion, and not after a crash.
   */
  const startRecording = useCallback(async () => {
    if (recordPhaseRef.current !== 'idle') return;
    setRecordError(null);
    const sink = sinkRef.current;
    const gate = assessFolderGate({
      fsAccessSupported: sink?.isDirectoryPickerSupported() ?? false,
      folderGranted: Boolean(sink?.getDirectoryHandle()),
      regrantPending: Boolean(sink?.getPendingDirectoryName()),
      directToDisk: sink?.getActiveTier() === 'fs-access',
      folderSelectedThisSession: folderSelectedRef.current,
      projectOpen: projectRef.current !== null,
    });
    if (!gate.canRecord) {
      setRecordError(gate.message);
      return;
    }
    try {
      if (projectRef.current) {
        const diffs = checkFormatLock(projectRef.current, currentProjectFormat());
        if (diffs.length > 0) {
          pushToast(`Setup differs from locked project format: ${diffs.join('; ')}`, 'warning');
        }
      }
      const ok = await ensureAudio(micDeviceId || undefined);
      if (!ok) {
        setRecordError(
          'Recording not started: the microphone could not be opened. Check audio settings.',
        );
        return;
      }
      const store = projectStore();
      const manifest0 = await ensureProject();
      if (!store || !manifest0) {
        setRecordError('Recording not started: no homework folder is open.');
        return;
      }
      const allocated = await runManifestOp(async () => {
        const cur = projectRef.current ?? manifest0;
        const existingFiles = await store.listFiles().catch(() => []);
        const nextAlloc = allocateTakeNumber(cur, existingFiles);
        projectRef.current = await saveProject(store, nextAlloc.manifest);
        return nextAlloc;
      });
      const base = recordingBaseName(
        sinkRef.current?.getDirectoryName() ?? allocated.manifest.name,
        allocated.number,
      );
      lastTakeNumberRef.current = allocated.number;
      const subSrc = subVideoRef.current?.srcObject;
      const subHasLive =
        typeof MediaStream !== 'undefined' &&
        subSrc instanceof MediaStream &&
        subSrc.getVideoTracks().some((tr) => tr.readyState === 'live');
      const sawSecondary = Boolean(
        compositorRef.current?.hasActiveSecondarySource() || subHasLive,
      );
      recordingTakeRef.current = {
        id: newStableId('take'),
        base,
        intermediateFile: intermediateNameForBase(base),
        closedFile: closedNameForBase(base),
        cleanMainFile: closedNameForBase(base),
        cleanMainIntermediateFile: intermediateNameForBase(base),
        cleanMainActive: false,
        cleanMainFailed: false,
        sawSecondary,
        pipHistory: [snapshotCurrentPip(0, sawSecondary)],
        registered: false,
      };
      const started = await beginRecording();
      if (!started) {
        recordingTakeRef.current = null;
        return;
      }
      setElapsedMs(0);
      setRecordPhaseBoth('recording');
      await wakeLockRef.current?.acquire();
    } catch (err) {
      recordingTakeRef.current = null;
      setRecordPhaseBoth('idle');
      setRecordError(`Recording failed to start: ${errorMessage(err, 'unknown error')}`);
    }
  }, [
    ensureAudio,
    micDeviceId,
    currentProjectFormat,
    ensureProject,
    projectStore,
    runManifestOp,
    setRecordPhaseBoth,
    snapshotCurrentPip,
    beginRecording,
    pushToast,
  ]);

  /** Pause while recording, resume while paused — manual controls only. */
  const pauseResumeRecording = useCallback(() => {
    const recorder = recorderRef.current;
    if (!recorder) return;
    if (recordPhaseRef.current === 'recording' && recorder.isRecording() && !recorder.isPaused()) {
      recorder.pauseRecording();
      try {
        if (cleanRecorderRef.current?.isRecording() && !cleanRecorderRef.current.isPaused()) {
          cleanRecorderRef.current.pauseRecording();
        }
      } catch {
        // Ignore clean recorder pause mismatch
      }
      setElapsedMs(recorder.getActiveElapsedMs());
      setRecordPhaseBoth('paused');
    } else if (recordPhaseRef.current === 'paused' && recorder.isRecording() && recorder.isPaused()) {
      recorder.resumeRecording();
      try {
        if (cleanRecorderRef.current?.isRecording() && cleanRecorderRef.current.isPaused()) {
          cleanRecorderRef.current.resumeRecording();
        }
      } catch {
        // Ignore clean recorder resume mismatch
      }
      setRecordPhaseBoth('recording');
    }
  }, [setRecordPhaseBoth]);
  const pauseResumeRef = useRef(pauseResumeRecording);
  pauseResumeRef.current = pauseResumeRecording;

  /**
   * Stop Recording, pressed at the laptop: the recorded take is
   * closed to ONE MP4 take with the whole-file close, then any
   * parallel clean-main capture is closed sequentially afterward.
   */
  const stopRecording = useCallback(async () => {
    if (recordPhaseRef.current === 'idle') return;
    const take = recordingTakeRef.current;
    recordingTakeRef.current = null;
    setRecordPhaseBoth('idle');
    setElapsedMs(0);
    await wakeLockRef.current?.release();
    if (!take) return;
    setClosingTakeIds((prev) => (prev.includes(take.id) ? prev : [...prev, take.id]));
    try {
      const recorder = recorderRef.current;
      const cleanRecorder = cleanRecorderRef.current;
      const primaryPromise = recorder?.isRecording()
        ? recorder.stopRecording()
        : Promise.resolve(null);
      const cleanPromise =
        cleanRecorder?.isRecording()
          ? cleanRecorder.stopRecording()
          : Promise.resolve(null);
      const [primarySettled, cleanSettled] = await Promise.allSettled([
        primaryPromise,
        cleanPromise,
      ]);
      compositorRef.current?.setCleanMainCapture(false);
      cleanSinkRef.current?.clearDirectory();

      const result =
        primarySettled.status === 'fulfilled' ? primarySettled.value : null;
      if (cleanSettled.status === 'rejected') {
        take.cleanMainFailed = true;
        take.cleanMainActive = false;
      }

      const durationMs =
        result && result.durationMs > 0 ? result.durationMs : activeElapsedNow();
      const store = projectStore();
      const manifest0 = await ensureProject();
      if (!store || !manifest0 || !take.registered) {
        pushToast(
          'Recording saved as intermediate WebM; it will auto-close on next launch.',
          'warning',
        );
        return;
      }
      const fallbackCleanStatus: CleanMainStatus = take.cleanMainActive
        ? 'intermediate'
        : take.sawSecondary
          ? 'unavailable'
          : 'same-as-primary';
      const updatedManifest = await runManifestOp(async () => {
        const cur = projectRef.current ?? manifest0;
        const next = updateTake(cur, take.id, {
          durationSec: durationMs / 1000,
          sizeBytes: result?.sizeBytes ?? 0,
          pipHistory: take.pipHistory,
          cleanMainStatus: fallbackCleanStatus,
        });
        projectRef.current = await saveProject(store, next);
        return projectRef.current;
      });
      applyPanelTakes(await buildPanelTakes(updatedManifest, store));
      const durationSec = durationMs / 1000;
      const closed = await closeTakeBlobInStore(
        store,
        updatedManifest,
        take.id,
        mediabunnyCloseBlob,
        Date.now(),
        {
          commitManifest: (apply) =>
            runManifestOp(async () => {
              const cur =
                projectRef.current ?? (await loadProject(store))?.manifest ?? updatedManifest;
              const next = await saveProject(store, apply(cur));
              projectRef.current = next;
              return next;
            }),
        },
      );
      projectRef.current = closed.manifest;
      if (closed.outcome.closed) {
        const closedTake = closed.manifest.takes.find((t) => t.id === take.id);
        const companion = buildClickCutProjectJson({
          filename: take.closedFile,
          fileSize: closedTake?.sizeBytes ?? 0,
          durationSec: closedTake?.durationSec ?? durationSec,
          markers: [],
        });
        void sinkRef.current
          ?.writeSmallTextFile(
            companionNameForBase(take.base),
            JSON.stringify(companion, null, 2),
            'application/json',
          )
          .catch(() => {});
        applyPanelTakes(await buildPanelTakes(closed.manifest, store));
        setProjectSummary((prev) =>
          prev
            ? {
                ...prev,
                takeCount: closed.manifest.takes.length,
                cutCount: countCuts(closed.manifest),
              }
            : prev,
        );
        pushToast(`Saved ${take.closedFile}`, 'success');

        // Sequentially close clean-main track after PiP take completes
        if (take.cleanMainActive && !take.cleanMainFailed) {
          try {
            const cleanStore = await store.openSubfolder(CLEAN_MAIN_FOLDER_NAME);
            const cleanClosed = await closeCleanMainTakeInStore(
              cleanStore,
              store,
              projectRef.current ?? closed.manifest,
              take.id,
              mediabunnyCloseBlob,
              Date.now(),
              {
                commitManifest: (apply) =>
                  runManifestOp(async () => {
                    const cur =
                      projectRef.current ??
                      (await loadProject(store))?.manifest ??
                      closed.manifest;
                    const next = await saveProject(store, apply(cur));
                    projectRef.current = next;
                    return next;
                  }),
              },
            );
            projectRef.current = cleanClosed.manifest;
            applyPanelTakes(await buildPanelTakes(cleanClosed.manifest, store));
          } catch {
            pushToast(
              `Saved homework take ${take.closedFile}, but clean main-screen capture could not finish closing.`,
              'warning',
            );
          }
        }
      } else {
        pushToast(
          `Could not finish ${take.closedFile}: ${closed.outcome.problems.join('; ')}`,
          'error',
        );
      }
    } catch (err) {
      pushToast(
        `Could not finish ${take.closedFile}: ${errorMessage(err, 'unknown error')}`,
        'error',
      );
    } finally {
      setClosingTakeIds((prev) => prev.filter((id) => id !== take.id));
    }
  }, [
    activeElapsedNow,
    projectStore,
    ensureProject,
    runManifestOp,
    mediabunnyCloseBlob,
    buildPanelTakes,
    applyPanelTakes,
    setRecordPhaseBoth,
    pushToast,
  ]);
  const stopRecordingRef = useRef(stopRecording);
  stopRecordingRef.current = stopRecording;

  const runRecoveryScanRef = useRef(runRecoveryScan);
  runRecoveryScanRef.current = runRecoveryScan;

  // Space bar mirrors the Pause/Resume button while recording.
  // Guards: never hijack Space from form fields (typing a space) or
  // from a focused button (Space would click it, causing a double
  // action); never active outside a recording, and never while the
  // Edit & Export panel is open (Space is the editor's play/pause
  // there).
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.repeat) return;
      if (event.code !== 'Space' && event.key !== ' ') return;
      const target = event.target as HTMLElement | null;
      if (target) {
        const tag = target.tagName;
        if (
          tag === 'INPUT' ||
          tag === 'TEXTAREA' ||
          tag === 'SELECT' ||
          target.isContentEditable
        ) {
          return;
        }
        if (tag === 'BUTTON' || target.closest?.('button')) return;
      }
      if (recordPhaseRef.current === 'idle') return;
      if (activePanelRef.current !== 'record') return;
      event.preventDefault();
      pauseResumeRef.current();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // ----- Recorded-time clock (pauses excluded by the engine) -----
  useEffect(() => {
    if (recordPhase !== 'recording') return;
    const interval = window.setInterval(() => {
      setElapsedMs(activeElapsedNow());
    }, 200);
    return () => window.clearInterval(interval);
  }, [recordPhase, activeElapsedNow]);

  // ----- Phone status sync (on change + 1 Hz heartbeat while recording) -----
  useEffect(() => {
    const send = () => {
      const host = hostRef.current;
      if (!host) return;
      const phase = recordPhaseRef.current;
      const packet: PhoneStatusPacket = {
        type: 'status',
        recording: phase === 'recording' || phase === 'paused',
        armed: phase !== 'idle',
        mode: 'manual',
        elapsedMs: phase === 'idle' ? 0 : activeElapsedNow(),
        clipNumber: Math.max(1, lastTakeNumberRef.current),
        markerCount: 0,
        timestamp: Date.now(),
      };
      host.sendStatus(packet);
    };
    send();
    if (recordPhase === 'idle') return;
    const interval = window.setInterval(send, 1000);
    return () => window.clearInterval(interval);
  }, [recordPhase, activeElapsedNow]);

  // ----- Storage (Option 1: workspace root + per-homework subfolders) -----
  const activateHomeworkFolder = useCallback(
    async (handle: FileSystemDirectoryHandle) => {
      const sink = sinkRef.current;
      if (!sink) return;
      sink.setActiveDirectory(handle);
      setStorageTier(sink.getActiveTier());
      setDirectoryName(sink.getDirectoryName());
      setFolderPermissionPending(false);
      setFolderError(null);
      setFolderBlocked(false);
      markFolderSelected();
      void saveDirectoryHandle(handle).catch(() => {});
      await runRecoveryScanRef.current();
    },
    [markFolderSelected],
  );

  useEffect(() => {
    let cancelled = false;
    const restore = async () => {
      const sink = sinkRef.current;
      if (!sink) return;
      try {
        const [savedWorkspace, savedDir] = await Promise.all([
          loadWorkspaceHandle().catch(() => null),
          loadDirectoryHandle().catch(() => null),
        ]);
        if (cancelled) return;

        if (savedWorkspace) {
          workspaceHandleRef.current = savedWorkspace;
          setWorkspaceName(savedWorkspace.name);
          const wsPerm = await queryDirPermission(savedWorkspace, false);
          if (cancelled) return;
          if (wsPerm === 'granted') {
            setWorkspacePending(false);
            const subs = await listHomeworkSubfolders(savedWorkspace);
            if (cancelled) return;
            setWorkspaceSubfolders(subs);
            if (savedDir) {
              const dirPerm = await sink.adoptStoredDirectory(savedDir);
              if (cancelled) return;
              if (dirPerm === 'granted') {
                setStorageTier(sink.getActiveTier());
                setDirectoryName(sink.getDirectoryName());
                setFolderPermissionPending(false);
                void runRecoveryScanRef.current();
                return;
              }
              if (subs.includes(savedDir.name)) {
                try {
                  const sub = await savedWorkspace.getDirectoryHandle(savedDir.name, {
                    create: false,
                  });
                  if (cancelled) return;
                  sink.setActiveDirectory(sub);
                  setStorageTier(sink.getActiveTier());
                  setDirectoryName(sub.name);
                  setFolderPermissionPending(false);
                  void runRecoveryScanRef.current();
                  return;
                } catch {
                  // Subfolder no longer accessible cleanly; fall back to prompt state below.
                }
              }
              setDirectoryName(savedDir.name);
              setFolderPermissionPending(true);
            }
            return;
          }
          setWorkspacePending(true);
          if (savedDir) {
            await sink.adoptStoredDirectory(savedDir);
            if (cancelled) return;
            setDirectoryName(savedDir.name);
            setFolderPermissionPending(true);
          }
          return;
        }

        if (!savedDir) return;
        const state = await sink.adoptStoredDirectory(savedDir);
        if (cancelled) return;
        if (state === 'granted') {
          setStorageTier(sink.getActiveTier());
          setDirectoryName(sink.getDirectoryName());
          setFolderPermissionPending(false);
          void runRecoveryScanRef.current();
        } else {
          setDirectoryName(savedDir.name);
          setFolderPermissionPending(true);
        }
      } catch {
        // IndexedDB unavailable or handle stale: stay on fallback tiers.
      }
    };
    void restore();
    return () => {
      cancelled = true;
    };
  }, []);

  const handleReconnectFolder = useCallback(async () => {
    const sink = sinkRef.current;
    if (!sink) return;
    setFolderModalBusy(true);
    try {
      const ws = workspaceHandleRef.current;
      if (ws) {
        const state = await queryDirPermission(ws, true);
        if (state === 'granted') {
          setWorkspaceName(ws.name);
          setWorkspacePending(false);
          const subs = await listHomeworkSubfolders(ws);
          setWorkspaceSubfolders(subs);
          const pendingName = sink.getPendingDirectoryName();
          if (pendingName && subs.includes(pendingName)) {
            try {
              const subHandle = await ws.getDirectoryHandle(pendingName, { create: false });
              await activateHomeworkFolder(subHandle);
              setFolderModalOpen(false);
              return;
            } catch {
              // Subfolder was removed or renamed; fall through to pending check or modal.
            }
          }
        }
      }
      if (sink.getPendingDirectoryName()) {
        const granted = await sink.requestPendingDirectoryPermission();
        if (granted) {
          const handle = sink.getDirectoryHandle();
          if (handle) {
            await activateHomeworkFolder(handle);
            setFolderModalOpen(false);
            return;
          }
        }
      }
      setFolderModalOpen(true);
    } finally {
      setFolderModalBusy(false);
    }
  }, [activateHomeworkFolder]);

  const handleSelectWorkspace = useCallback(async () => {
    const sink = sinkRef.current;
    if (!sink) return;
    setFolderModalBusy(true);
    try {
      const handle = await sink.browseDirectory(
        workspaceHandleRef.current ?? sink.getDirectoryHandle(),
        'besttake-homework',
      );
      if (!handle) return;
      setFolderError(null);
      setFolderBlocked(false);

      if (await isStandaloneHomeworkFolder(handle)) {
        await activateHomeworkFolder(handle);
        setFolderModalOpen(false);
        pushToast(`Opened homework folder “${handle.name}”.`, 'success');
        return;
      }

      workspaceHandleRef.current = handle;
      setWorkspaceName(handle.name);
      setWorkspacePending(false);
      void saveWorkspaceHandle(handle).catch(() => {});
      const subs = await listHomeworkSubfolders(handle);
      setWorkspaceSubfolders(subs);
      pushToast(`Workspace “${handle.name}” selected.`, 'success');
    } catch (err) {
      const name = (err as { name?: unknown } | null)?.name;
      if (name !== 'AbortError') {
        setFolderBlocked(true);
        setFolderError(
          'Chrome blocks system folders such as Documents, Desktop, and Downloads. Create a subfolder (for example BestTake) inside Documents and select that subfolder.',
        );
      }
    } finally {
      setFolderModalBusy(false);
    }
  }, [activateHomeworkFolder, pushToast]);

  const handleCreateHomework = useCallback(
    async (cleanName: string) => {
      const ws = workspaceHandleRef.current;
      if (!ws) return;
      setFolderModalBusy(true);
      try {
        const sub = await ws.getDirectoryHandle(cleanName, { create: true });
        const subs = await listHomeworkSubfolders(ws);
        setWorkspaceSubfolders(subs);
        await activateHomeworkFolder(sub);
        setFolderModalOpen(false);
        pushToast(`Opened “${sub.name}”.`, 'success');
      } catch (err) {
        setFolderBlocked(false);
        setFolderError(`Could not create folder: ${errorMessage(err, 'unknown error')}`);
      } finally {
        setFolderModalBusy(false);
      }
    },
    [activateHomeworkFolder, pushToast],
  );

  const handleOpenSubfolder = useCallback(
    async (name: string) => {
      const ws = workspaceHandleRef.current;
      if (!ws) return;
      setFolderModalBusy(true);
      try {
        const sub = await ws.getDirectoryHandle(name, { create: false });
        await activateHomeworkFolder(sub);
        setFolderModalOpen(false);
        pushToast(`Opened “${sub.name}”.`, 'success');
      } catch (err) {
        setFolderBlocked(false);
        setFolderError(`Could not open folder: ${errorMessage(err, 'unknown error')}`);
      } finally {
        setFolderModalBusy(false);
      }
    },
    [activateHomeworkFolder, pushToast],
  );

  const handleOpenStandaloneFolder = useCallback(async () => {
    const sink = sinkRef.current;
    if (!sink) return;
    setFolderModalBusy(true);
    try {
      const handle = await sink.browseDirectory(
        sink.getDirectoryHandle(),
        'besttake-homework',
      );
      if (!handle) return;
      setFolderError(null);
      setFolderBlocked(false);
      await activateHomeworkFolder(handle);
      setFolderModalOpen(false);
      pushToast(`Opened homework folder “${handle.name}”.`, 'success');
    } catch (err) {
      const name = (err as { name?: unknown } | null)?.name;
      if (name !== 'AbortError') {
        setFolderBlocked(true);
        setFolderError(
          'Chrome blocks system folders such as Documents, Desktop, and Downloads. Create a subfolder (for example BestTake) inside Documents and select that subfolder.',
        );
      }
    } finally {
      setFolderModalBusy(false);
    }
  }, [activateHomeworkFolder, pushToast]);

  const handleFolderButtonClick = useCallback(() => {
    if (folderPermissionPending) {
      void handleReconnectFolder();
      return;
    }
    setFolderError(null);
    setFolderBlocked(false);
    setFolderModalOpen(true);
  }, [folderPermissionPending, handleReconnectFolder]);


  const duplicateWarning =
    sourceKind === 'local' &&
    secondDeviceId !== '' &&
    mainDeviceId !== '' &&
    secondDeviceId === mainDeviceId;

  const canvasRefCallback = useCallback((el: HTMLCanvasElement | null) => {
    canvasElRef.current = el;
    if (el && compositorRef.current) {
      compositorRef.current.attachCanvas(el);
      compositorRef.current.setLayout(layoutRef.current);
      compositorRef.current.setResolution(resolutionRef.current);
    }
  }, []);

  const hiddenVideoStyle = {
    width: 2,
    height: 2,
    opacity: 0,
    position: 'absolute',
    pointerEvents: 'none',
  } as const;

  // The Start Recording block state, from the same folder gate that
  // startRecording enforces: when recording is blocked, the button is
  // disabled and this reason stands beside it (the Edit-and-export
  // footer's convention), visible without clicking anything. The
  // states mirror the sink and project state the gate reads at start.
  const startGate = assessFolderGate({
    fsAccessSupported: sinkRef.current?.isDirectoryPickerSupported() ?? false,
    folderGranted: Boolean(sinkRef.current?.getDirectoryHandle()),
    regrantPending: folderPermissionPending,
    directToDisk: storageTier === 'fs-access',
    folderSelectedThisSession: folderSelected,
    projectOpen: projectSummary !== null,
  });
  // Start Recording's block state, from the same folder gate that
  // startRecording enforces: when recording is blocked, the button
  // is disabled and this reason stands beside it, visible without
  // clicking anything.
  const recordBlockReason =
    recordPhase !== 'idle' ? null : startRecordingBlockReason(startGate);
  const defaultExportName = nextExportName(
    existingExportNames,
    projectSummary ? `${projectSummary.folderName} \u2014 Finished video` : 'Finished video',
  );

  // Chrome only, stated before anything else: only Chrome gives a web
  // page continuing access to a folder on the computer, and the whole
  // project — recordings and edits — lives in that folder.
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  const isChrome = /Chrome\//.test(ua) && !/Edg\/|OPR\/|SamsungBrowser|YaBrowser/.test(ua);
  if (!isChrome) {
    return (
      <main className="mx-auto flex min-h-dvh w-full max-w-2xl flex-col gap-4 p-6 text-[var(--text-primary)]">
        <h1 className="text-xl font-semibold">BestTake Record</h1>
        <p className="text-sm text-[var(--text-secondary)]">
          BestTake Record runs only in Google Chrome because Chrome saves recordings and edits
          directly to a folder on your computer. Open this address in Google Chrome.
        </p>
      </main>
    );
  }

  return (
    <main
      data-testid="studio-root"
      className="flex min-h-dvh w-full flex-col bg-[var(--bg-canvas)] text-[var(--text-primary)] lg:h-dvh lg:overflow-hidden"
    >
      <StudioSidebarHeader
        variant="mobile"
        mode={activePanel}
        onModeChange={handleModeChange}
        takeCount={recordTakes.length}
        recordingPhase={recordPhase}
      />

      {projectNotice || recoveredTakes.length > 0 ? (
        <div className="fixed bottom-3 left-3 z-40 flex max-w-md flex-col gap-2">
          {projectNotice ? (
            <div
              role="status"
              className="flex items-start gap-2 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-panel)]/95 px-3 py-2 text-xs text-[var(--text-primary)] shadow-2xl backdrop-blur-md"
            >
              <p className="min-w-0 flex-1 leading-snug">{projectNotice}</p>
              <button
                type="button"
                onClick={() => setProjectNotice(null)}
                aria-label="Dismiss notice"
                className="shrink-0 rounded px-1.5 py-0.5 text-[11px] text-[var(--text-muted)] hover:bg-white/10 hover:text-[var(--text-primary)]"
              >
                Dismiss
              </button>
            </div>
          ) : null}

          {recoveredTakes.length > 0 ? (
            <div className="rounded-xl border border-amber-500/40 bg-[var(--bg-panel)]/95 px-3 py-2 text-xs text-[var(--text-primary)] shadow-2xl backdrop-blur-md">
              <p className="font-semibold text-amber-200">Recovered recordings</p>
              <ul className="mt-1.5 flex flex-col gap-1.5">
                {recoveredTakes.map((t) => (
                  <li key={t.id} className="flex items-center justify-between gap-2">
                    <span className="min-w-0 flex-1 truncate">{t.closedFile}</span>
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        onClick={() => handleRecoveredKeep(t.id)}
                        className="rounded border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2 py-0.5 text-[11px] font-medium hover:border-[var(--accent)]"
                      >
                        Keep
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleRecoveredDelete(t.id)}
                        className="rounded border border-rose-500/40 bg-rose-500/15 px-2 py-0.5 text-[11px] font-medium text-rose-200 hover:bg-rose-500/25"
                      >
                        Delete
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      ) : null}

      <div
        className={
          activePanel === 'cutexport'
            ? 'flex min-h-0 w-full flex-1 flex-col overflow-hidden'
            : 'hidden'
        }
      >
        <ClickCutPanel
          key={projectKey}
          active={activePanel === 'cutexport'}
          sidebarHeaderSlot={
            activePanel === 'cutexport' ? (
              <StudioSidebarHeader
                variant="sidebar"
                mode={activePanel}
                onModeChange={handleModeChange}
                takeCount={recordTakes.length}
                recordingPhase={recordPhase}
              />
            ) : null
          }
          projectKey={projectKey}
          takes={panelTakes}
          imageFiles={imageFiles}
          editorSession={
            (projectRef.current?.editor as SerializedProjectSession | null | undefined) ??
            null
          }
          manifestJson={projectRef.current ? JSON.stringify(projectRef.current) : null}
          onEditorSessionChange={handleEditorSessionChange}
          onAdoptFolderFiles={handleAdoptFolderFiles}
          onImportFiles={handleImportFiles}
          onImportImages={handleImportImages}
          onPrepareExportFile={projectSummary ? handlePrepareExportFile : undefined}
          onPrepareDualExportFiles={
            projectSummary ? handlePrepareDualExportFiles : undefined
          }
          defaultExportName={defaultExportName}
          defaultExportBaseName={projectSummary?.folderName || 'Homework'}
          existingExportNames={existingExportNames}
          onNotify={pushToast}
        />
      </div>

      <div
        className={
          activePanel === 'record'
            ? 'grid min-h-0 w-full flex-1 grid-cols-1 gap-2 p-2 lg:grid-cols-[minmax(0,1fr)_330px] xl:grid-cols-[minmax(0,1fr)_360px]'
            : 'hidden'
        }
      >
        <div className="flex min-h-0 min-w-0 flex-col">
          <PreviewStage
            canvasRef={canvasRefCallback}
            layout={layout}
            recordingPhase={recordPhase}
            elapsedMs={elapsedMs}
            onPresetChange={handlePresetChange}
            onSwapToggle={handleSwapToggle}
            onRectReset={handleRectReset}
            onRectChange={handleRectChange}
            onRectCommit={handleRectCommit}
            transportSlot={
              <RecordingPanel
                resolution={resolution}
                onResolutionChange={handleResolutionChange}
                recordingPhase={recordPhase}
                onStartRecording={() => void startRecording()}
                onStopRecording={() => void stopRecording()}
                onPauseResume={() => pauseResumeRef.current()}
                elapsedMs={elapsedMs}
                directoryName={directoryName}
                folderPermissionPending={folderPermissionPending}
                onPickFolder={handleFolderButtonClick}
                recordError={recordError}
                recordBlockReason={recordBlockReason}
              />
            }
          />
        </div>

        <aside className="flex h-full min-h-0 flex-col overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-panel)]">
          {activePanel === 'record' ? (
            <StudioSidebarHeader
              variant="sidebar"
              mode={activePanel}
              onModeChange={handleModeChange}
              takeCount={recordTakes.length}
              recordingPhase={recordPhase}
            />
          ) : null}

          <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-2.5">
            {/* Compact Homework Folder Strip */}
            <div className="flex flex-col gap-1">
              <button
                type="button"
                data-testid="pick-folder-btn"
                disabled={recordPhase !== 'idle'}
                onClick={handleFolderButtonClick}
                title={directoryName ? `Homework folder: ${directoryName}` : 'Set up homework folder'}
                className="flex min-h-8 w-full items-center gap-2 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 text-left text-xs font-medium text-[var(--text-primary)] hover:border-[var(--accent)]/60 disabled:cursor-not-allowed disabled:opacity-45"
              >
                <Folder className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate">
                  {folderPermissionPending
                    ? `Reconnect “${directoryName ?? 'Folder'}”…`
                    : directoryName
                      ? directoryName
                      : 'Choose Folder…'}
                </span>
                {folderPermissionPending ? (
                  <span
                    aria-hidden="true"
                    className="h-2 w-2 shrink-0 rounded-full bg-amber-400"
                  />
                ) : folderSelected && directoryName ? (
                  <span
                    aria-hidden="true"
                    className="h-2 w-2 shrink-0 rounded-full bg-emerald-400"
                  />
                ) : null}
              </button>
              <span data-testid="storage-tier" className="visually-hidden">
                {storageTier}
              </span>
              {folderError ? (
                <p
                  role="alert"
                  className={`rounded-lg border px-2 py-1 text-[11px] leading-snug ${
                    folderBlocked
                      ? 'border-amber-500/40 bg-amber-950/60 text-amber-100'
                      : 'border-rose-500/40 bg-rose-950/60 text-rose-100'
                  }`}
                >
                  {folderError}
                </p>
              ) : null}
            </div>

            <SourcePanel
              cameras={cameras}
              mainDeviceId={mainDeviceId}
              onMainDeviceChange={(id) => void handleMainDeviceChange(id)}
              secondDeviceId={secondDeviceId}
              onSecondDeviceChange={handleSecondDeviceChange}
              activeSource={sourceKind === 'none' ? null : sourceKind}
              onToggleSource={handleToggleSource}
              onOpenPhonePanel={() => {
                setPhonePairingError(null);
                setPhoneModalOpen(true);
              }}
              phoneStatus={phoneStatus}
              phoneConnected={phoneConnected}
              onDisconnectPhone={handleDisconnectPhone}
              cameraError={cameraError}
              sourceNote={sourceNote}
              duplicateWarning={duplicateWarning}
              vdoCaptured={vdoCaptured}
              onCaptureVdoTab={() => void handleCaptureVdoTab()}
              iriunCamera={iriunCamera}
              onRecheckDevices={handleRecheckDevices}
            />

            <AudioPanel
              microphones={microphones}
              micDeviceId={micDeviceId}
              onMicDeviceChange={(id) => void handleMicChange(id)}
              audioError={audioError}
              autoDetectedMic={autoDetectedMic}
            />

            <AudioWaveform
              getAnalyser={() => audioRef.current?.getRecordingAnalyser() ?? null}
              active={activePanel === 'record'}
            />

            <section
              aria-label="Your recordings for this homework"
              className="flex min-h-0 flex-1 flex-col gap-1.5 border-t border-[var(--border-subtle)] pt-2"
            >
              <div className="flex items-center justify-between gap-2 text-xs">
                <h2 className="m-0 text-xs font-semibold text-[var(--text-secondary)]">
                  Saved Clips
                </h2>
                {projectSummary ? (
                  <span className="mono-num text-[11px] text-[var(--text-muted)]">
                    {projectSummary.takeCount} take{projectSummary.takeCount === 1 ? '' : 's'}
                    {projectSummary.cutCount > 0 ? ` · ${projectSummary.cutCount} cut` : ''}
                  </span>
                ) : null}
              </div>

              {recordTakes.length > 0 ? (
                <div className="min-h-[56px] flex-1 overflow-y-auto pr-0.5">
                  <ul className="flex flex-col gap-1">
                    {recordTakes.map((t) => {
                      const isClosing =
                        t.status === 'intermediate' || closingTakeIds.includes(t.id);
                      const recordedLabel = formatCompactRecordedAt(t.createdAt);
                      const recordedTitle = formatFullRecordedAt(t.createdAt);
                      return (
                        <li
                          key={t.id}
                          className="flex flex-wrap items-center justify-between gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/60 px-2 py-1 text-xs"
                        >
                          <div className="flex min-w-0 flex-1 items-center gap-1.5">
                            <span className="shrink-0 font-semibold text-[var(--text-primary)]">
                              {t.title}
                            </span>
                            <span
                              className="min-w-0 flex-1 truncate text-[11px] text-[var(--text-muted)]"
                              title={t.closedFileName}
                            >
                              {t.closedFileName}
                            </span>
                            {recordedLabel && t.createdAt ? (
                              <time
                                dateTime={new Date(t.createdAt).toISOString()}
                                title={recordedTitle ? `Recorded ${recordedTitle}` : undefined}
                                data-testid={`record-take-time-${t.id}`}
                                className="mono-num shrink-0 text-[10px] text-[var(--text-muted)]"
                              >
                                {recordedLabel}
                              </time>
                            ) : null}
                            <span className="mono-num shrink-0 text-[11px] text-[var(--text-secondary)]">
                              {Math.round(t.durationSec)}s
                            </span>
                            {isClosing ? (
                              <span className="shrink-0 rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-medium text-amber-300">
                                Saving…
                              </span>
                            ) : null}
                          </div>

                          {t.missing ? (
                            <div className="flex flex-col gap-1 pt-1 text-[11px]">
                              <span className="font-medium text-amber-200">
                                Missing from folder — kept in timeline.
                              </span>
                              <div className="flex flex-wrap gap-1">
                                <button
                                  type="button"
                                  onClick={handleFolderButtonClick}
                                  className="rounded border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2 py-0.5 hover:border-[var(--accent)]"
                                >
                                  Choose folder…
                                </button>
                                <button
                                  type="button"
                                  onClick={() => void handleRemoveMissingTake(t.id)}
                                  className="rounded border border-rose-500/40 bg-rose-500/15 px-2 py-0.5 text-rose-200 hover:bg-rose-500/25"
                                >
                                  Remove
                                </button>
                              </div>
                              <span className="text-[10px] leading-snug text-[var(--text-muted)]">
                                If the missing recording is in another copy of this homework folder,
                                choose that copy instead — it will open with everything in it.
                                Removing does not delete files; restoring the file puts it back in
                                place.
                              </span>
                            </div>
                          ) : (
                            <button
                              type="button"
                              disabled={isClosing}
                              onClick={() => void handleDeleteProjectTake(t.id)}
                              aria-label={`Delete ${t.title}`}
                              title={`Delete ${t.title}`}
                              className="shrink-0 rounded border border-[var(--border-subtle)] p-1 text-[var(--text-muted)] hover:border-rose-500/50 hover:text-rose-300 disabled:cursor-not-allowed disabled:opacity-40"
                            >
                              <svg
                                aria-hidden="true"
                                viewBox="0 0 24 24"
                                width="13"
                                height="13"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="2"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                              >
                                <path d="M3 6h18" />
                                <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
                                <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                                <line x1="10" y1="11" x2="10" y2="17" />
                                <line x1="14" y1="11" x2="14" y2="17" />
                              </svg>
                            </button>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ) : null}

              <SavedClipsFooter
                takeCount={recordTakes.length}
                onEdit={() => setActivePanel('cutexport')}
                onOpenDifferentFolder={() => {
                  setFolderError(null);
                  setFolderBlocked(false);
                  setFolderModalOpen(true);
                }}
              />
            </section>
          </div>
        </aside>
      </div>

      <ClassroomFeedbackHud phase={recordPhase} elapsedMs={elapsedMs} />

      <FolderSetupModal
        open={folderModalOpen}
        onClose={() => setFolderModalOpen(false)}
        workspaceName={workspaceName}
        workspacePending={workspacePending}
        subfolders={workspaceSubfolders}
        activeFolderName={directoryName}
        error={folderError}
        busy={folderModalBusy}
        onSelectWorkspace={handleSelectWorkspace}
        onReconnectWorkspace={handleReconnectFolder}
        onOpenStandaloneFolder={handleOpenStandaloneFolder}
        onCreateHomework={handleCreateHomework}
        onOpenSubfolder={handleOpenSubfolder}
      />

      <PhoneConnectModal
        open={phoneModalOpen}
        onClose={() => setPhoneModalOpen(false)}
        peerUrl={peerUrl}
        peerStatus={phoneStatus}
        isConnected={phoneConnected}
        pairingError={phonePairingError}
        onEnsurePeerJs={handleEnsurePeerJs}
        onResetPeerJs={handleResetPeerJs}
      />

      <ToastStack toasts={toasts} onDismiss={dismissToast} />

      <video ref={mainVideoRef} autoPlay playsInline muted style={hiddenVideoStyle} aria-hidden="true" />
      <video ref={subVideoRef} autoPlay playsInline muted style={hiddenVideoStyle} aria-hidden="true" />
    </main>
  );
}
