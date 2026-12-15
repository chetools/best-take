/**
 * The Edit & Export panel: the standalone ClickCut editor, ported
 * into the combined student app under the fork's conventions.
 *
 * What is identical to the standalone: the whole editing interface —
 * takes bin with reorder and sort modes, preview stage with trimmed
 * playback, master timeline strip, waveform editor with click
 * markers, sensitivity and slice calibration, segment rules, undo /
 * redo, keyboard shortcuts, and the export modal with its three
 * modes (Smart Cut, Compatibility, Native Scripts), pre-flight
 * checks and delivery choices.
 *
 * What the combined app changes, and why:
 * - Inputs are the open homework folder's recordings — the default
 *   and only source. "Add Takes" re-adds project recordings missing
 *   from the bin and adopts video files found in the folder that are
 *   not in the project yet; files dropped or picked for import are
 *   copied into the folder and registered as takes first, then
 *   edited like any other. There is no Load/Save-as-file workflow
 *   for the project's own state (the standalone's Load/Save Project
 *   buttons remain for .clickcut.json interchange).
 * - Persistence is the folder's project.json: the panel is seeded
 *   from the manifest's stored editor session (or, for projects the
 *   panel has never opened, from the manifest's own timeline and
 *   markers via the Best Take conversion), and every edit autosaves
 *   back into project.json through the host's onEditorSessionChange.
 * - Export's "Direct to Disk" writes into the folder's Exports
 *   subfolder with the folder's numbering.
 * - Manual markers split segments, NLE-style (see core/timeline.ts)
 *   — a deliberate deviation from the standalone, where they are
 *   neutral annotations.
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react';
import {
  Download,
  FolderOpen,
  Keyboard,
  ListVideo,
  Redo2,
  Scissors,
  SlidersHorizontal,
  Sparkles,
  Undo2,
  Upload,
} from 'lucide-react';
import {
  createInitialStoreState,
  createPendingTake,
  projectStoreReducer,
} from './core/projectReducer';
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
import { shouldDeleteSelectedMarker } from './core/keyboardShortcuts';
import { parseProjectJson, serializeProjectSession } from './storage/sessionStore';
import { generateDemoObsTakes } from './demo/demoGenerator';
import { TakesBin } from './components/TakesBin';
import { WaveformEditor } from './components/WaveformEditor';
import { MasterTimelineStrip } from './components/MasterTimelineStrip';
import { RulesModal } from './components/RulesModal';
import { ExportModal } from './components/ExportModal';
import { ShortcutsModal } from './components/ShortcutsModal';
import { CalibrationModal } from './components/CalibrationModal';
import { PreviewStage, type PreviewStageHandle } from './player/PreviewStage';
import type { CalibrationResult, SerializedProjectSession, Take } from './types/project';
import type { ScannerRequest, ScannerResponse } from './workers/scanner.worker';

/** One of the open folder's recordings, as the host hands it over. */
export interface PanelTakeInput {
  /** The manifest take id — the editor take keeps this identity. */
  id: string;
  closedFileName: string;
  videoBlob: Blob;
  durationSec: number;
}

export interface ClickCutPanelProps {
  /** Changes when a different project is opened; reseeds the panel. */
  projectKey: string;
  /** The folder's recordings (closed takes with readable files). */
  takes: PanelTakeInput[];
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
  /** Creates the export file in the folder's Exports subfolder. */
  onPrepareExportFile: (
    filename: string,
  ) => Promise<{ handle: FileSystemFileHandle; filename: string }>;
  /** The suggested export name (the folder's next Exports number). */
  defaultExportName: string;
  onRecordMore: () => void;
  onOpenDifferentFolder: () => void;
}

export function ClickCutPanel({
  projectKey,
  takes,
  editorSession,
  manifestJson,
  onEditorSessionChange,
  onAdoptFolderFiles,
  onImportFiles,
  onPrepareExportFile,
  defaultExportName,
  onRecordMore,
  onOpenDifferentFolder,
}: ClickCutPanelProps) {
  const [store, dispatch] = useReducer(
    projectStoreReducer,
    undefined,
    createInitialStoreState,
  );
  const { present } = store;

  const fileInputRef = useRef<HTMLInputElement>(null);
  const projectFileInputRef = useRef<HTMLInputElement>(null);
  const playerRef = useRef<PreviewStageHandle>(null);
  const scannerWorkerRef = useRef<Worker | null>(null);
  const pendingSessionRef = useRef<SerializedProjectSession | null>(null);

  const [currentTime, setCurrentTime] = useState(0);
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const [demoLoading, setDemoLoading] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const [addTakesDropActive, setAddTakesDropActive] = useState(false);
  const addTakesDragDepthRef = useRef(0);

  const [exportOpen, setExportOpen] = useState(false);
  const [rulesOpen, setRulesOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [calibrationState, setCalibrationState] = useState<{
    open: boolean;
    takeId: string | null;
    takeName: string;
    loading: boolean;
    error: string | null;
    result: CalibrationResult | null;
  }>({
    open: false,
    takeId: null,
    takeName: '',
    loading: false,
    error: null,
    result: null,
  });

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

  const announce = useCallback((msg: string) => {
    setAnnouncement(msg);
  }, []);

  const presentRef = useRef(present);
  presentRef.current = present;

  const folderIdsRef = useRef<ReadonlySet<string>>(new Set());
  folderIdsRef.current = new Set(takes.map((t) => t.id));

  // --- Seeding: the folder's recordings + stored session -----------
  const seededKeyRef = useRef<string | null>(null);
  const autosaveReadyRef = useRef(false);
  const lastSavedJsonRef = useRef('');
  useEffect(() => {
    if (seededKeyRef.current === projectKey) return;
    seededKeyRef.current = projectKey;
    autosaveReadyRef.current = false;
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
      createPendingTake(
        new File([t.videoBlob], t.closedFileName, { type: 'video/mp4' }),
        settings,
        t.id,
      ),
    );
    if (pending.length > 0) dispatch({ type: 'ADD_TAKES', takes: pending });
    if (session) {
      dispatch({ type: 'RESTORE_SESSION_METADATA', session });
      lastSavedJsonRef.current = JSON.stringify(session);
    }
    autosaveReadyRef.current = true;
    // Seeding is keyed on the project only; the take list is read at
    // seed time (the host rebuilds it before changing projectKey).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectKey]);

  // --- Autosave into project.json ----------------------------------
  useEffect(() => {
    if (!autosaveReadyRef.current) return;
    const timer = setTimeout(() => {
      const folderTakes = present.takes.filter((t) => folderIdsRef.current.has(t.id));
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
          envelope: msg.envelope,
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
      } else if (msg.type === 'CALIBRATE_RESULT') {
        setCalibrationState((prev) => ({
          ...prev,
          loading: false,
          result: msg.result,
          error: null,
        }));
      } else if (msg.type === 'CALIBRATE_ERROR') {
        setCalibrationState((prev) => ({
          ...prev,
          loading: false,
          error: msg.error,
        }));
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
      hpfCutoffHz: take.hpfCutoffHz,
    } satisfies ScannerRequest);
  }, []);

  useEffect(() => {
    for (const take of present.takes) {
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
  /** Adds host-supplied recordings (adopted / imported) to the bin. */
  const addHostTakes = useCallback(
    (inputs: PanelTakeInput[]) => {
      if (inputs.length === 0) return;
      const pending = inputs.map((t) =>
        createPendingTake(
          new File([t.videoBlob], t.closedFileName, { type: 'video/mp4' }),
          presentRef.current.settings,
          t.id,
        ),
      );
      dispatch({ type: 'ADD_TAKES', takes: pending });
    },
    [],
  );

  /** Video files from a picker or a drop: copied into the folder first. */
  const ingestVideoFiles = useCallback(
    async (files: File[]) => {
      if (files.length === 0) return;
      try {
        const added = await onImportFiles(files);
        addHostTakes(added);
        announce(
          added.length > 0
            ? `Added ${added.length} recording${added.length > 1 ? 's' : ''} to this homework.`
            : 'Those files are already in this homework.',
        );
      } catch (err) {
        announce(
          `Could not add those files: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },
    [addHostTakes, announce, onImportFiles],
  );

  const handleAddTakes = useCallback(async () => {
    // Re-add project recordings that are not in the bin (removed
    // earlier), then adopt any folder files new to the project.
    const inBin = new Set(presentRef.current.takes.map((t) => t.id));
    const missing = takes.filter((t) => !inBin.has(t.id));
    addHostTakes(missing);
    try {
      const adopted = await onAdoptFolderFiles();
      addHostTakes(adopted);
      if (missing.length === 0 && adopted.length === 0) {
        announce('No new recordings were found in the folder.');
      } else {
        announce(
          `Added ${missing.length + adopted.length} recording${missing.length + adopted.length > 1 ? 's' : ''}.`,
        );
      }
    } catch (err) {
      announce(
        `Could not read the folder: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }, [addHostTakes, announce, onAdoptFolderFiles, takes]);

  const handleLoadDemoTakes = async () => {
    if (demoLoading) return;
    try {
      setDemoLoading('Synthesizing OBS demo takes…');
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
      announce(`Loaded ${pending.length} demo takes (not saved to the folder).`);
    } catch (err) {
      announce(
        `Demo generation failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setDemoLoading(null);
    }
  };

  const handleCalibrateSlice = (take: Take, startSec: number, endSec: number) => {
    setCalibrationState({
      open: true,
      takeId: take.id,
      takeName: take.filename,
      loading: true,
      error: null,
      result: null,
    });
    scannerWorkerRef.current?.postMessage({
      type: 'CALIBRATE_SLICE',
      requestId: crypto.randomUUID(),
      file: take.file,
      audioTrackIndex: take.selectedAudioTrackIndex,
      startSec,
      endSec,
    } satisfies ScannerRequest);
  };

  const handleExportProjectJson = () => {
    const json = JSON.stringify(serializeProjectSession(present), null, 2);
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'clickcut_project.clickcut.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    announce('Saved ClickCut project file.');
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
          ? ` ${conversion.missingCount} listed take${conversion.missingCount > 1 ? 's were' : ' was'} not in the folder and skipped (${conversion.missingFilenames.join(', ')}).`
          : '';
      if (session.takes.length === 0) {
        announce(
          `Best Take project ${file.name} lists no takes present in the folder.${missingNote}`,
        );
        return false;
      }
      pendingSessionRef.current = session;
      if (present.takes.length > 0) {
        dispatch({ type: 'RESTORE_SESSION_METADATA', session });
        announce(`Applied Best Take project ${file.name} (markers, order & cuts).${missingNote}`);
      } else {
        announce(
          `Loaded Best Take project ${file.name}. Its takes restore markers, order, and cuts as their scans complete.${missingNote}`,
        );
      }
      return true;
    } catch (err) {
      announce(err instanceof Error ? err.message : 'Failed to parse Best Take project file.');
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
        // Not JSON at all: fall through to the .clickcut.json error.
      }
      const session = parseProjectJson(text);
      pendingSessionRef.current = session;
      if (present.takes.length > 0) {
        dispatch({ type: 'RESTORE_SESSION_METADATA', session });
        announce(`Applied saved edits from ${file.name}.`);
      } else {
        announce(`Loaded ${file.name}. Add the matching recordings to restore cuts.`);
      }
      return true;
    } catch (err) {
      announce(err instanceof Error ? err.message : 'Failed to parse project file.');
      return false;
    }
  };

  const handleFolderFiles = async (fileList: FileList | File[]) => {
    const all = Array.from(fileList);
    const { projectJsons, bestTakeJsons, videos } = partitionIngestFiles(all);
    await ingestVideoFiles(videos);
    const projectFileCount = projectJsons.length + bestTakeJsons.length;
    if (projectFileCount === 1 && projectJsons.length === 1) {
      const ok = await handleImportProjectJson(projectJsons[0]);
      if (ok) {
        announce(
          `Also applied project file ${projectJsons[0].name} from the folder (markers & order).`,
        );
      }
    } else if (projectFileCount === 1 && bestTakeJsons.length === 1) {
      const ok = await handleImportBestTakeProject(bestTakeJsons[0], all);
      if (ok) {
        announce(
          `Also applied Best Take project ${bestTakeJsons[0].name} from the folder (markers, order & cuts).`,
        );
      }
    } else if (projectFileCount > 1) {
      announce(
        `The folder contains ${projectFileCount} project files; none was imported. Use Load Project to import one explicitly.`,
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

  // --- Keyboard shortcuts (the standalone's NLE set) ----------------
  useEffect(() => {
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

      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        dispatch({ type: e.shiftKey ? 'REDO' : 'UNDO' });
        return;
      }

      if (e.key === '?' || (e.shiftKey && e.key === '/')) {
        e.preventDefault();
        setShortcutsOpen(true);
        return;
      }

      if (e.key === ' ') {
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
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        playerRef.current?.stepFrame(-1);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        playerRef.current?.stepFrame(1);
      } else if (e.key.toLowerCase() === 'm') {
        if (activeTake) {
          e.preventDefault();
          dispatch({ type: 'ADD_MARKER', takeId: activeTake.id, time: currentTime });
          announce(`Placed manual click marker at ${formatTimecode(currentTime)}.`);
        }
      } else if (e.key.toLowerCase() === 't') {
        e.preventDefault();
        dispatch({ type: 'TOGGLE_TRIM_APPLIED' });
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeTake, currentTime, present.selectedMarkerId, announce]);

  const anyReady = present.takes.some((t) => t.scanStatus === 'ready');

  return (
    <section aria-label="Cut and Export">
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
        className="flex flex-col rounded-xl bg-[#0b0d10] text-[#eef2f6]"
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
          ref={projectFileInputRef}
          type="file"
          accept=".json,.clickcut.json,application/json"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void handleImportProjectJson(f);
            e.target.value = '';
          }}
        />

        {/* Combined-app strip: back to the recorder for this homework. */}
        <div className="flex flex-wrap items-center gap-2 px-1 pb-2">
          <button
            type="button"
            onClick={onRecordMore}
            className="rounded-lg bg-[var(--bg-elevated)] px-3 py-2 text-sm font-medium text-[var(--text-primary)]"
          >
            Record another take (adds to this homework)
          </button>
          <button
            type="button"
            onClick={onOpenDifferentFolder}
            className="rounded-lg bg-[var(--bg-elevated)] px-3 py-2 text-sm font-medium text-[var(--text-primary)]"
          >
            Open a different folder
          </button>
          <span className="text-xs text-[#9aa7b8]">
            Edits save themselves into this folder&apos;s project as you make them.
          </span>
        </div>

        {/* Top NLE Studio Header (the standalone's, unchanged) */}
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-[#262c36] bg-[#12151a] px-4 py-2.5">
          <div className="flex items-center gap-3">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg border border-[#343d4b] bg-[#181c23]">
              <Scissors className="h-4 w-4 text-[#f59e0b]" aria-hidden="true" />
            </div>
            <div>
              <h1 className="m-0 text-sm font-bold tracking-tight text-[#eef2f6]">
                ClickCut
              </h1>
              <p className="m-0 text-[11px] text-[#9aa7b8]">
                Zero-install OBS clicker trimmer · Local WebCodecs
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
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
              title="Add Takes — bring in this folder's recordings, or drop files or a folder"
              className={`inline-flex min-h-8 items-center gap-1.5 rounded-lg border bg-[#181c23] px-3 text-xs font-medium text-[#eef2f6] ${
                addTakesDropActive
                  ? 'border-dashed border-[#f59e0b]'
                  : 'border-[#343d4b] hover:border-[#f59e0b]/70'
              }`}
            >
              <FolderOpen className="h-3.5 w-3.5 text-[#f59e0b]" aria-hidden="true" />
              <span>Add Takes</span>
            </button>

            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              title="Import video files from elsewhere — they are copied into this homework folder"
              className="inline-flex min-h-8 items-center gap-1.5 rounded-lg border border-[#343d4b] bg-[#181c23] px-3 text-xs font-medium text-[#eef2f6] hover:border-[#f59e0b]/70"
            >
              <ListVideo className="h-3.5 w-3.5 text-[#f59e0b]" aria-hidden="true" />
              <span>Import Files…</span>
            </button>

            <button
              type="button"
              disabled={Boolean(demoLoading)}
              onClick={() => void handleLoadDemoTakes()}
              className="inline-flex min-h-8 items-center gap-1.5 rounded-lg border border-[#14b8a6]/50 bg-[#0f2928]/80 px-3 text-xs font-medium text-[#5eead4] hover:bg-[#115e59] disabled:opacity-60"
            >
              <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{demoLoading ?? 'Load Demo Takes'}</span>
            </button>

            <button
              type="button"
              aria-pressed={present.trimApplied}
              onClick={() => dispatch({ type: 'TOGGLE_TRIM_APPLIED' })}
              className={`inline-flex min-h-8 items-center gap-1.5 rounded-lg border px-3 text-xs font-semibold transition-colors ${
                present.trimApplied
                  ? 'border-[#14b8a6] bg-[#14b8a6] text-[#0b0d10]'
                  : 'border-[#343d4b] bg-[#181c23] text-[#cbd5e1] hover:border-[#14b8a6]/70'
              }`}
            >
              <span>Trimmed Preview: {present.trimApplied ? 'ON' : 'OFF'}</span>
            </button>

            <div className="flex items-center gap-1 border-l border-[#262c36] pl-2">
              <button
                type="button"
                disabled={store.past.length === 0}
                onClick={() => dispatch({ type: 'UNDO' })}
                aria-label="Undo"
                className="inline-flex min-h-8 min-w-8 items-center justify-center rounded-md border border-[#262c36] bg-[#181c23] text-[#cbd5e1] hover:border-[#3b4556] disabled:opacity-35"
              >
                <Undo2 className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
              <button
                type="button"
                disabled={store.future.length === 0}
                onClick={() => dispatch({ type: 'REDO' })}
                aria-label="Redo"
                className="inline-flex min-h-8 min-w-8 items-center justify-center rounded-md border border-[#262c36] bg-[#181c23] text-[#cbd5e1] hover:border-[#3b4556] disabled:opacity-35"
              >
                <Redo2 className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>

            <button
              type="button"
              onClick={() => setRulesOpen(true)}
              className="inline-flex min-h-8 items-center gap-1.5 rounded-lg border border-[#2d3542] bg-[#181c23] px-2.5 text-xs font-medium text-[#cbd5e1] hover:text-[#eef2f6]"
            >
              <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Rules</span>
            </button>

            <button
              type="button"
              onClick={() => projectFileInputRef.current?.click()}
              title="Load a saved project (.clickcut.json): markers & order"
              className="inline-flex min-h-8 items-center gap-1 rounded-lg border border-[#2d3542] bg-[#181c23] px-2.5 text-xs text-[#cbd5e1] hover:text-[#eef2f6]"
            >
              <Upload className="h-3.5 w-3.5" aria-hidden="true" />
              <span className="hidden md:inline">Load Project</span>
            </button>

            {present.takes.length > 0 && (
              <button
                type="button"
                onClick={handleExportProjectJson}
                title="Save project file (.clickcut.json)"
                className="inline-flex min-h-8 items-center gap-1 rounded-lg border border-[#2d3542] bg-[#181c23] px-2.5 text-xs text-[#cbd5e1] hover:text-[#eef2f6]"
              >
                <span className="hidden md:inline">Save Project</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => setShortcutsOpen(true)}
              aria-label="Keyboard shortcuts"
              className="inline-flex min-h-8 min-w-8 items-center justify-center rounded-lg border border-[#2d3542] bg-[#181c23] text-[#9aa7b8] hover:text-[#eef2f6]"
            >
              <Keyboard className="h-3.5 w-3.5" aria-hidden="true" />
            </button>

            <button
              type="button"
              disabled={!anyReady}
              onClick={() => setExportOpen(true)}
              className="inline-flex min-h-8 items-center gap-1.5 rounded-lg bg-[#f59e0b] px-3.5 text-xs font-bold text-[#0b0d10] hover:bg-[#fbbf24] disabled:opacity-40"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Export MP4</span>
            </button>
          </div>
        </header>

        {/* Main NLE Studio Workspace */}
        <main className="grid min-h-0 flex-1 grid-cols-1 gap-3 p-3 lg:grid-cols-[1fr_320px]">
          <div className="flex min-h-0 flex-col gap-3">
            <PreviewStage
              ref={playerRef}
              takes={present.takes}
              activeTake={activeTake}
              trimApplied={present.trimApplied}
              settings={present.settings}
              masterTimeline={masterTimeline}
              currentTime={currentTime}
              onTimeUpdate={setCurrentTime}
              onSelectTake={(id) => {
                dispatch({ type: 'SET_ACTIVE_TAKE', takeId: id });
                setCurrentTime(0);
              }}
            />

            <WaveformEditor
              take={activeTake}
              currentTime={currentTime}
              selectedMarkerId={present.selectedMarkerId}
              trimApplied={present.trimApplied}
              settings={present.settings}
              onSeek={(t) => playerRef.current?.seekTakeTime(t)}
              onSelectMarker={(id) => dispatch({ type: 'SELECT_MARKER', markerId: id })}
              onAddMarker={(takeId, t) => dispatch({ type: 'ADD_MARKER', takeId, time: t })}
              onMoveMarker={(takeId, markerId, t) =>
                dispatch({ type: 'MOVE_MARKER', takeId, markerId, time: t })
              }
              onDeleteMarker={(takeId, markerId) =>
                dispatch({ type: 'DELETE_MARKER', takeId, markerId })
              }
              onResetAutoMarkers={(takeId) =>
                dispatch({ type: 'RESET_AUTO_MARKERS', takeId })
              }
              onToggleSegment={(takeId, segmentId) =>
                dispatch({ type: 'TOGGLE_SEGMENT', takeId, segmentId })
              }
              onChangeSensitivity={(takeId, sens) =>
                dispatch({ type: 'SET_TAKE_SENSITIVITY', takeId, sensitivity: sens })
              }
              onCalibrateSlice={handleCalibrateSlice}
            />

            <MasterTimelineStrip
              takes={present.takes}
              activeTakeId={present.activeTakeId}
              currentTime={currentTime}
              trimApplied={present.trimApplied}
              timeline={masterTimeline}
              onScrubMaster={(takeId, sourceTime) => {
                if (takeId !== present.activeTakeId) {
                  dispatch({ type: 'SET_ACTIVE_TAKE', takeId });
                }
                setTimeout(() => playerRef.current?.seekTakeTime(sourceTime), 0);
              }}
            />
          </div>

          <TakesBin
            takes={present.takes}
            activeTakeId={present.activeTakeId}
            sortMode={present.sortMode}
            settings={present.settings}
            compatibility={compatibility}
            onSelectTake={(id) => {
              dispatch({ type: 'SET_ACTIVE_TAKE', takeId: id });
              setCurrentTime(0);
            }}
            onReorder={(activeId, overId) =>
              dispatch({ type: 'REORDER_TAKES', activeId, overId })
            }
            onChangeSortMode={(sortMode) => dispatch({ type: 'SET_SORT_MODE', sortMode })}
            onRemoveTake={(id) => {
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
        </main>

        {isDraggingFiles && (
          <div className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center bg-[#0b0d10]/85 backdrop-blur-sm">
            <div className="rounded-2xl border-2 border-dashed border-[#f59e0b] bg-[#161a22] px-10 py-8 text-center">
              <p className="m-0 text-base font-bold text-[#eef2f6]">
                Drop recordings (.mp4 / .mkv)
              </p>
              <p className="mt-1 text-xs text-[#9aa7b8]">
                They are copied into this homework folder and processed 100% locally —
                nothing leaves your machine.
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
          folderDelivery={{ onPrepareFile: onPrepareExportFile }}
        />

        <RulesModal
          open={rulesOpen}
          settings={present.settings}
          onClose={() => setRulesOpen(false)}
          onApplySegmentRule={(rule, applyToAll) =>
            dispatch({ type: 'APPLY_SEGMENT_RULE', rule, applyToAllTakes: applyToAll })
          }
          onUpdateSettings={(partial, applyPaddingToAll) =>
            dispatch({ type: 'UPDATE_SETTINGS', settings: partial, applyPaddingToAll })
          }
        />

        <CalibrationModal
          open={calibrationState.open}
          takeName={calibrationState.takeName}
          loading={calibrationState.loading}
          error={calibrationState.error}
          result={calibrationState.result}
          onClose={() =>
            setCalibrationState((prev) => ({ ...prev, open: false }))
          }
          onApply={(applyToAll) => {
            if (calibrationState.result) {
              dispatch({
                type: 'APPLY_CALIBRATION',
                takeId: calibrationState.takeId,
                calibration: calibrationState.result,
                applyToAll,
              });
              announce('Applied clicker calibration and queued rescan.');
            }
            setCalibrationState((prev) => ({ ...prev, open: false }));
          }}
        />

        <ShortcutsModal
          open={shortcutsOpen}
          onClose={() => setShortcutsOpen(false)}
        />
      </div>
    </section>
  );
}
