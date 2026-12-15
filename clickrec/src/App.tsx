import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  CalibrationOutcome,
  CalibrationPcmCapture,
  ClickerTelemetry,
  ClickTemplate,
  NormalizedRect,
  PhoneStatusPacket,
  PipLayoutState,
  PipPreset,
  ResolutionPreset,
  StorageTier,
} from './types/clickrec';
import { AudioEngine } from './audio/audioEngine';
import {
  applyMicSelection,
  buildStreamAfterAudioInit,
} from './audio/audioReadiness';
import { calibrateFromPcm } from './dsp/realtimeClicker';
import {
  analysePromptCapture,
  buildClickTemplate,
  templateHasDecay,
} from './dsp/clickTemplate';
import { PipCompositor } from './video/compositor';
import { loadPipLayout, savePipLayout } from './layout/pipLayout';
import {
  listMediaDevices,
  openDisplayTabCapture,
  openMainCamera,
  openSecondCamera,
  stopStream,
} from './sources/cameraSources';
import { findIriunCamera } from './sources/vdoNinja';
import { PhoneHostSession } from './webrtc/signaling';
import { buildPhoneConnectUrl, parsePhoneConnectUrl } from './webrtc/qrCodec';
import { SourceStreamCache, type CachedSourceKind } from './sources/sourceStreams';
import { RecorderEngine } from './recording/recorderEngine';
import { negotiateWebmRecorderMime } from './recording/mimeNegotiator';
import { StorageSinkManager } from './storage/storageSink';
import { loadDirectoryHandle, saveDirectoryHandle } from './storage/directoryStore';
import { buildClickCutProjectJson } from './export/clickcutExport';
import { WakeLockManager } from './utils/wakeLock';
import { PreviewStage } from './components/PreviewStage';
import { SourcePanel, type SourceKindUi } from './components/SourcePanel';
import { PhoneConnectModal } from './components/PhoneConnectModal';
import { ClickerPanel } from './components/ClickerPanel';
import { CalibrationModal } from './components/CalibrationModal';
import { RecordingPanel } from './components/RecordingPanel';
import { AudioWaveform } from './components/AudioWaveform';
import { ClassroomFeedbackHud } from './components/ClassroomFeedbackHud';
import { PhoneCameraView } from './components/PhoneCameraView';
import { ClickCutPanel, type PanelTakeInput } from './clickcut/PanelApp';
import { applyEditorSessionToManifest } from './clickcut/editorBridge';
import type { SerializedProjectSession } from './clickcut/types/project';
import SavedClipsFooter from './components/SavedClipsFooter';
import HomeworkGuidance from './components/HomeworkGuidance';
import { assessFolderGate, startRecordingBlockReason } from './combined/folderGate';
import {
  CLICK_PRE_GUARD_MS,
  FALLBACK_CLICK_DECAY_MS,
  MonitorSession,
  type MonitorPhase,
} from './combined/monitoring';
import {
  allocateTakeNumber,
  checkFormatLock,
  createProjectManifest,
  loadProject,
  rebuildProjectFromScan,
  saveProject,
  takeIdentity,
  updateTake,
  writeFileAtomic,
  type ProjectFormat,
  type ProjectManifest,
} from './combined/project';
import {
  closedNameForBase,
  companionNameForBase,
  intermediateNameForBase,
  recordingBaseName,
} from './combined/takeNaming';
import { DELETED_FOLDER_NAME, moveFileToDeleted } from './combined/moveToDeleted';
import { countCuts, deleteTakeImpact, removeTakeSegments } from './combined/editState';
import { fingerprint, matchFilesToTakes } from './combined/identity';
import { closedFileFor, intermediateFileFor, nextExportName } from './combined/lifecycle';
import {
  closeTakeInStore,
  closeTakeWithRangesInStore,
  recoverOrphansInStore,
  registerIntermediateTake,
  type CloseFn,
  type RangesCloseFn,
} from './combined/closeTake';
import {
  closeIntermediateRangesToMp4,
  closeIntermediateToMp4,
  probeDurationSec,
  readEmbeddedTakeId,
} from './combined/transcode';
import { FsProjectStore } from './combined/fsProjectStore';
import { newStableId } from './combined/project';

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
  const hostRef = useRef<PhoneHostSession | null>(null);
  const wakeLockRef = useRef<WakeLockManager | null>(null);

  if (!recorderRef.current) recorderRef.current = new RecorderEngine();
  if (!sinkRef.current) sinkRef.current = new StorageSinkManager();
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

  const [telemetry, setTelemetry] = useState<ClickerTelemetry | null>(null);
  const [cooldownMs, setCooldownMs] = useState(1750);
  const cooldownMsRef = useRef(1750);
  const [chimeEnabled, setChimeEnabled] = useState(false);
  const chimeRef = useRef(false);
  const [phoneMixEnabled, setPhoneMixEnabled] = useState(false);
  const [audioError, setAudioError] = useState<string | null>(null);
  const [fsmNote, setFsmNote] = useState<string | null>(null);
  const [cutoffHz, setCutoffHz] = useState(5000);
  const [sensitivity, setSensitivity] = useState(0.5);
  const audioReadyRef = useRef(false);
  // Microphones calibrated this session (device id, '' for the
  // default). Monitoring requires the selected microphone to be in
  // this set: the student calibrates with their own clicker in their
  // own room before the first Start Monitoring, and can re-run the
  // calibration at any time.
  const calibratedMicsRef = useRef<Set<string>>(new Set());
  const [calibratedMicIds, setCalibratedMicIds] = useState<string[]>([]);
  // The applied calibration's template, and whether it carries the
  // measured click decay. Monitoring's guarded span boundaries need
  // the decay; a template without one (built before decay was
  // measured) does not satisfy the gate — the student recalibrates.
  const appliedTemplateRef = useRef<ClickTemplate | null>(null);
  const [templateDecayOk, setTemplateDecayOk] = useState(false);

  // ----- Monitoring (the one recording workflow) -----
  // Start Monitoring (at the laptop) starts the click detector
  // listening; each click then toggles recording <-> paused, and
  // only the recorded spans are kept, joined into one take at Stop
  // Monitoring. The MonitorSession (combined/monitoring.ts) owns the
  // phase, the cooldown gate and the span list; the refs below hold
  // the session and the take it is recording into.
  const monitorRef = useRef<MonitorSession | null>(null);
  const [monitorPhase, setMonitorPhase] = useState<MonitorPhase>('idle');
  const monitorPhaseRef = useRef<MonitorPhase>('idle');
  const [elapsedMs, setElapsedMs] = useState(0);
  const monitorTakeRef = useRef<{
    id: string;
    base: string;
    intermediateFile: string;
    closedFile: string;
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
  // Whether the student has selected the homework folder in this
  // session — by picking it in Chrome's folder picker, or by the
  // explicit Reconnect act that re-grants the folder restored from a
  // previous visit. Nothing else sets this: the sink restoring a
  // handle silently at page load does not, and neither does clicking
  // a Choose/Open-folder button until the picker it opens returns a
  // folder. The folder gate requires an in-session selection, so a
  // recording can never start into a folder the student did not
  // choose this visit.
  const [folderSelected, setFolderSelected] = useState(false);
  const folderSelectedRef = useRef(false);
  const markFolderSelected = useCallback(() => {
    folderSelectedRef.current = true;
    setFolderSelected(true);
  }, []);
  const [recordError, setRecordError] = useState<string | null>(null);
  // ----- Combined Best Take app (Record / Edit & Export) -----
  const [activePanel, setActivePanel] = useState<'record' | 'cutexport'>('record');
  const activePanelRef = useRef(activePanel);
  activePanelRef.current = activePanel;
  const [panelTakes, setPanelTakes] = useState<PanelTakeInput[]>([]);
  /**
   * Record-panel rows for every manifest take (including ones whose
   * file is missing), parallel to panelTakes' editing inputs.
   */
  const [recordTakes, setRecordTakes] = useState<
    Array<{ id: string; title: string; closedFileName: string; durationSec: number; missing: boolean }>
  >([]);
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
  /**
   * The take ids the editor panel has been seeded with for the
   * current project — the set the editor-session bridge treats as
   * authoritative (see clickcut/editorBridge.ts).
   */
  const editorSeededIdsRef = useRef<Set<string>>(new Set());

  const [phoneModalOpen, setPhoneModalOpen] = useState(false);
  const [calibModalOpen, setCalibModalOpen] = useState(false);
  const [phoneStatus, setPhoneStatus] = useState('Not connected');
  const [peerUrl, setPeerUrl] = useState<string | null>(null);
  const peerStartedRef = useRef(false);

  // ----- Helpers -----
  const getAudio = useCallback((): AudioEngine => {
    if (!audioRef.current) audioRef.current = new AudioEngine();
    return audioRef.current;
  }, []);

  const showSubStream = useCallback((stream: MediaStream | null) => {
    if (subVideoRef.current) {
      subVideoRef.current.srcObject = stream;
      if (stream) subVideoRef.current.play().catch(() => {});
    }
  }, []);

  const getHost = useCallback((): PhoneHostSession => {
    if (!hostRef.current) {
      const host = new PhoneHostSession();
      host.onRemoteStream((stream) => {
        // Cache the phone stream under its own kind; show it only when Phone
        // is the selected source, and never disturb the other sources.
        subStreamsRef.current?.set('phone', stream);
        if (sourceKindRef.current === 'phone') {
          showSubStream(stream);
        }
        if (stream) {
          audioRef.current?.setPhoneAudioStream(stream);
          setPhoneStatus('Connected');
          // Pairing succeeded: close the pairing modal immediately and
          // return to the main studio view (Phone source stays toggled on).
          setPhoneModalOpen(false);
        }
      });
      host.onConnectionState((state) => {
        setPhoneStatus(state.charAt(0).toUpperCase() + state.slice(1));
        if (state === 'connected') {
          setPhoneModalOpen(false);
        }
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
      setMicDeviceId((prev) =>
        prev && lists.microphones.some((m) => m.deviceId === prev)
          ? prev
          : lists.microphones[0].deviceId,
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
    void initCameras();

    const onDeviceChange = () => {
      void refreshDevices().catch(() => {});
    };
    navigator.mediaDevices?.addEventListener?.('devicechange', onDeviceChange);

    return () => {
      cancelled = true;
      navigator.mediaDevices?.removeEventListener?.('devicechange', onDeviceChange);
      compositor.dispose();
      stopStream(mainStreamRef.current);
      for (const owned of subOwnedRef.current.values()) {
        stopStream(owned);
      }
      subOwnedRef.current.clear();
      mainStreamRef.current = null;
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
  }, []);

  const handlePresetChange = useCallback(
    (preset: PipPreset) => {
      applyLayout({ ...layoutRef.current, preset }, true);
    },
    [applyLayout],
  );

  const handleFreeformToggle = useCallback(
    (enabled: boolean) => {
      applyLayout({ ...layoutRef.current, freeformEnabled: enabled }, true);
    },
    [applyLayout],
  );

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
    if (monitorRef.current) return;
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
      if (kind === 'phone') {
        setPhoneModalOpen(true);
      } else if (kind === 'iriun' && !cached) {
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
  const handleStartPeerJs = useCallback(() => {
    if (peerStartedRef.current) return;
    peerStartedRef.current = true;
    const host = getHost();
    setPhoneStatus('Connecting');
    host
      .startPeerJs()
      .then((peerId) => {
        // The QR code encodes the full connect URL, peer id included, so
        // scanning it opens the phone page and auto-connects.
        setPeerUrl(buildPhoneConnectUrl(window.location.href, peerId));
        setPhoneStatus('Waiting for phone');
      })
      .catch(() => {
        peerStartedRef.current = false;
        setPhoneStatus('PeerJS unavailable');
      });
  }, [getHost]);

  // ----- Clicker handlers -----
  const handleMicChange = useCallback(
    async (deviceId: string) => {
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

  const handleCooldownChange = useCallback((ms: number) => {
    setCooldownMs(ms);
    cooldownMsRef.current = ms;
  }, []);

  const handleChimeChange = useCallback((enabled: boolean) => {
    setChimeEnabled(enabled);
    chimeRef.current = enabled;
  }, []);

  const handlePhoneMixChange = useCallback(
    (enabled: boolean) => {
      setPhoneMixEnabled(enabled);
      getAudio().setPhoneAudioMixEnabled(enabled);
    },
    [getAudio],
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
    const manifest = createProjectManifest('Best Take Project', currentProjectFormat());
    projectRef.current = manifest;
    projectRef.current = await saveProject(store, manifest);
    return projectRef.current;
  }, [projectStore, currentProjectFormat]);

  const mediabunnyClose: CloseFn = useCallback(async (bytes, expectedDurationSec, takeId) => {
    const blob = new Blob([bytes as BlobPart], { type: 'video/webm' });
    const result = await closeIntermediateToMp4(blob, expectedDurationSec, takeId);
    return {
      mp4Bytes: new Uint8Array(await result.mp4.arrayBuffer()),
      durationSec: result.durationSec,
      verified: result.verified,
      problems: result.problems,
    };
  }, []);

  const mediabunnyRangesClose: RangesCloseFn = useCallback(async (bytes, ranges, takeId) => {
    const blob = new Blob([bytes as BlobPart], { type: 'video/webm' });
    const result = await closeIntermediateRangesToMp4(blob, ranges, takeId);
    return {
      mp4Bytes: new Uint8Array(await result.mp4.arrayBuffer()),
      durationSec: result.durationSec,
      verified: result.verified,
      problems: result.problems,
    };
  }, []);

  /** Launch scan: close orphan intermediates automatically (see lifecycle.ts). */
  const runRecoveryScan = useCallback(async () => {
    const store = projectStore();
    if (!store) return;
    try {
      const { manifest, recovered, problems } = await recoverOrphansInStore(store, mediabunnyClose);
      if (manifest) projectRef.current = manifest;
      if (recovered.length > 0) {
        setRecoveredTakes(recovered.map((t) => ({ id: t.id, closedFile: t.closedFile })));
        setProjectNotice(
          `Recovered ${recovered.length} unfinished recording(s) from an earlier session; each was closed to MP4 automatically. Keep or delete each below.`,
        );
      }
      if (problems.length > 0) {
        setProjectNotice((prev) => [prev, ...problems].filter(Boolean).join(' '));
      }
      await syncProjectFromFolder();
    } catch {
      // Recovery is best-effort at launch; the files remain on disk for
      // the next launch's scan.
    }
  }, [projectStore, mediabunnyClose]);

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
      if (projectRef.current) {
        projectRef.current = {
          ...projectRef.current,
          takes: projectRef.current.takes.filter((t) => t.id !== id),
        };
        await saveProject(store, projectRef.current).catch(() => {});
      }
    }
    setRecoveredTakes((prev) => prev.filter((t) => t.id !== id));
  }, [projectStore, recoveredTakes]);

  // ----- Folder sync: load, reconcile, summarise -----

  /**
   * Builds the panel inputs from the manifest: the editor's takes
   * (closed takes whose files are in the folder, with their blobs)
   * and the Record panel's rows (every take, missing ones flagged).
   */
  const buildPanelTakes = useCallback(
    async (
      manifest: ProjectManifest,
      store: FsProjectStore,
    ): Promise<{
      inputs: PanelTakeInput[];
      rows: Array<{ id: string; title: string; closedFileName: string; durationSec: number; missing: boolean }>;
    }> => {
      const present = new Set(await store.listFiles());
      const inputs: PanelTakeInput[] = [];
      const rows: Array<{ id: string; title: string; closedFileName: string; durationSec: number; missing: boolean }> = [];
      for (const [i, take] of manifest.takes.entries()) {
        const missing =
          take.status !== 'intermediate' && !present.has(take.closedFile);
        rows.push({
          id: take.id,
          title: `Take ${i + 1}`,
          closedFileName: take.closedFile,
          durationSec: take.durationSec,
          missing,
        });
        if (missing || take.status === 'intermediate') continue;
        const bytes = await store.readFile(take.closedFile);
        if (!bytes) {
          rows[rows.length - 1].missing = true;
          continue;
        }
        inputs.push({
          id: take.id,
          closedFileName: take.closedFile,
          videoBlob: new Blob([bytes as BlobPart], { type: 'video/mp4' }),
          durationSec: take.durationSec,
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
      rows: Array<{ id: string; title: string; closedFileName: string; durationSec: number; missing: boolean }>;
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

  // ----- Edit & Export panel host channels -----
  /**
   * The panel's autosave: the serialized editor session is stored
   * in project.json, and the manifest's timeline and per-take
   * markers are derived from it on the same save (editorBridge).
   */
  const handleEditorSessionChange = useCallback(
    (session: SerializedProjectSession) => {
      const manifest = projectRef.current;
      if (!manifest) return;
      const next = applyEditorSessionToManifest(
        manifest,
        session,
        editorSeededIdsRef.current,
      );
      projectRef.current = next;
      void persistProject(next);
    },
    // persistProject is defined below; the callback runs after mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  /** Registers one folder MP4 as a closed take; returns its panel input. */
  const adoptFolderFile = useCallback(
    async (
      manifest: ProjectManifest,
      store: FsProjectStore,
      name: string,
    ): Promise<{ manifest: ProjectManifest; input: PanelTakeInput | null }> => {
      const bytes = await store.readFile(name);
      if (!bytes) return { manifest, input: null };
      const blob = new Blob([bytes as BlobPart], { type: 'video/mp4' });
      const embeddedId = await readEmbeddedTakeId(blob);
      const durationSec = (await probeDurationSec(blob)) ?? 0;
      const id =
        embeddedId && !manifest.takes.some((t) => t.id === embeddedId)
          ? embeddedId
          : newStableId('take');
      const take = {
        id,
        intermediateFile: intermediateFileFor(id),
        closedFile: name,
        durationSec,
        sizeBytes: bytes.byteLength,
        status: 'closed' as const,
        createdAt: Date.now(),
        fingerprint: fingerprint(bytes, durationSec, bytes.byteLength),
      };
      const next: ProjectManifest = { ...manifest, takes: [...manifest.takes, take] };
      return {
        manifest: next,
        input: { id, closedFileName: name, videoBlob: blob, durationSec },
      };
    },
    [],
  );

  /**
   * Panel "Add Takes": video files in the folder that the project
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
      projectRef.current = manifest;
      await persistProject(manifest);
      applyPanelTakes(await buildPanelTakes(manifest, store));
    }
    return added;
    // persistProject (declared below) is used through the closure;
    // it is initialised before any panel callback can run.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectStore, ensureProject, adoptFolderFile, buildPanelTakes, applyPanelTakes]);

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
        projectRef.current = manifest;
        await persistProject(manifest);
        applyPanelTakes(await buildPanelTakes(manifest, store));
      }
      return added;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [projectStore, ensureProject, adoptFolderFile, buildPanelTakes, applyPanelTakes],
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

  /**
   * Loads the project from the granted folder: backup fallback when the
   * project file is unreadable, a rebuild from the folder's recordings
   * when both copies are unusable, and identity reconciliation for
   * files renamed outside the app. The granted folder's project
   * becomes the current project.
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
        notices.push('The project file could not be read, so its backup copy was used. No recordings were lost.');
      }
    } else {
      const names = await store.listFiles();
      const mp4s = names.filter((n) => n.toLowerCase().endsWith('.mp4'));
      if (mp4s.length > 0) {
        manifest = rebuildProjectFromScan(
          sinkRef.current?.getDirectoryName() ?? 'Best Take Project',
          currentProjectFormat(),
          mp4s.map((name) => ({ name })),
        );
        manifest = await saveProject(store, manifest);
        notices.push(
          'The project file and its backup could not be read. A new project file was built from the recordings in this folder: every recording was recovered, but cuts and markers could not be recovered.',
        );
      } else {
        manifest = await saveProject(
          store,
          createProjectManifest('Best Take Project', currentProjectFormat()),
        );
      }
    }

    // The folder the student chose is the project: the chosen folder's
    // project simply becomes the current one, with no confirmation and
    // no mismatch state. Nothing is lost by switching — every change
    // to the previously open project was saved into its own folder at
    // the moment it was made (takes, markers, cuts and deletions all
    // persist immediately), so that project stands complete in its
    // folder and reopens exactly as left.

    // Identity reconciliation: a file renamed outside the app is found
    // by the identity inside the video file, then by fingerprint.
    const fileNames = await store.listFiles();
    const scanned = [];
    for (const name of fileNames) {
      if (!name.toLowerCase().endsWith('.mp4')) continue;
      const bytes = await store.readFile(name);
      if (!bytes) continue;
      const blob = new Blob([bytes as BlobPart], { type: 'video/mp4' });
      const embeddedId = await readEmbeddedTakeId(blob);
      const durationSec = (await probeDurationSec(blob)) ?? 0;
      scanned.push({
        name,
        sizeBytes: bytes.byteLength,
        durationSec,
        ...(embeddedId ? { embeddedId } : {}),
        fingerprint: fingerprint(bytes, durationSec, bytes.byteLength),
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
          notices.push(
            `Take ${takeNo}: \u201C${take.closedFile}\u201D is now named \u201C${match.fileName}\u201D. It is the same recording; nothing in it has changed. The app will keep calling it Take ${takeNo}.`,
          );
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
    // A video file in the folder that carries a take identity the
    // project does not know — for example a recording that was removed
    // and later found and copied back — is added back as a take. It is
    // not placed in the finished video; the student adds it explicitly.
    const claimedNames = new Set(
      matches.filter((mm) => mm.status === 'found').map((mm) => mm.fileName),
    );
    for (const sc of scanned) {
      if (claimedNames.has(sc.name)) continue;
      if (!sc.embeddedId) continue;
      // Known means the identity is one of this project's takes —
      // compared against each take's recorded identity (which is
      // what the file's tag carries), not only its id.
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
            createdAt: Date.now(),
            fingerprint: sc.fingerprint,
          },
        ],
      };
      changed = true;
      notices.push(
        `Found \u201C${sc.name}\u201D in this folder and added it back as a recording. It is not in your finished video yet; add it in \u201CEdit and export these recordings\u201D if it belongs there.`,
      );
    }
    if (missingNames.length === 1) {
      notices.push(
        `This recording is missing from this folder: ${missingNames[0]}. Its place in your finished video is being kept. Choose the folder that has it, or remove the recording, before exporting.`,
      );
    } else if (missingNames.length > 1) {
      notices.push(
        `These recordings are missing from this folder: ${missingNames.join(', ')}. Their places in your finished video are being kept. Choose the folder that has them, or remove the recordings, before exporting.`,
      );
    }
    if (changed) manifest = await saveProject(store, manifest);

    projectRef.current = manifest;
    const cuts = countCuts(manifest);
    setProjectSummary({
      folderName: sinkRef.current?.getDirectoryName() ?? manifest.name,
      lastSaved: manifest.updatedAt,
      takeCount: manifest.takes.length,
      cutCount: cuts,
    });
    applyPanelTakes(await buildPanelTakes(manifest, store));
    setProjectKey(`${manifest.projectId}-${Date.now()}`);
    await refreshExportNames();
    setProjectNotice(notices.join(' '));
  }, [projectStore, currentProjectFormat, buildPanelTakes, applyPanelTakes, refreshExportNames]);

  const persistProject = useCallback(
    async (manifest: ProjectManifest) => {
      const store = projectStore();
      if (!store) return;
      projectRef.current = await saveProject(store, manifest);
      const saved = projectRef.current;
      setProjectSummary((prev) =>
        prev
          ? { ...prev, lastSaved: saved.updatedAt, takeCount: saved.takes.length, cutCount: countCuts(saved) }
          : prev,
      );
    },
    [projectStore],
  );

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
            return `part ${pos} of your finished video (${mmss(seg.startSec)}\u2013${mmss(seg.endSec)} inside this recording)`;
          })
          .join('; ');
        const ok = window.confirm(
          `${takeTitle} is used in your finished video: ${parts}. Deleting it will move its file to a folder named \u201C${DELETED_FOLDER_NAME}\u201D inside this homework folder and remove those parts. Delete it anyway?`,
        );
        if (!ok) return;
      } else {
        const ok = window.confirm(
          `Delete ${takeTitle}? It is not in your finished video. Its file will be moved to a folder named \u201C${DELETED_FOLDER_NAME}\u201D inside this homework folder, where you can get it back in your file app.`,
        );
        if (!ok) return;
      }
      // Move, never hard-delete: the file goes to the Deleted folder
      // inside this homework folder (a web page cannot use the
      // computer's Recycle Bin or Trash). The move copies and verifies
      // before removing the original; if it fails, the take stays in
      // the project and the student is told.
      try {
        const deletedStore = await store.openSubfolder(DELETED_FOLDER_NAME);
        await moveFileToDeleted(store, deletedStore, take.closedFile);
        const present = new Set(await store.listFiles());
        if (present.has(take.intermediateFile)) {
          await moveFileToDeleted(store, deletedStore, take.intermediateFile);
        }
      } catch (err) {
        setProjectNotice(
          `${takeTitle} was not deleted: its file could not be moved to the ${DELETED_FOLDER_NAME} folder (${errorMessage(err, 'unknown error')}). The recording is still in your homework.`,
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
      setProjectNotice('The missing recording was removed from the project. Its parts are no longer in your finished video.');
    },
    [projectStore, persistProject, buildPanelTakes, applyPanelTakes],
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

  const setMonitorPhaseBoth = useCallback((phase: MonitorPhase) => {
    monitorPhaseRef.current = phase;
    setMonitorPhase(phase);
  }, []);

  /**
   * Starts the recorder for a monitored take: the stream is built
   * after the audio engine is running (a video-only recording is
   * refused, as before), the recorder writes the take's crash-safe
   * intermediate, and the take is registered in project.json at
   * once — a take the app knows about from its first second can
   * never be orphaned (the S9 guarantee).
   */
  const beginMonitoredRecording = useCallback(async (): Promise<boolean> => {
    const take = monitorTakeRef.current;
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
        void stopMonitoringRef.current();
      },
    });
    const store = projectStore();
    let manifest = await ensureProject();
    if (store && manifest) {
      manifest = registerIntermediateTake(manifest, take.id, 0, 0, Date.now(), {
        intermediateFile: take.intermediateFile,
        closedFile: take.closedFile,
      });
      projectRef.current = manifest;
      await saveProject(store, manifest);
      take.registered = true;
    }
    return true;
  }, [buildRecordingStream, ensureAudio, micDeviceId, ensureProject, projectStore]);

  /**
   * Start Monitoring, pressed at the laptop: the folder gate and a
   * microphone the student has calibrated (with their own clicker,
   * in their own room) are required. The take's counter number is
   * allocated and saved before listening starts, so the number is
   * never reused — not after a deletion, and not after a crash.
   */
  const startMonitoring = useCallback(async () => {
    if (monitorRef.current) return;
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
    if (!calibratedMicsRef.current.has(micDeviceId)) {
      setRecordError(
        'Calibrate your clicker first: in the Audio Clicker panel, press \u201CCalibrate clicker\u201D \u2014 click once each time ClickRec asks, then read the passage on the screen aloud. The detector learns your clicker\u2019s level, spectrum and shape in your room, measures how long the click rings, and checks that your voice cannot imitate it.',
      );
      return;
    }
    if (!templateHasDecay(appliedTemplateRef.current)) {
      setRecordError(
        'This calibration predates echo measurement, so ClickRec does not know how long your click rings in this room. Calibrate again \u2014 click once each time ClickRec asks \u2014 so the click and its echo can be kept out of your recording.',
      );
      return;
    }
    try {
      if (projectRef.current) {
        const diffs = checkFormatLock(projectRef.current, currentProjectFormat());
        if (diffs.length > 0) {
          setProjectNotice(
            `This sitting's setup differs from the project's locked format: ${diffs.join('; ')}. Sections of one submission should be recorded with one setup.`,
          );
        }
      }
      const ok = await ensureAudio(micDeviceId || undefined);
      if (!ok) {
        setRecordError(
          'Monitoring not started: the microphone could not be opened. See the microphone error above.',
        );
        return;
      }
      const store = projectStore();
      const manifest0 = await ensureProject();
      if (!store || !manifest0) {
        setRecordError('Monitoring not started: no homework folder is open.');
        return;
      }
      const allocated = allocateTakeNumber(manifest0);
      projectRef.current = allocated.manifest;
      await saveProject(store, allocated.manifest);
      const base = recordingBaseName(
        sinkRef.current?.getDirectoryName() ?? allocated.manifest.name,
        allocated.number,
      );
      lastTakeNumberRef.current = allocated.number;
      monitorTakeRef.current = {
        id: newStableId('take'),
        base,
        intermediateFile: intermediateNameForBase(base),
        closedFile: closedNameForBase(base),
        registered: false,
      };
      const session = new MonitorSession(cooldownMsRef.current, {
        preGuardMs: CLICK_PRE_GUARD_MS,
        decayMs: appliedTemplateRef.current?.decayMs ?? FALLBACK_CLICK_DECAY_MS,
      });
      session.start();
      monitorRef.current = session;
      setElapsedMs(0);
      setMonitorPhaseBoth('listening');
      setFsmNote('Monitoring: click your clicker to start recording.');
      await wakeLockRef.current?.acquire();
    } catch (err) {
      setRecordError(`Monitoring failed to start: ${errorMessage(err, 'unknown error')}`);
    }
  }, [ensureAudio, micDeviceId, currentProjectFormat, ensureProject, projectStore, setMonitorPhaseBoth]);

  /**
   * One toggle act — a detected click, the on-screen mirror button,
   * or the space bar. The MonitorSession decides (cooldown included)
   * and this applies the recorder side effect: start on the first
   * click, pause/resume after that. The chime is the state change
   * made audible: the rising tone on starting, the falling tone on
   * pausing. It sounds on every accepted toggle during monitoring,
   * whether the Chime switch is on or not — a student who cannot
   * see the screen must still hear the state change.
   */
  const monitorChainRef = useRef<Promise<void>>(Promise.resolve());
  const handleMonitorToggle = useCallback(
    (clickAgeMs: number | null) => {
      const session = monitorRef.current;
      if (!session || session.getPhase() === 'idle') return;
      const recorder = recorderRef.current;
      const activeNowMs = recorder?.isRecording() ? activeElapsedNow() : 0;
      const outcome = session.toggle(Date.now(), activeNowMs, clickAgeMs);
      if (!outcome.accepted) {
        if (outcome.reason === 'cooldown') setFsmNote('Click ignored (cooldown).');
        return;
      }
      const phase = outcome.phase;
      setMonitorPhaseBoth(phase);
      if (audioReadyRef.current) {
        audioRef.current?.playChime(phase === 'recording' ? 'start' : 'stop');
      }
      monitorChainRef.current = monitorChainRef.current.then(async () => {
        const rec = recorderRef.current;
        if (!rec) return;
        try {
          if (phase === 'recording' && !rec.isRecording()) {
            const started = await beginMonitoredRecording();
            if (!started) {
              // No recorder could be started: end the session
              // rather than pretend to record.
              monitorRef.current = null;
              monitorTakeRef.current = null;
              session.reset();
              setMonitorPhaseBoth('idle');
            }
          } else if (phase === 'paused' && rec.isRecording() && !rec.isPaused()) {
            rec.pauseRecording();
            setElapsedMs(rec.getActiveElapsedMs());
          } else if (phase === 'recording' && rec.isRecording() && rec.isPaused()) {
            rec.resumeRecording();
          }
        } catch (err) {
          setRecordError(`The clicker toggle failed: ${errorMessage(err, 'unknown error')}`);
        }
      });
    },
    [activeElapsedNow, beginMonitoredRecording, setMonitorPhaseBoth],
  );
  const handleMonitorToggleRef = useRef(handleMonitorToggle);
  handleMonitorToggleRef.current = handleMonitorToggle;

  /**
   * Stop Monitoring, pressed at the laptop: the session ends and
   * its kept spans are closed to ONE MP4 take — the whole-file close
   * when nothing was ever paused out, the ranges close otherwise.
   * A session in which no click was ever heard saves nothing and
   * says so.
   */
  const stopMonitoring = useCallback(async () => {
    const session = monitorRef.current;
    if (!session) return;
    const take = monitorTakeRef.current;
    session.finish(activeElapsedNow());
    const keepRanges = session.keepRanges();
    const hadMedia = session.hasMedia();
    monitorRef.current = null;
    monitorTakeRef.current = null;
    setMonitorPhaseBoth('idle');
    setElapsedMs(0);
    setFsmNote(null);
    await wakeLockRef.current?.release();
    if (!hadMedia || !take) {
      setProjectNotice(
        'Monitoring stopped. No click was heard, so nothing was recorded. Next time, click your clicker once to start recording and again to pause.',
      );
      return;
    }
    try {
      const recorder = recorderRef.current;
      const result =
        recorder?.isRecording() ? await recorder.stopRecording() : null;
      const durationMs =
        result && result.durationMs > 0 ? result.durationMs : activeElapsedNow();
      const store = projectStore();
      let manifest = await ensureProject();
      if (!store || !manifest || !take.registered) {
        setProjectNotice(
          'The recording was made, but it could not be registered in the homework project. Its WebM intermediate is safe in the recordings folder and will be closed automatically at the next launch.',
        );
        return;
      }
      manifest = updateTake(manifest, take.id, {
        durationSec: durationMs / 1000,
        sizeBytes: result?.sizeBytes ?? 0,
      });
      projectRef.current = manifest;
      await saveProject(store, manifest);
      const durationSec = durationMs / 1000;
      const wholeFile =
        keepRanges.length === 1 &&
        keepRanges[0].startSec <= 0.001 &&
        keepRanges[0].endSec >= durationSec - 0.05;
      const closed = wholeFile
        ? await closeTakeInStore(store, manifest, take.id, mediabunnyClose)
        : await closeTakeWithRangesInStore(
            store,
            manifest,
            take.id,
            keepRanges,
            mediabunnyRangesClose,
          );
      projectRef.current = closed.manifest;
      if (closed.outcome.closed) {
        const closedTake = closed.manifest.takes.find((t) => t.id === take.id);
        const companion = buildClickCutProjectJson({
          filename: take.closedFile,
          fileSize: closedTake?.sizeBytes ?? 0,
          durationSec: closedTake?.durationSec ?? durationSec,
          markers: [],
          hpfCutoffHz: cutoffHz,
          sensitivity,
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
        setProjectNotice(
          closed.manifest.timeline.length > 0
            ? 'Recording saved to your homework folder. This new recording is not in your finished video yet: in \u201CEdit and export these recordings\u201D below, add it where it belongs, then export again. Nothing has been submitted yet \u2014 you submit the exported video yourself.'
            : 'Recording saved to your homework folder. When you are ready, use \u201CEdit and export these recordings\u201D below to cut it and export your finished video. Nothing has been submitted yet \u2014 you submit the exported video yourself.',
        );
      } else {
        setProjectNotice(
          `The recording was made but could not be closed to MP4 yet (${closed.outcome.problems.join('; ')}). Its WebM intermediate is safe in the project folder and will be closed automatically at the next launch.`,
        );
      }
    } catch (err) {
      setProjectNotice(
        `The recording was made, but saving it failed (${errorMessage(err, 'unknown error')}). The recording file is in the project folder.`,
      );
    }
  }, [
    activeElapsedNow,
    cutoffHz,
    sensitivity,
    projectStore,
    ensureProject,
    mediabunnyClose,
    mediabunnyRangesClose,
    buildPanelTakes,
    applyPanelTakes,
    setMonitorPhaseBoth,
  ]);
  const stopMonitoringRef = useRef(stopMonitoring);
  stopMonitoringRef.current = stopMonitoring;

  const runRecoveryScanRef = useRef(runRecoveryScan);
  runRecoveryScanRef.current = runRecoveryScan;

  // Space bar is the clicker's mirror: while monitoring it toggles
  // recording <-> paused through the same state machine as a click.
  // Guards: never hijack Space from form fields (typing a space) or
  // from a focused button (Space would click it, causing a double
  // action); never active outside a monitoring session, and never
  // while the Edit & Export panel is open (Space is the editor's
  // play/pause there).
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
      if (!monitorRef.current || monitorRef.current.getPhase() === 'idle') return;
      if (activePanelRef.current !== 'record') return;
      event.preventDefault();
      handleMonitorToggleRef.current(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // ----- Clicker wiring: telemetry + the monitoring toggle -----
  useEffect(() => {
    const audio = getAudio();
    const offTelemetry = audio.onTelemetry((t) => setTelemetry(t));
    const offClick = audio.onClick((detection) => {
      const session = monitorRef.current;
      if (!session || session.getPhase() === 'idle') return;
      // The detection's age: how long before delivery its onset
      // occurred, both on the audio context's clock. The session
      // discards a guarded interval around the onset (the age, a
      // pre-guard, and the calibrated decay after it), so neither
      // the click nor its echo is in the kept recording.
      const ctxNow = audio.getContextTimeSec();
      const ageMs =
        ctxNow !== null
          ? Math.min(500, Math.max(0, (ctxNow - detection.timeSec) * 1000))
          : 0;
      handleMonitorToggleRef.current(ageMs);
    });
    return () => {
      offTelemetry();
      offClick();
    };
  }, [getAudio]);

  // ----- Recorded-time clock (pauses excluded by the engine) -----
  useEffect(() => {
    if (monitorPhase !== 'recording') return;
    const interval = window.setInterval(() => {
      setElapsedMs(activeElapsedNow());
    }, 200);
    return () => window.clearInterval(interval);
  }, [monitorPhase, activeElapsedNow]);

  // ----- Phone status sync (on change + 1 Hz heartbeat while monitoring) -----
  useEffect(() => {
    const send = () => {
      const host = hostRef.current;
      if (!host) return;
      const phase = monitorPhaseRef.current;
      const packet: PhoneStatusPacket = {
        type: 'status',
        recording: phase === 'recording' || phase === 'paused',
        armed: phase !== 'idle',
        mode: 'monitoring',
        elapsedMs: phase === 'idle' ? 0 : activeElapsedNow(),
        clipNumber: Math.max(1, lastTakeNumberRef.current),
        markerCount: 0,
        timestamp: Date.now(),
      };
      host.sendStatus(packet);
    };
    send();
    if (monitorPhase === 'idle') return;
    const interval = window.setInterval(send, 1000);
    return () => window.clearInterval(interval);
  }, [monitorPhase, activeElapsedNow]);

  // ----- Storage -----
  // Restore the recordings folder chosen in a previous session (persisted in
  // IndexedDB). Permission is re-checked: 'granted' reactivates the folder at
  // once; 'prompt' shows the folder name and waits for a Reconnect click.
  useEffect(() => {
    let cancelled = false;
    const restore = async () => {
      const sink = sinkRef.current;
      if (!sink) return;
      try {
        const handle = await loadDirectoryHandle();
        if (!handle || cancelled) return;
        const state = await sink.adoptStoredDirectory(handle);
        if (cancelled) return;
        if (state === 'granted') {
          setStorageTier(sink.getActiveTier());
          setDirectoryName(sink.getDirectoryName());
          setFolderPermissionPending(false);
          void runRecoveryScanRef.current();
        } else {
          setDirectoryName(handle.name);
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

  /**
   * Folder selection, the in-session act that makes recording
   * possible (see the folder gate). Two intents:
   * - 'reconnect' (the Recording panel's folder button while it is
   *   labelled "Reconnect Folder"): re-grant the folder restored from
   *   a previous visit, from this click (requestPermission requires a
   *   user gesture). That explicit act is itself an in-session
   *   selection of that folder. If the re-grant is denied, fall
   *   through to the picker so a different folder can be chosen.
   * - 'choose' (every other folder button: "Choose folder…", "Choose
   *   a different folder", "Open a different folder", "Choose the
   *   folder that has it"): ALWAYS opens Chrome's folder picker,
   *   whatever folder state the app is in — a button named Choose
   *   must choose, visibly. The picker opens at the currently granted
   *   folder when there is one (startIn). Only a successful pick —
   *   the picker returning a folder — selects a folder for this
   *   session and opens its project; cancelling the picker changes
   *   nothing.
   */
  const handlePickFolder = useCallback(async (intent: 'choose' | 'reconnect' = 'choose') => {
    const sink = sinkRef.current;
    if (!sink) return;
    if (intent === 'reconnect' && sink.getPendingDirectoryName()) {
      const granted = await sink.requestPendingDirectoryPermission();
      if (granted) {
        setStorageTier(sink.getActiveTier());
        setDirectoryName(sink.getDirectoryName());
        setFolderPermissionPending(false);
        setFolderError(null);
        setFolderBlocked(false);
        markFolderSelected();
        void runRecoveryScanRef.current();
        return;
      }
      // Permission denied: fall through to the picker, so a different
      // folder can be chosen instead.
    }
    let pickedName: string | null = null;
    try {
      pickedName = await sink.pickDirectory(sink.getDirectoryHandle());
      if (pickedName !== null) {
        setFolderError(null);
        setFolderBlocked(false);
      }
    } catch (err) {
      // AbortError (user cancelled) is handled inside the sink and never
      // reaches here. Anything else — notably Chrome's SecurityError for
      // blocklisted folders such as Documents or Downloads themselves —
      // gets a specific hint. Chrome rejects the pick before returning
      // any handle, and on some systems even the picker's own New folder
      // route is refused for those folders, so the instruction is to
      // create the folder first.
      const name = (err as { name?: unknown } | null)?.name;
      if (name !== 'AbortError') {
        setFolderBlocked(true);
        setFolderError(
          'Chrome blocked that folder because it is a system folder. First create a folder for recordings — for example ClickRec Recordings inside Documents — then choose that folder here. Chrome blocks Documents, Downloads and Desktop themselves.',
        );
      }
    }
    setStorageTier(sink.getActiveTier());
    setDirectoryName(sink.getDirectoryName());
    setFolderPermissionPending(Boolean(sink.getPendingDirectoryName()));
    if (pickedName === null) {
      // Picker cancelled, unsupported, or failed: nothing was chosen,
      // so nothing changes — no in-session selection, no project
      // switch; the states above still describe the folder, if any,
      // that was already granted.
      return;
    }
    const handle = sink.getDirectoryHandle();
    if (handle) {
      void saveDirectoryHandle(handle).catch(() => {});
      markFolderSelected();
      void runRecoveryScanRef.current();
    }
  }, [markFolderSelected]);


  // ----- Calibration -----
  // Two-step template calibration. Step 1 is prompted: ClickRec
  // asks for one click at a time and records each in isolation,
  // following its energy until the room settles, so the template
  // carries both the click's features (level window, spectrum,
  // transient shape) and its measured decay in this room. Step 2
  // records the student's speech reading a passage aloud. The
  // calibration is accepted only when the speech sample provably
  // cannot match the template.
  const handleCalibrationCaptureClick =
    useCallback(async (): Promise<CalibrationPcmCapture> => {
      const ok = await ensureAudio(micDeviceId || undefined);
      if (!ok) throw new Error('Microphone is not available for calibration.');
      return getAudio().captureCalibrationPcm(2500);
    }, [ensureAudio, getAudio, micDeviceId]);

  /** Did this capture hear a click? (Prompt feedback in the modal.) */
  // Prompt probe: did that capture contain a CLICK? The shape gate
  // is the calibration's own (analysePromptCapture): a sustained
  // sound — a rustle, a cough, speech — is not a click, so the
  // modal re-prompts instead of storing it as the prompted click.
  // (The full template analysis, with the consistency cluster,
  // runs later over all five stored captures.)
  const handleCalibrationProbeClick = useCallback(
    (capture: CalibrationPcmCapture): boolean =>
      analysePromptCapture(capture).heard,
    [],
  );

  const handleCalibrationCaptureSpeech =
    useCallback(async (): Promise<CalibrationPcmCapture> => {
      const ok = await ensureAudio(micDeviceId || undefined);
      if (!ok) throw new Error('Microphone is not available for calibration.');
      return getAudio().captureCalibrationPcm(18000);
    }, [ensureAudio, getAudio, micDeviceId]);

  const handleCalibrationAnalyze = useCallback(
    (
      clicks: CalibrationPcmCapture[],
      speech: CalibrationPcmCapture,
    ): CalibrationOutcome => {
      // The cutoff/sensitivity recommendation runs over all the
      // click captures joined (its sweep only needs click energy
      // against room background).
      const total = clicks.reduce((n, c) => n + c.pcm.length, 0);
      const joined = new Float32Array(total);
      let offset = 0;
      for (const c of clicks) {
        joined.set(c.pcm, offset);
        offset += c.pcm.length;
      }
      const result = calibrateFromPcm(
        joined,
        clicks[0]?.sampleRate ?? speech.sampleRate,
      );
      const built = buildClickTemplate(clicks, speech.pcm);
      return {
        result,
        template: built.template,
        separationOk: built.separationOk,
        separationMessage: built.separationMessage,
        clickCount: built.template?.clickCount ?? built.clickFeatures.length,
      };
    },
    [],
  );

  const handleCalibrationApply = useCallback(
    (outcome: CalibrationOutcome) => {
      const result = outcome.result;
      setCutoffHz(result.recommendedCutoffHz);
      setSensitivity(result.recommendedSensitivity);
      getAudio().updateDetectorConfig({
        cutoffHz: result.recommendedCutoffHz,
        sensitivity: result.recommendedSensitivity,
        baselineRms: result.baselineRms,
        template: outcome.template,
      });
      appliedTemplateRef.current = outcome.template;
      setTemplateDecayOk(templateHasDecay(outcome.template));
      // Applying an accepted calibration is what makes the selected
      // microphone calibrated for this session (the monitoring gate).
      // The modal only offers Apply when the separation check passed,
      // so a template speech can trip is never stored.
      calibratedMicsRef.current.add(micDeviceId);
      setCalibratedMicIds([...calibratedMicsRef.current]);
    },
    [getAudio, micDeviceId],
  );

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
  // Start Monitoring's block state: the folder gate first, then the
  // calibration requirement — the same checks startMonitoring
  // enforces, shown beside the disabled button without clicking.
  const monitorBlockReason =
    monitorPhase !== 'idle'
      ? null
      : (startRecordingBlockReason(startGate) ??
        (!calibratedMicIds.includes(micDeviceId)
          ? 'Calibrate your clicker before monitoring: press \u201CCalibrate clicker\u201D in the Audio Clicker panel \u2014 click once each time ClickRec asks, then read the passage on the screen aloud, so the detector can tell your clicker from your voice and measure how long the click rings.'
          : !templateDecayOk
            ? 'Calibrate your clicker before monitoring: this calibration predates echo measurement. Calibrate again so ClickRec can measure how long your click rings in this room.'
            : null));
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
      <main className="mx-auto flex min-h-dvh w-full max-w-2xl flex-col gap-4 p-6">
        <h1 className="text-xl font-semibold">Best Take</h1>
        <p className="text-base">
          This app works only in Google Chrome, because only Chrome gives a web page continuing
          access to a folder on your computer, and your recordings and edits are kept in that
          folder. Open this page in Google Chrome instead. If Chrome is not on this computer,
          use a computer that has it. This browser cannot record or save your work here, and
          seeing this message has not changed anything in your homework folder.
        </p>
      </main>
    );
  }

  return (
    <main
      data-testid="studio-root"
      className="mx-auto flex min-h-dvh w-full max-w-6xl flex-col gap-5 p-4 sm:p-6"
    >
      {projectNotice ? (
        <p role="status" className="rounded border px-3 py-2 text-sm">
          {projectNotice}
        </p>
      ) : null}

      {recoveredTakes.length > 0 ? (
        <div className="rounded border px-3 py-2 text-sm">
          <p className="font-medium">Recovered recordings</p>
          <ul className="mt-1 flex flex-col gap-1">
            {recoveredTakes.map((t) => (
              <li key={t.id} className="flex items-center gap-2">
                <span>{t.closedFile}</span>
                <button type="button" onClick={() => handleRecoveredKeep(t.id)} className="rounded border px-2 py-0.5">
                  Keep
                </button>
                <button type="button" onClick={() => void handleRecoveredDelete(t.id)} className="rounded border px-2 py-0.5">
                  Delete
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {activePanel === 'cutexport' ? (
        <ClickCutPanel
          key={projectKey}
          projectKey={projectKey}
          takes={panelTakes}
          editorSession={
            (projectRef.current?.editor as SerializedProjectSession | null | undefined) ??
            null
          }
          manifestJson={projectRef.current ? JSON.stringify(projectRef.current) : null}
          onEditorSessionChange={handleEditorSessionChange}
          onAdoptFolderFiles={handleAdoptFolderFiles}
          onImportFiles={handleImportFiles}
          onPrepareExportFile={handlePrepareExportFile}
          defaultExportName={defaultExportName}
          onRecordMore={() => setActivePanel('record')}
          onOpenDifferentFolder={() => void handlePickFolder()}
        />
      ) : null}

      <div className={activePanel === 'cutexport' ? 'hidden' : undefined}>
      <PreviewStage
        canvasRef={canvasRefCallback}
        layout={layout}
        onPresetChange={handlePresetChange}
        onFreeformToggle={handleFreeformToggle}
        onRectChange={handleRectChange}
        onRectCommit={handleRectCommit}
      />

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <div className="flex flex-col gap-6 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-4">
          <SourcePanel
            cameras={cameras}
            mainDeviceId={mainDeviceId}
            onMainDeviceChange={(id) => void handleMainDeviceChange(id)}
            secondDeviceId={secondDeviceId}
            onSecondDeviceChange={handleSecondDeviceChange}
            activeSource={sourceKind === 'none' ? null : sourceKind}
            onToggleSource={handleToggleSource}
            onOpenPhonePanel={() => setPhoneModalOpen(true)}
            phoneStatus={phoneStatus}
            cameraError={cameraError}
            sourceNote={sourceNote}
            duplicateWarning={duplicateWarning}
            vdoCaptured={vdoCaptured}
            onCaptureVdoTab={() => void handleCaptureVdoTab()}
            iriunCamera={iriunCamera}
            onRecheckDevices={handleRecheckDevices}
          />
          <ClickerPanel
            microphones={microphones}
            micDeviceId={micDeviceId}
            onMicDeviceChange={(id) => void handleMicChange(id)}
            telemetry={telemetry}
            cooldownMs={cooldownMs}
            onCooldownChange={handleCooldownChange}
            chimeEnabled={chimeEnabled}
            onChimeChange={handleChimeChange}
            phoneMixEnabled={phoneMixEnabled}
            onPhoneMixChange={handlePhoneMixChange}
            onCalibrate={() => setCalibModalOpen(true)}
            calibrated={calibratedMicIds.includes(micDeviceId)}
            audioError={audioError}
            fsmNote={fsmNote}
          />
        </div>

        <div className="flex flex-col gap-6 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-4">
          <AudioWaveform getAnalyser={() => audioRef.current?.getRecordingAnalyser() ?? null} />
          <RecordingPanel
            resolution={resolution}
            onResolutionChange={handleResolutionChange}
            monitorPhase={monitorPhase}
            onStartMonitoring={() => void startMonitoring()}
            onStopMonitoring={() => void stopMonitoring()}
            onMirrorToggle={() => handleMonitorToggleRef.current(null)}
            elapsedMs={elapsedMs}
            storageTier={storageTier}
            directoryName={directoryName}
            folderPermissionPending={folderPermissionPending}
            folderError={folderError}
            folderBlocked={folderBlocked}
            onPickFolder={() =>
              void handlePickFolder(folderPermissionPending ? 'reconnect' : 'choose')
            }
            recordError={recordError}
            monitorBlockReason={monitorBlockReason}
          />
        </div>
      </div>

      </div>

      {activePanel === 'record' ? (
        <section aria-label="Your recordings for this homework" className="flex flex-col gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-4">
          <h2 className="text-base font-semibold">Your recordings for this homework</h2>
          {projectSummary ? (
            <p className="text-sm">
              Folder: {projectSummary.folderName} · Last saved{' '}
              {new Date(projectSummary.lastSaved).toLocaleString()} · {projectSummary.takeCount}{' '}
              recording(s) · {projectSummary.cutCount} place(s) cut out
            </p>
          ) : (
            <p className="text-sm">
              No homework folder is open yet. Choose a folder above to start.
            </p>
          )}
          <HomeworkGuidance />
          {recordTakes.length > 0 ? (
            <div className="max-h-[50vh] overflow-y-auto pr-1">
            <ul className="flex flex-col gap-1">
              {recordTakes.map((t) => (
                <li key={t.id} className="flex flex-wrap items-center gap-2 text-sm">
                  <span className="font-medium">{t.title}</span>
                  <span>{t.closedFileName}</span>
                  <span>{Math.round(t.durationSec)}s</span>
                  {t.missing ? (
                    <>
                      <span className="font-medium">
                        This recording is missing from the folder. Its place in your finished
                        video is being kept. Your finished video cannot be exported until
                        this is sorted out.
                      </span>
                      <button type="button" onClick={() => void handlePickFolder()} className="rounded border px-2 py-0.5">
                        Choose the folder that has it
                      </button>
                      <button type="button" onClick={() => void handleRemoveMissingTake(t.id)} className="rounded border px-2 py-0.5">
                        Remove it from your homework
                      </button>
                      <span className="opacity-80">
                        (This button lets you choose a folder. Choosing a folder does not
                        change or delete anything in this
                        folder. If the folder you choose is another copy of this homework,
                        the app opens that copy, and that is the copy you then work in. If
                        the missing recording is in another copy of this homework
                        folder,
                        choose that copy instead — it will open with everything in it.
                        Removing does not delete any file — the file is already missing. It
                        only takes this recording out of your finished video. If you find the
                        file and copy it back into this folder without removing the recording
                        here first, it returns to its place in your finished video on its own.
                        If you removed it here first and find the file later, copy it into
                        this folder and it comes back as a recording; you can then add it to
                        your finished video again in the editor.)
                      </span>
                    </>
                  ) : (
                    <button
                      type="button"
                      onClick={() => void handleDeleteProjectTake(t.id)}
                      aria-label={`Delete ${t.title}`}
                      title={`Delete ${t.title}`}
                      className="rounded border px-2 py-0.5"
                    >
                      <svg
                        aria-hidden="true"
                        viewBox="0 0 24 24"
                        width="16"
                        height="16"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        className="inline-block align-[-2px]"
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
              ))}
            </ul>
            </div>
          ) : null}
          {projectSummary && projectSummary.cutCount > 0 ? (
            <p role="status" className="rounded border px-3 py-2 text-sm">
              Your homework has places cut out. The finished video is made in the Edit &amp;
              Export panel, where those cuts are applied.
            </p>
          ) : null}
          <SavedClipsFooter
            takeCount={recordTakes.length}
            onEdit={() => setActivePanel('cutexport')}
            onOpenDifferentFolder={() => void handlePickFolder()}
          />
        </section>
      ) : null}

      <ClassroomFeedbackHud phase={monitorPhase} elapsedMs={elapsedMs} />

      <PhoneConnectModal
        open={phoneModalOpen}
        onClose={() => setPhoneModalOpen(false)}
        peerUrl={peerUrl}
        peerStatus={phoneStatus}
        onStartPeerJs={handleStartPeerJs}
      />

      <CalibrationModal
        open={calibModalOpen}
        onClose={() => setCalibModalOpen(false)}
        onCaptureClick={handleCalibrationCaptureClick}
        onProbeClick={handleCalibrationProbeClick}
        onCaptureSpeech={handleCalibrationCaptureSpeech}
        onAnalyze={handleCalibrationAnalyze}
        onApply={handleCalibrationApply}
      />

      <video ref={mainVideoRef} autoPlay playsInline muted style={hiddenVideoStyle} aria-hidden="true" />
      <video ref={subVideoRef} autoPlay playsInline muted style={hiddenVideoStyle} aria-hidden="true" />
    </main>
  );
}
