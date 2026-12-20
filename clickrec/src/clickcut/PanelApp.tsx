/**
 * Cut & Export workspace panel.
 * Side-rail NLE layout with zero vertical scrolling on laptop/monitor screens,
 * keeping video preview edge-to-top, unified M marker toggle, X hover/current
 * Keep/Cut toggle, and reactive folder-take synchronization across sessions.
 */

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  Download,
  FolderOpen,
  ImagePlus,
  Keyboard,
  ListVideo,
  MoreHorizontal,
  Save,
  Sparkles,
  Upload,
} from 'lucide-react';
import {
  createImageSlideTake,
  createInitialStoreState,
  createPendingTake,
  projectStoreReducer,
} from './core/projectReducer';
import { computeOverlayInsertionWindow } from './core/imageOverlays';
import {
  buildMasterTimeline,
  checkStreamCompatibility,
  formatTimecode,
} from './core/timeline';
import { convertBestTakeProjectJson } from './core/bestTakeProject';
import {
  collectDroppedFiles,
  partitionIngestFiles,
  type DataTransferLike,
} from './core/ingestPartition';
import {
  resolveMarkerToggleAction,
  resolveSegmentToggleTarget,
  shouldDeleteSelectedMarker,
  shouldToggleMarkerShortcut,
  shouldToggleSegmentShortcut,
} from './core/keyboardShortcuts';
import { parseProjectJson, serializeProjectSession } from './storage/sessionStore';
import { generateDemoObsTakes } from './demo/demoGenerator';
import { TakesBin } from './components/TakesBin';
import { WaveformEditor, type HoveredSegmentTarget } from './components/WaveformEditor';
import { MasterTimelineStrip } from './components/MasterTimelineStrip';
import { ExportModal } from './components/ExportModal';
import { ShortcutsModal } from './components/ShortcutsModal';
import { PreviewStage, type PreviewStageHandle } from './player/PreviewStage';
import type { CleanMainStatus, TakePipSnapshot } from '../combined/project';
import {
  DEFAULT_IMAGE_TRANSFORM,
  type TakeImageOverlay,
} from './types/images';
import type { SerializedProjectSession, Take } from './types/project';
import type { ScannerRequest, ScannerResponse } from './workers/scanner.worker';
import type { ToastTone } from '../hooks/useToastQueue';

/** One of the open folder's recordings, as the host hands it over. */
export interface PanelTakeInput {
  /** The manifest take id — the editor take keeps this identity. */
  id: string;
  closedFileName: string;
  videoBlob: Blob;
  durationSec: number;
  createdAt?: number;
  cleanMainBlob?: Blob | null;
  cleanMainStatus?: CleanMainStatus;
  pipHistory?: TakePipSnapshot[];
}

export interface ImportedImageResult {
  filename: string;
  file: File;
  width: number;
  height: number;
}

export interface DualExportFilesPrep {
  exportNumber: number;
  homework: { handle: FileSystemFileHandle; filename: string };
  mainOnly?: { handle: FileSystemFileHandle; filename: string };
}

export interface ClickCutPanelProps {
  /** True while Cut & Export is visible/active; scopes keyboard shortcuts & playback. */
  active?: boolean;
  /** Shared sidebar brand & Record / Cut & Export mode switcher rendered at top of right sidebar. */
  sidebarHeaderSlot?: ReactNode;
  /** Changes when a different project is opened; reseeds the panel. */
  projectKey: string;
  /** The folder's recordings (closed takes with readable files). */
  takes: PanelTakeInput[];
  /** Images stored in the folder's Images subfolder, keyed by filename. */
  imageFiles?: ReadonlyMap<string, File>;
  /** The editor session stored in project.json, if the panel has saved one. */
  editorSession: SerializedProjectSession | null;
  /** The project manifest as JSON text — the fallback restore source. */
  manifestJson: string | null;
  /** Autosave: called with the serialized session on every edit (debounced). */
  onEditorSessionChange: (session: SerializedProjectSession) => void;
  /**
   * Adopts video files sitting in the folder that are not in the
   * project yet; resolves with the newly adopted recordings only.
   */
  onAdoptFolderFiles: () => Promise<PanelTakeInput[]>;
  /**
   * Copies the given video files into the folder as new takes;
   * resolves with the newly added recordings only.
   */
  onImportFiles: (files: File[]) => Promise<PanelTakeInput[]>;
  /** Saves image files into the folder's Images subfolder and measures dimensions. */
  onImportImages?: (files: File[]) => Promise<ImportedImageResult[]>;
  /** Creates the export file in the folder's Exports subfolder. */
  onPrepareExportFile?: (
    filename: string,
  ) => Promise<{ handle: FileSystemFileHandle; filename: string }>;
  /** Creates locked-named single or dual export handles in the Exports subfolder. */
  onPrepareDualExportFiles?: (
    baseName: string,
    includeMainOnly: boolean,
  ) => Promise<DualExportFilesPrep>;
  /** The suggested export name (the folder's next Exports number). */
  defaultExportName: string;
  /** Default editable base name (usually the homework folder name). */
  defaultExportBaseName?: string;
  /** Existing filenames in Exports/ so the next shared export number is computed accurately. */
  existingExportNames?: string[];
  onNotify?: (message: string, tone?: ToastTone) => void;
}

function attachHostTakeMetadata(take: Take, input: PanelTakeInput): Take {
  return {
    ...take,
    cleanMainFile: input.cleanMainBlob
      ? new File([input.cleanMainBlob], input.closedFileName, { type: 'video/mp4' })
      : null,
    cleanMainStatus: input.cleanMainStatus,
    pipHistory: input.pipHistory,
    recordedAt:
      typeof input.createdAt === 'number' && Number.isFinite(input.createdAt) && input.createdAt > 0
        ? input.createdAt
        : take.lastModified > 0
          ? take.lastModified
          : undefined,
  };
}

async function measureImageSize(file: File): Promise<{ width: number; height: number }> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bmp = await createImageBitmap(file);
      const dims = { width: bmp.width || 1920, height: bmp.height || 1080 };
      bmp.close();
      return dims;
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
}

export function ClickCutPanel({
  active = true,
  sidebarHeaderSlot,
  projectKey,
  takes,
  imageFiles,
  editorSession,
  manifestJson,
  onEditorSessionChange,
  onAdoptFolderFiles,
  onImportFiles,
  onImportImages,
  onPrepareExportFile,
  onPrepareDualExportFiles,
  defaultExportName,
  defaultExportBaseName,
  existingExportNames,
  onNotify,
}: ClickCutPanelProps) {
  const [store, dispatch] = useReducer(
    projectStoreReducer,
    undefined,
    createInitialStoreState,
  );
  const { present } = store;

  const fileInputRef = useRef<HTMLInputElement>(null);
  const slideImageInputRef = useRef<HTMLInputElement>(null);
  const overlayImageInputRef = useRef<HTMLInputElement>(null);
  const projectFileInputRef = useRef<HTMLInputElement>(null);
  const playerRef = useRef<PreviewStageHandle>(null);
  const scannerWorkerRef = useRef<Worker | null>(null);
  const pendingSessionRef = useRef<SerializedProjectSession | null>(null);

  const moreMenuId = useId();
  const moreMenuRef = useRef<HTMLDivElement>(null);

  const [currentTime, setCurrentTime] = useState(0);
  const currentTimeRef = useRef(0);
  currentTimeRef.current = currentTime;

  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const [demoLoading, setDemoLoading] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const [addTakesDropActive, setAddTakesDropActive] = useState(false);
  const addTakesDragDepthRef = useRef(0);

  const hoveredMarkerIdRef = useRef<string | null>(null);
  const hoveredSegmentRef = useRef<HoveredSegmentTarget | null>(null);
  const selectedMarkerExplicitRef = useRef(false);
  const [selectedMarkerExplicit, setSelectedMarkerExplicit] = useState(false);

  const [exportOpen, setExportOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);

  const activeTake = useMemo(
    () => present.takes.find((t) => t.id === present.activeTakeId) ?? null,
    [present.takes, present.activeTakeId],
  );

  const masterTimeline = useMemo(
    () => buildMasterTimeline(present.takes, present.trimApplied, present.settings),
    [present.takes, present.trimApplied, present.settings],
  );

  const compatibility = useMemo(
    () => checkStreamCompatibility(present.takes),
    [present.takes],
  );

  const folderDelivery = useMemo(
    () =>
      onPrepareExportFile || onPrepareDualExportFiles
        ? {
            onPrepareFile: onPrepareExportFile,
            onPrepareDualFiles: onPrepareDualExportFiles,
          }
        : undefined,
    [onPrepareExportFile, onPrepareDualExportFiles],
  );

  const announce = useCallback(
    (msg: string, tone: ToastTone = 'info') => {
      setAnnouncement(msg);
      onNotify?.(msg, tone);
    },
    [onNotify],
  );

  const presentRef = useRef(present);
  presentRef.current = present;

  const folderIdsRef = useRef<ReadonlySet<string>>(new Set());
  folderIdsRef.current = new Set(takes.map((t) => t.id));

  const prevHostIdsRef = useRef<Set<string>>(new Set());
  const manuallyRemovedIdsRef = useRef<Set<string>>(new Set());

  const handleToggleMarker = useCallback(() => {
    if (!activeTake || activeTake.duration <= 0) return;
    const t = currentTimeRef.current;
    const proximitySec = Math.min(0.6, Math.max(0.25, activeTake.duration * 0.012));
    const decision = resolveMarkerToggleAction({
      markers: activeTake.markers,
      playheadTimeSec: t,
      hoveredMarkerId: hoveredMarkerIdRef.current,
      selectedMarkerId: presentRef.current.selectedMarkerId,
      selectedMarkerExplicit: selectedMarkerExplicitRef.current,
      proximitySec,
    });
    if (decision.action === 'delete') {
      dispatch({ type: 'DELETE_MARKER', takeId: activeTake.id, markerId: decision.markerId });
      selectedMarkerExplicitRef.current = false;
      setSelectedMarkerExplicit(false);
      if (hoveredMarkerIdRef.current === decision.markerId) {
        hoveredMarkerIdRef.current = null;
      }
      announce('Removed marker.', 'info');
    } else {
      dispatch({ type: 'ADD_MARKER', takeId: activeTake.id, time: decision.timeSec });
      selectedMarkerExplicitRef.current = false;
      setSelectedMarkerExplicit(false);
      announce(`Placed marker at ${formatTimecode(decision.timeSec)}.`, 'info');
    }
  }, [activeTake, announce]);

  const handleToggleHoveredOrCurrentSegment = useCallback(() => {
    const target = resolveSegmentToggleTarget({
      hoveredSegment: hoveredSegmentRef.current,
      activeTake,
      playheadTimeSec: currentTimeRef.current,
    });
    if (!target) return;
    const targetTake = presentRef.current.takes.find((tk) => tk.id === target.takeId);
    const targetSeg = targetTake?.segments.find((s) => s.id === target.segmentId);
    dispatch({ type: 'TOGGLE_SEGMENT', takeId: target.takeId, segmentId: target.segmentId });
    announce(targetSeg?.excluded ? 'Kept section.' : 'Cut section.', 'info');
  }, [activeTake, announce]);

  const canRemoveMarkerAtPlayhead = useMemo(() => {
    if (!activeTake || activeTake.duration <= 0) return false;
    const proximitySec = Math.min(0.6, Math.max(0.25, activeTake.duration * 0.012));
    return (
      resolveMarkerToggleAction({
        markers: activeTake.markers,
        playheadTimeSec: currentTime,
        hoveredMarkerId: null,
        selectedMarkerId: present.selectedMarkerId,
        selectedMarkerExplicit,
        proximitySec,
      }).action === 'delete'
    );
  }, [activeTake, currentTime, present.selectedMarkerId, selectedMarkerExplicit]);

  // --- Seeding & incremental sync: keeps Cut & Export synced as recordings finish ---
  const seededKeyRef = useRef<string | null>(null);
  const autosaveReadyRef = useRef(false);
  const lastSavedJsonRef = useRef('');

  useEffect(() => {
    if (seededKeyRef.current === projectKey) return;
    seededKeyRef.current = projectKey;
    autosaveReadyRef.current = false;
    manuallyRemovedIdsRef.current.clear();
    prevHostIdsRef.current = new Set(takes.map((t) => t.id));

    let session = editorSession;
    if (!session && manifestJson) {
      try {
        session = convertBestTakeProjectJson(manifestJson, null).session;
      } catch {
        session = null;
      }
    }
    pendingSessionRef.current = session;
    dispatch({ type: 'CLEAR_PROJECT' });
    const settings = createInitialStoreState().present.settings;
    const pending = takes.map((t) =>
      attachHostTakeMetadata(
        createPendingTake(
          new File([t.videoBlob], t.closedFileName, {
            type: 'video/mp4',
            ...(typeof t.createdAt === 'number' && t.createdAt > 0
              ? { lastModified: t.createdAt }
              : {}),
          }),
          settings,
          t.id,
        ),
        t,
      ),
    );
    if (pending.length > 0) dispatch({ type: 'ADD_TAKES', takes: pending });
    if (session) {
      dispatch({ type: 'RESTORE_SESSION_METADATA', session, imageFiles });
      lastSavedJsonRef.current = JSON.stringify(session);
    }
    autosaveReadyRef.current = true;
    // Seeding is keyed on projectKey; incremental updates below handle new/removed takes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectKey]);

  useEffect(() => {
    if (!imageFiles || imageFiles.size === 0) return;
    dispatch({
      type: 'HYDRATE_IMAGE_FILES',
      imageFiles,
      session: pendingSessionRef.current,
    });
  }, [imageFiles]);

  useEffect(() => {
    if (seededKeyRef.current !== projectKey) return;
    const incomingIds = new Set(takes.map((t) => t.id));
    const currentIds = new Set(presentRef.current.takes.map((t) => t.id));

    // Add newly closed takes (or freshly reconciled takes) without resetting undo history
    const newlyArrived = takes.filter(
      (t) => !currentIds.has(t.id) && !manuallyRemovedIdsRef.current.has(t.id),
    );
    if (newlyArrived.length > 0) {
      const pending = newlyArrived.map((t) =>
        attachHostTakeMetadata(
          createPendingTake(
            new File([t.videoBlob], t.closedFileName, {
              type: 'video/mp4',
              ...(typeof t.createdAt === 'number' && t.createdAt > 0
                ? { lastModified: t.createdAt }
                : {}),
            }),
            presentRef.current.settings,
            t.id,
          ),
          t,
        ),
      );
      dispatch({ type: 'ADD_TAKES', takes: pending });
    }

    // Sync cleanMainStatus / cleanMainBlob / pipHistory / recordedAt updates onto already-loaded takes
    const currentById = new Map(presentRef.current.takes.map((t) => [t.id, t]));
    const hostUpdates: Array<{
      takeId: string;
      cleanMainFile?: File | null;
      cleanMainStatus?: CleanMainStatus;
      pipHistory?: TakePipSnapshot[];
      recordedAt?: number;
    }> = [];
    for (const input of takes) {
      const cur = currentById.get(input.id);
      if (!cur) continue;
      const nextSize = input.cleanMainBlob?.size ?? 0;
      const curSize = cur.cleanMainFile?.size ?? 0;
      const pipChanged =
        (input.pipHistory?.length ?? 0) !== (cur.pipHistory?.length ?? 0);
      const nextRecordedAt =
        typeof input.createdAt === 'number' && Number.isFinite(input.createdAt) && input.createdAt > 0
          ? input.createdAt
          : undefined;
      const recordedAtChanged =
        nextRecordedAt !== undefined && nextRecordedAt !== cur.recordedAt;
      if (
        input.cleanMainStatus !== cur.cleanMainStatus ||
        nextSize !== curSize ||
        pipChanged ||
        recordedAtChanged
      ) {
        hostUpdates.push({
          takeId: input.id,
          cleanMainFile: input.cleanMainBlob
            ? new File([input.cleanMainBlob], input.closedFileName, {
                type: 'video/mp4',
              })
            : null,
          cleanMainStatus: input.cleanMainStatus,
          pipHistory: input.pipHistory,
          ...(nextRecordedAt !== undefined ? { recordedAt: nextRecordedAt } : {}),
        });
      }
    }
    if (hostUpdates.length > 0) {
      dispatch({ type: 'SYNC_TAKE_HOST_METADATA', updates: hostUpdates });
    }

    // Remove folder takes that were deleted in the Record panel
    for (const prevId of prevHostIdsRef.current) {
      if (!incomingIds.has(prevId) && currentIds.has(prevId)) {
        scannerWorkerRef.current?.postMessage({
          type: 'CANCEL_TAKE',
          takeId: prevId,
        } satisfies ScannerRequest);
        dispatch({ type: 'REMOVE_TAKE', takeId: prevId });
      }
    }

    prevHostIdsRef.current = incomingIds;
  }, [takes, projectKey]);

  // --- Autosave into project.json ----------------------------------
  useEffect(() => {
    if (!autosaveReadyRef.current) return;
    const timer = setTimeout(() => {
      const folderTakes = present.takes.filter(
        (t) => t.kind === 'image' || folderIdsRef.current.has(t.id),
      );
      const session = serializeProjectSession({ ...present, takes: folderTakes });
      const json = JSON.stringify(session);
      if (json === lastSavedJsonRef.current) return;
      lastSavedJsonRef.current = json;
      onEditorSessionChange(session);
    }, 500);
    return () => clearTimeout(timer);
  }, [present, onEditorSessionChange]);

  // --- Scanner worker ----------------------------------------------
  useEffect(() => {
    const worker = new Worker(
      new URL('./workers/scanner.worker.ts', import.meta.url),
      { type: 'module' },
    );
    scannerWorkerRef.current = worker;

    const onMessage = (e: MessageEvent<ScannerResponse>) => {
      const msg = e.data;
      if (msg.type === 'SCAN_PROGRESS') {
        dispatch({
          type: 'UPDATE_TAKE_SCAN_PROGRESS',
          takeId: msg.takeId,
          progress: msg.progress,
        });
      } else if (msg.type === 'SCAN_COMPLETE') {
        const saved = pendingSessionRef.current;
        const scanned = presentRef.current.takes.find((t) => t.id === msg.takeId);
        const match = saved?.takes.find(
          (st) =>
            (st.filename === scanned?.filename && st.fileSize === scanned?.fileSize) ||
            st.filename === scanned?.filename,
        );
        dispatch({
          type: 'COMPLETE_TAKE_SCAN',
          takeId: msg.takeId,
          duration: msg.duration,
          streamInfo: msg.streamInfo,
          waveformPeaks: msg.waveformPeaks,
          ...(match && match.markers.length > 0
            ? {
                preservedMarkers: match.markers,
                preservedSegments: match.segments,
              }
            : {}),
        });
      } else if (msg.type === 'SCAN_ERROR') {
        dispatch({
          type: 'FAIL_TAKE_SCAN',
          takeId: msg.takeId,
          error: msg.error,
        });
      }
    };

    worker.addEventListener('message', onMessage);
    return () => {
      worker.removeEventListener('message', onMessage);
      worker.terminate();
      scannerWorkerRef.current = null;
    };
  }, []);

  const scanningIdsRef = useRef<Set<string>>(new Set());

  const enqueueTakeScan = useCallback((take: Take) => {
    scanningIdsRef.current.add(take.id);
    scannerWorkerRef.current?.postMessage({
      type: 'SCAN_TAKE',
      requestId: crypto.randomUUID(),
      takeId: take.id,
      file: take.file,
      audioTrackIndex: take.selectedAudioTrackIndex,
    } satisfies ScannerRequest);
  }, []);

  useEffect(() => {
    for (const take of present.takes) {
      if (take.kind === 'image') continue;
      if (
        take.scanStatus === 'scanning' &&
        take.scanProgress === 0 &&
        !scanningIdsRef.current.has(take.id)
      ) {
        scanningIdsRef.current.add(take.id);
        enqueueTakeScan(take);
      } else if (take.scanStatus !== 'scanning') {
        scanningIdsRef.current.delete(take.id);
      }
    }
  }, [present.takes, enqueueTakeScan]);

  // --- Ingest -------------------------------------------------------
  const addHostTakes = useCallback((inputs: PanelTakeInput[]) => {
    if (inputs.length === 0) return;
    const pending = inputs.map((t) => {
      manuallyRemovedIdsRef.current.delete(t.id);
      return attachHostTakeMetadata(
        createPendingTake(
          new File([t.videoBlob], t.closedFileName, {
            type: 'video/mp4',
            ...(typeof t.createdAt === 'number' && t.createdAt > 0
              ? { lastModified: t.createdAt }
              : {}),
          }),
          presentRef.current.settings,
          t.id,
        ),
        t,
      );
    });
    dispatch({ type: 'ADD_TAKES', takes: pending });
  }, []);

  const ingestVideoFiles = useCallback(
    async (files: File[]) => {
      if (files.length === 0) return;
      try {
        const added = await onImportFiles(files);
        addHostTakes(added);
        announce(
          added.length > 0
            ? `Added ${added.length} recording${added.length > 1 ? 's' : ''}.`
            : 'Files already in project.',
          added.length > 0 ? 'success' : 'info',
        );
      } catch (err) {
        announce(
          `Import failed: ${err instanceof Error ? err.message : String(err)}`,
          'error',
        );
      }
    },
    [addHostTakes, announce, onImportFiles],
  );

  const handleAddTakes = useCallback(async () => {
    const inBin = new Set(presentRef.current.takes.map((t) => t.id));
    const missing = takes.filter((t) => !inBin.has(t.id));
    addHostTakes(missing);
    try {
      const adopted = await onAdoptFolderFiles();
      addHostTakes(adopted);
      if (missing.length === 0 && adopted.length === 0) {
        announce('Folder is up to date.', 'info');
      } else {
        announce(
          `Synced ${missing.length + adopted.length} recording${missing.length + adopted.length > 1 ? 's' : ''}.`,
          'success',
        );
      }
    } catch (err) {
      announce(
        `Sync failed: ${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
    }
  }, [addHostTakes, announce, onAdoptFolderFiles, takes]);

  const handleLoadDemoTakes = async () => {
    if (demoLoading) return;
    moreMenuRef.current?.hidePopover();
    try {
      setDemoLoading('Generating demo 1/3…');
      const demoFiles = await generateDemoObsTakes((done, total, name) => {
        if (done < total) {
          setDemoLoading(`Generating demo ${done + 1}/${total}: ${name}`);
        }
      });
      pendingSessionRef.current = null;
      const pending = demoFiles.map((f) =>
        createPendingTake(f, presentRef.current.settings),
      );
      dispatch({ type: 'ADD_TAKES', takes: pending });
      announce(`Loaded ${pending.length} demo clips.`, 'info');
    } catch (err) {
      announce(
        `Demo generation failed: ${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
    } finally {
      setDemoLoading(null);
    }
  };

  const handleExportProjectJson = () => {
    moreMenuRef.current?.hidePopover();
    const json = JSON.stringify(serializeProjectSession(present), null, 2);
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'besttake_project.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    announce('Saved project backup.', 'success');
  };

  const handleImportBestTakeProject = async (
    file: File,
    presentFiles: File[] | null,
  ): Promise<boolean> => {
    try {
      const text = await file.text();
      const conversion = convertBestTakeProjectJson(text, presentFiles);
      const { session } = conversion;
      const missingNote =
        conversion.missingCount > 0
          ? ` (${conversion.missingCount} missing skipped)`
          : '';
      if (session.takes.length === 0) {
        announce(`No matching recordings found for ${file.name}${missingNote}.`, 'warning');
        return false;
      }
      pendingSessionRef.current = session;
      if (present.takes.length > 0) {
        dispatch({ type: 'RESTORE_SESSION_METADATA', session, imageFiles });
        announce(`Applied ${file.name}${missingNote}.`, 'success');
      } else {
        announce(`Loaded ${file.name}. Will apply when takes finish loading.`, 'info');
      }
      return true;
    } catch (err) {
      announce(err instanceof Error ? err.message : 'Failed to parse project file.', 'error');
      return false;
    }
  };

  const handleImportProjectJson = async (file: File): Promise<boolean> => {
    try {
      const text = await file.text();
      try {
        const peek = JSON.parse(text) as { kind?: unknown } | null;
        if (peek && peek.kind === 'besttake-project') {
          const loadedFiles = presentRef.current.takes.map((t) => t.file);
          return handleImportBestTakeProject(
            file,
            loadedFiles.length > 0 ? loadedFiles : null,
          );
        }
      } catch {
        // Fall through to standalone session parser.
      }
      const session = parseProjectJson(text);
      pendingSessionRef.current = session;
      if (present.takes.length > 0) {
        dispatch({ type: 'RESTORE_SESSION_METADATA', session, imageFiles });
        announce(`Applied ${file.name}.`, 'success');
      } else {
        announce(`Loaded ${file.name}.`, 'info');
      }
      return true;
    } catch (err) {
      announce(err instanceof Error ? err.message : 'Failed to parse project file.', 'error');
      return false;
    }
  };

  const importImagesHelper = useCallback(
    async (files: File[]): Promise<ImportedImageResult[]> => {
      if (files.length === 0) return [];
      if (onImportImages) {
        return onImportImages(files);
      }
      return Promise.all(
        files.map(async (file) => ({
          filename: file.name,
          file,
          ...(await measureImageSize(file)),
        })),
      );
    },
    [onImportImages],
  );

  const handleAddSlideFiles = useCallback(
    async (files: File[]) => {
      if (files.length === 0) return;
      try {
        const imported = await importImagesHelper(files);
        if (imported.length === 0) return;
        const slides = imported.map((item) =>
          createImageSlideTake(item.file, item.filename, item.width, item.height),
        );
        dispatch({
          type: 'ADD_IMAGE_SLIDES',
          slides,
          insertAfterTakeId: presentRef.current.activeTakeId,
        });
        announce(
          `Added ${slides.length} image slide${slides.length > 1 ? 's' : ''}.`,
          'success',
        );
      } catch (err) {
        announce(
          `Image import failed: ${err instanceof Error ? err.message : String(err)}`,
          'error',
        );
      }
    },
    [importImagesHelper, announce],
  );

  const handleAddOverlayFile = useCallback(
    async (file: File) => {
      const targetTake = activeTake;
      if (!targetTake || targetTake.kind === 'image') {
        await handleAddSlideFiles([file]);
        return;
      }
      const win = computeOverlayInsertionWindow(
        targetTake.overlays ?? [],
        targetTake.duration,
        currentTimeRef.current,
      );
      if (!win) {
        announce(
          'No 0.5 s gap left for another overlay image on this take.',
          'warning',
        );
        return;
      }
      try {
        const imported = await importImagesHelper([file]);
        const item = imported[0];
        if (!item) return;
        const overlay: TakeImageOverlay = {
          id: crypto.randomUUID(),
          imageFilename: item.filename,
          imageFile: item.file,
          startSec: win.startSec,
          endSec: win.endSec,
          naturalWidth: item.width,
          naturalHeight: item.height,
          transform: DEFAULT_IMAGE_TRANSFORM(item.width, item.height),
        };
        dispatch({
          type: 'ADD_TAKE_OVERLAY',
          takeId: targetTake.id,
          overlay,
        });
        playerRef.current?.seekTakeTime(win.startSec);
        announce(`Added overlay image "${item.filename}".`, 'success');
      } catch (err) {
        announce(
          `Overlay image import failed: ${err instanceof Error ? err.message : String(err)}`,
          'error',
        );
      }
    },
    [activeTake, announce, handleAddSlideFiles, importImagesHelper],
  );

  const handleFolderFiles = async (fileList: FileList | File[]) => {
    const all = Array.from(fileList);
    const { projectJsons, bestTakeJsons, videos, images } = partitionIngestFiles(all);
    await ingestVideoFiles(videos);
    if (images.length > 0) {
      await handleAddSlideFiles(images);
    }
    const projectFileCount = projectJsons.length + bestTakeJsons.length;
    if (projectFileCount === 1 && projectJsons.length === 1) {
      await handleImportProjectJson(projectJsons[0]);
    } else if (projectFileCount === 1 && bestTakeJsons.length === 1) {
      await handleImportBestTakeProject(bestTakeJsons[0], all);
    } else if (projectFileCount > 1) {
      announce(
        `Found ${projectFileCount} project files — use Load Project to choose one.`,
        'warning',
      );
    }
  };

  const handleDrop = async (dataTransfer: DataTransfer) => {
    const collected = await collectDroppedFiles(
      dataTransfer as unknown as DataTransferLike,
    ).catch(() => null);
    if (collected && collected.length > 0) {
      await handleFolderFiles(collected);
    } else if (dataTransfer.files.length > 0) {
      await handleFolderFiles(dataTransfer.files);
    }
  };

  // --- Clipboard paste image ingestion (Ctrl/Cmd+V) -----------------
  useEffect(() => {
    if (!active) return;
    const onPaste = (e: ClipboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isEditable =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);
      if (isEditable || document.querySelector('dialog[open]')) return;
      const items = e.clipboardData?.items;
      if (!items) return;
      const pastedImages: File[] = [];
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        if (it.kind === 'file' && it.type.startsWith('image/')) {
          const raw = it.getAsFile();
          if (raw) {
            const ext = raw.type.split('/')[1]?.replace('jpeg', 'jpg') || 'png';
            const named =
              raw.name && raw.name !== 'image.png'
                ? raw
                : new File([raw], `pasted-image-${Date.now()}-${i + 1}.${ext}`, {
                    type: raw.type || 'image/png',
                  });
            pastedImages.push(named);
          }
        }
      }
      if (pastedImages.length === 0) return;
      e.preventDefault();
      if (activeTake && activeTake.kind !== 'image') {
        void handleAddOverlayFile(pastedImages[0]).then(() => {
          if (pastedImages.length > 1) {
            return handleAddSlideFiles(pastedImages.slice(1));
          }
          return undefined;
        });
      } else {
        void handleAddSlideFiles(pastedImages);
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [active, activeTake, handleAddOverlayFile, handleAddSlideFiles]);

  // --- Keyboard shortcuts (scoped to active Cut & Export panel) ------
  useEffect(() => {
    if (!active) return;

    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const hasOpenDialog = Boolean(document.querySelector('dialog[open]'));

      if (
        shouldDeleteSelectedMarker({
          key: e.key,
          hasModifier: e.ctrlKey || e.metaKey || e.altKey,
          target,
          dialogOpen: hasOpenDialog,
          hasActiveTake: Boolean(activeTake),
          selectedMarkerId: present.selectedMarkerId,
        })
      ) {
        e.preventDefault();
        selectedMarkerExplicitRef.current = false;
        setSelectedMarkerExplicit(false);
        dispatch({
          type: 'DELETE_MARKER',
          takeId: activeTake!.id,
          markerId: present.selectedMarkerId!,
        });
        return;
      }

      const isEditable =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);

      if (isEditable || hasOpenDialog) return;

      if (
        (e.key === 'Delete' || e.key === 'Backspace') &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        activeTake &&
        activeTake.kind !== 'image' &&
        present.selectedOverlayId
      ) {
        e.preventDefault();
        dispatch({
          type: 'DELETE_TAKE_OVERLAY',
          takeId: activeTake.id,
          overlayId: present.selectedOverlayId,
        });
        announce('Removed image overlay.', 'info');
        return;
      }

      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        dispatch({ type: e.shiftKey ? 'REDO' : 'UNDO' });
        return;
      }
      if (mod && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        dispatch({ type: 'REDO' });
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;

      if (e.key === '?' || (e.shiftKey && e.key === '/')) {
        e.preventDefault();
        setShortcutsOpen(true);
        return;
      }

      const interactiveEl = target?.closest(
        'button, a, [role="button"], [role="tab"], [role="slider"]',
      );

      if (e.key === ' ') {
        if (interactiveEl) return;
        e.preventDefault();
        playerRef.current?.togglePlay();
      } else if (e.key.toLowerCase() === 'k') {
        e.preventDefault();
        playerRef.current?.pause();
      } else if (e.key.toLowerCase() === 'l') {
        e.preventDefault();
        playerRef.current?.playWithRate(2);
      } else if (e.key.toLowerCase() === 'j') {
        e.preventDefault();
        playerRef.current?.stepFrame(-10);
      } else if (e.key === 'ArrowLeft' && !interactiveEl) {
        e.preventDefault();
        playerRef.current?.stepFrame(-1);
      } else if (e.key === 'ArrowRight' && !interactiveEl) {
        e.preventDefault();
        playerRef.current?.stepFrame(1);
      } else if (
        shouldToggleMarkerShortcut({
          key: e.key,
          hasModifier: e.ctrlKey || e.metaKey || e.altKey,
          target,
          dialogOpen: hasOpenDialog,
          hasActiveTake: Boolean(activeTake),
        })
      ) {
        e.preventDefault();
        handleToggleMarker();
      } else if (
        shouldToggleSegmentShortcut({
          key: e.key,
          hasModifier: e.ctrlKey || e.metaKey || e.altKey,
          target,
          dialogOpen: hasOpenDialog,
          hasActiveTake: Boolean(activeTake || hoveredSegmentRef.current),
        })
      ) {
        e.preventDefault();
        handleToggleHoveredOrCurrentSegment();
      } else if (e.key === '[' || e.key === ']') {
        if (activeTake && activeTake.markers.length > 0) {
          e.preventDefault();
          const direction = e.key === ']' ? 1 : -1;
          const sorted = [...activeTake.markers].sort((a, b) => a.time - b.time);
          const currentIdx = sorted.findIndex((m) => m.id === present.selectedMarkerId);
          let targetMarker;
          if (currentIdx === -1) {
            targetMarker =
              direction === 1
                ? (sorted.find((m) => m.time > currentTimeRef.current) ??
                  sorted[sorted.length - 1])
                : ([...sorted].reverse().find((m) => m.time < currentTimeRef.current) ??
                  sorted[0]);
          } else {
            targetMarker =
              sorted[Math.max(0, Math.min(sorted.length - 1, currentIdx + direction))];
          }
          selectedMarkerExplicitRef.current = true;
          setSelectedMarkerExplicit(true);
          dispatch({ type: 'SELECT_MARKER', markerId: targetMarker.id });
          playerRef.current?.seekTakeTime(targetMarker.time);
          announce(`Marker at ${formatTimecode(targetMarker.time)}.`, 'info');
        }
      } else if (e.key.toLowerCase() === 't') {
        e.preventDefault();
        dispatch({ type: 'TOGGLE_TRIM_APPLIED' });
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    active,
    activeTake,
    present.selectedMarkerId,
    present.selectedOverlayId,
    announce,
    handleToggleMarker,
    handleToggleHoveredOrCurrentSegment,
  ]);

  const anyReady = present.takes.some((t) => t.scanStatus === 'ready');

  return (
    <section
      aria-label="Cut and Export"
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
    >
      <div
        onDragOver={(e) => {
          e.preventDefault();
          setIsDraggingFiles(true);
        }}
        onDragLeave={(e) => {
          if (e.currentTarget === e.target) {
            setIsDraggingFiles(false);
          }
        }}
        onDrop={(e) => {
          e.preventDefault();
          setIsDraggingFiles(false);
          void handleDrop(e.dataTransfer);
        }}
        className="flex min-h-0 flex-1 flex-col overflow-hidden text-[var(--text-primary)]"
      >
        <div aria-live="polite" className="visually-hidden">
          {announcement}
        </div>

        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept=".mp4,.mkv,.mov,video/mp4,video/x-matroska,video/webm"
          className="hidden"
          onChange={(e) => {
            if (e.target.files) void handleFolderFiles(e.target.files);
            e.target.value = '';
          }}
        />
        <input
          ref={slideImageInputRef}
          type="file"
          multiple
          accept="image/*"
          data-testid="slide-image-input"
          className="hidden"
          onChange={(e) => {
            if (e.target.files && e.target.files.length > 0) {
              void handleAddSlideFiles(Array.from(e.target.files));
            }
            e.target.value = '';
          }}
        />
        <input
          ref={overlayImageInputRef}
          type="file"
          accept="image/*"
          data-testid="overlay-image-input"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void handleAddOverlayFile(f);
            e.target.value = '';
          }}
        />
        <input
          ref={projectFileInputRef}
          type="file"
          accept=".json,.clickcut.json,.besttake.json,application/json"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void handleImportProjectJson(f);
            e.target.value = '';
          }}
        />

        {/* Side-Rail NLE Workspace — nothing sits above the left video preview */}
        <div className="grid min-h-0 flex-1 grid-cols-1 gap-2 p-2 lg:grid-cols-[minmax(0,1fr)_330px] xl:grid-cols-[minmax(0,1fr)_360px]">
          {/* Left NLE Stage: Video -> Waveform -> Master Timeline */}
          <div className="flex min-h-0 min-w-0 flex-col gap-2">
            <PreviewStage
              ref={playerRef}
              takes={present.takes}
              activeTake={activeTake}
              trimApplied={present.trimApplied}
              settings={present.settings}
              masterTimeline={masterTimeline}
              currentTime={currentTime}
              active={active}
              selectedOverlayId={present.selectedOverlayId}
              onTimeUpdate={setCurrentTime}
              onSelectTake={(id) => {
                dispatch({ type: 'SET_ACTIVE_TAKE', takeId: id });
                selectedMarkerExplicitRef.current = false;
                setSelectedMarkerExplicit(false);
                hoveredMarkerIdRef.current = null;
                hoveredSegmentRef.current = null;
                setCurrentTime(0);
              }}
              onSelectOverlay={(overlayId) =>
                dispatch({ type: 'SELECT_OVERLAY', overlayId })
              }
              onUpdateSlideDuration={(takeId, durationSec) =>
                dispatch({ type: 'UPDATE_SLIDE_DURATION', takeId, durationSec })
              }
              onUpdateSlideTransform={(takeId, transform) =>
                dispatch({ type: 'UPDATE_SLIDE_TRANSFORM', takeId, transform })
              }
              onRemoveSlide={(takeId) => {
                dispatch({ type: 'REMOVE_TAKE', takeId });
                announce('Removed image slide.', 'info');
              }}
              onUpdateOverlay={(takeId, overlayId, patch) => {
                const { clampMode, ...fields } = patch;
                dispatch({
                  type: 'UPDATE_TAKE_OVERLAY',
                  takeId,
                  overlayId,
                  patch: fields,
                  clampMode,
                });
              }}
              onDeleteOverlay={(takeId, overlayId) => {
                dispatch({ type: 'DELETE_TAKE_OVERLAY', takeId, overlayId });
                announce('Removed image overlay.', 'info');
              }}
            />

            <WaveformEditor
              take={activeTake}
              currentTime={currentTime}
              selectedMarkerId={present.selectedMarkerId}
              selectedOverlayId={present.selectedOverlayId}
              trimApplied={present.trimApplied}
              settings={present.settings}
              canRemoveMarker={canRemoveMarkerAtPlayhead}
              canUndo={store.past.length > 0}
              canRedo={store.future.length > 0}
              onUndo={() => dispatch({ type: 'UNDO' })}
              onRedo={() => dispatch({ type: 'REDO' })}
              onToggleTrimApplied={() => dispatch({ type: 'TOGGLE_TRIM_APPLIED' })}
              onSeek={(t) => {
                selectedMarkerExplicitRef.current = false;
                setSelectedMarkerExplicit(false);
                playerRef.current?.seekTakeTime(t);
              }}
              onSelectMarker={(id) => {
                const explicit = id !== null;
                selectedMarkerExplicitRef.current = explicit;
                setSelectedMarkerExplicit(explicit);
                dispatch({ type: 'SELECT_MARKER', markerId: id });
              }}
              onSelectOverlay={(overlayId) =>
                dispatch({ type: 'SELECT_OVERLAY', overlayId })
              }
              onHoverMarkerChange={(id) => {
                hoveredMarkerIdRef.current = id;
              }}
              onHoverSegmentChange={(target) => {
                hoveredSegmentRef.current = target;
              }}
              onToggleMarker={handleToggleMarker}
              onAddMarker={(takeId, t) => {
                selectedMarkerExplicitRef.current = false;
                setSelectedMarkerExplicit(false);
                dispatch({ type: 'ADD_MARKER', takeId, time: t });
              }}
              onMoveMarker={(takeId, markerId, t) =>
                dispatch({ type: 'MOVE_MARKER', takeId, markerId, time: t })
              }
              onDeleteMarker={(takeId, markerId) => {
                selectedMarkerExplicitRef.current = false;
                setSelectedMarkerExplicit(false);
                if (hoveredMarkerIdRef.current === markerId) {
                  hoveredMarkerIdRef.current = null;
                }
                dispatch({ type: 'DELETE_MARKER', takeId, markerId });
              }}
              onToggleSegment={(takeId, segmentId) =>
                dispatch({ type: 'TOGGLE_SEGMENT', takeId, segmentId })
              }
              onAddOverlayClick={() => overlayImageInputRef.current?.click()}
              onUpdateOverlayTiming={(takeId, overlayId, startSec, endSec, clampMode) =>
                dispatch({
                  type: 'UPDATE_TAKE_OVERLAY',
                  takeId,
                  overlayId,
                  patch: { startSec, endSec },
                  clampMode,
                })
              }
              onDeleteOverlay={(takeId, overlayId) => {
                dispatch({ type: 'DELETE_TAKE_OVERLAY', takeId, overlayId });
                announce('Removed image overlay.', 'info');
              }}
              onUpdateSlideDuration={(takeId, durationSec) =>
                dispatch({ type: 'UPDATE_SLIDE_DURATION', takeId, durationSec })
              }
            />

            <MasterTimelineStrip
              takes={present.takes}
              activeTakeId={present.activeTakeId}
              currentTime={currentTime}
              trimApplied={present.trimApplied}
              timeline={masterTimeline}
              onHoverSegment={(target) => {
                hoveredSegmentRef.current = target;
              }}
              onScrubMaster={(takeId, sourceTime) => {
                if (takeId !== present.activeTakeId) {
                  dispatch({ type: 'SET_ACTIVE_TAKE', takeId });
                }
                selectedMarkerExplicitRef.current = false;
                setSelectedMarkerExplicit(false);
                setTimeout(() => playerRef.current?.seekTakeTime(sourceTime), 0);
              }}
            />
          </div>

          {/* Right Sidebar: Shared BestTake Record Header + Export/Sync Actions + TakesBin */}
          <aside
            aria-label="Cut and Export controls"
            className="flex h-full min-h-0 flex-col overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-panel)]"
          >
            {sidebarHeaderSlot}

            {/* Primary Export + Folder Sync Action Strip */}
            <div className="flex shrink-0 items-center gap-1.5 border-b border-[var(--border-subtle)] px-3 py-2">
              <button
                type="button"
                data-testid="clickcut-export-btn"
                disabled={!anyReady}
                onClick={() => setExportOpen(true)}
                className="inline-flex min-h-8 flex-1 items-center justify-center gap-1.5 rounded-lg bg-[#f59e0b] px-3 text-xs font-bold text-[#0b0d10] shadow hover:bg-[#fbbf24] disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Download className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Export MP4</span>
              </button>

              <button
                type="button"
                onClick={() => void handleAddTakes()}
                onDragEnter={(e) => {
                  e.preventDefault();
                  addTakesDragDepthRef.current += 1;
                  setAddTakesDropActive(true);
                }}
                onDragOver={(e) => {
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'copy';
                }}
                onDragLeave={() => {
                  addTakesDragDepthRef.current -= 1;
                  if (addTakesDragDepthRef.current <= 0) {
                    addTakesDragDepthRef.current = 0;
                    setAddTakesDropActive(false);
                  }
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  addTakesDragDepthRef.current = 0;
                  setAddTakesDropActive(false);
                  setIsDraggingFiles(false);
                  void handleDrop(e.dataTransfer);
                }}
                title="Sync recordings from homework folder or drop files"
                className={`inline-flex min-h-8 items-center gap-1 rounded-lg border bg-[var(--bg-elevated)] px-2.5 text-xs font-medium text-[var(--text-primary)] hover:border-[var(--border-strong)] ${
                  addTakesDropActive
                    ? 'border-dashed border-[var(--accent)] text-[var(--accent)]'
                    : 'border-[var(--border-subtle)]'
                }`}
              >
                <FolderOpen className="h-3.5 w-3.5 text-[var(--accent)]" aria-hidden="true" />
                <span>Sync</span>
              </button>

              <button
                type="button"
                popoverTarget={moreMenuId}
                aria-label="More editor actions"
                style={{ anchorName: '--besttake-more-btn' } as React.CSSProperties}
                className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
              >
                <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
              </button>

              <div
                ref={moreMenuRef}
                id={moreMenuId}
                popover="auto"
                data-anchor-name="--besttake-more-btn"
                className="studio-popover studio-popover-anchored w-60 p-1.5 text-xs"
              >
                <button
                  type="button"
                  onClick={() => {
                    moreMenuRef.current?.hidePopover();
                    fileInputRef.current?.click();
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[var(--text-primary)] hover:bg-[var(--bg-elevated)]"
                >
                  <ListVideo className="h-3.5 w-3.5 text-[var(--accent)]" aria-hidden="true" />
                  <span>Import Video Files…</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    moreMenuRef.current?.hidePopover();
                    slideImageInputRef.current?.click();
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[var(--text-primary)] hover:bg-[var(--bg-elevated)]"
                >
                  <ImagePlus className="h-3.5 w-3.5 text-[var(--accent)]" aria-hidden="true" />
                  <span>Import Image Slide…</span>
                </button>
                <button
                  type="button"
                  disabled={Boolean(demoLoading)}
                  onClick={() => void handleLoadDemoTakes()}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-teal-300 hover:bg-[var(--bg-elevated)] disabled:opacity-50"
                >
                  <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{demoLoading ?? 'Load Demo Clips'}</span>
                </button>
                <div className="my-1 border-t border-[var(--border-subtle)]" />
                <button
                  type="button"
                  onClick={() => {
                    moreMenuRef.current?.hidePopover();
                    projectFileInputRef.current?.click();
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
                >
                  <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Load Project…</span>
                </button>
                {present.takes.length > 0 && (
                  <button
                    type="button"
                    onClick={handleExportProjectJson}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
                  >
                    <Save className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Download Backup (.json)</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    moreMenuRef.current?.hidePopover();
                    setShortcutsOpen(true);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
                >
                  <Keyboard className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Keyboard Shortcuts (?)</span>
                </button>
              </div>
            </div>

            <TakesBin
              takes={present.takes}
              activeTakeId={present.activeTakeId}
              sortMode={present.sortMode}
              settings={present.settings}
              compatibility={compatibility}
              onAddSlideClick={() => slideImageInputRef.current?.click()}
              onSelectTake={(id) => {
                dispatch({ type: 'SET_ACTIVE_TAKE', takeId: id });
                selectedMarkerExplicitRef.current = false;
                setSelectedMarkerExplicit(false);
                hoveredMarkerIdRef.current = null;
                hoveredSegmentRef.current = null;
                setCurrentTime(0);
              }}
              onReorder={(activeId, overId) =>
                dispatch({ type: 'REORDER_TAKES', activeId, overId })
              }
              onChangeSortMode={(sortMode) => dispatch({ type: 'SET_SORT_MODE', sortMode })}
              onRemoveTake={(id) => {
                manuallyRemovedIdsRef.current.add(id);
                scannerWorkerRef.current?.postMessage({
                  type: 'CANCEL_TAKE',
                  takeId: id,
                } satisfies ScannerRequest);
                dispatch({ type: 'REMOVE_TAKE', takeId: id });
              }}
              onChangeAudioTrack={(takeId, audioTrackIndex) => {
                dispatch({ type: 'START_TAKE_RESCAN', takeId, audioTrackIndex });
              }}
            />
          </aside>
        </div>

        {isDraggingFiles && (
          <div className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center bg-[#0b0d10]/85 backdrop-blur-sm">
            <div className="rounded-2xl border-2 border-dashed border-[#f59e0b] bg-[#161a22] px-10 py-8 text-center">
              <p className="m-0 text-base font-bold text-[#eef2f6]">
                Drop recordings (.mp4 / .mkv) or images (.png / .jpg)
              </p>
              <p className="mt-1 text-xs text-[#9aa7b8]">
                Copied into your homework folder locally — nothing is uploaded.
              </p>
            </div>
          </div>
        )}

        <ExportModal
          open={exportOpen}
          takes={present.takes}
          settings={present.settings}
          onClose={() => setExportOpen(false)}
          onAnnounce={announce}
          defaultFilename={defaultExportName}
          defaultBaseName={defaultExportBaseName}
          existingExportNames={existingExportNames}
          folderDelivery={folderDelivery}
        />

        <ShortcutsModal
          open={shortcutsOpen}
          onClose={() => setShortcutsOpen(false)}
        />
      </div>
    </section>
  );
}
