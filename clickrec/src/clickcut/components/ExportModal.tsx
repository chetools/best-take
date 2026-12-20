import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  HardDrive,
  Lock,
  ShieldCheck,
  Zap,
} from 'lucide-react';
import {
  formatHomeworkExportName,
  formatMainOnlyExportName,
  nextExportNumber,
  sanitizeExportBaseName,
} from '../../combined/lifecycle';
import { computeKeptIntervals, formatTimecode } from '../core/timeline';
import {
  ExportMode,
  ExportProgress,
  ExportResult,
  PreflightResult,
  ProjectSettings,
  Take,
} from '../types/project';
import type {
  ExportTakeJob,
  ExportWorkerRequest,
  ExportWorkerResponse,
} from '../workers/export.worker';
import { NativeDialog } from './NativeDialog';

export interface ExportModalProps {
  open: boolean;
  takes: Take[];
  settings: ProjectSettings;
  onClose: () => void;
  onAnnounce: (msg: string) => void;
  defaultFilename?: string;
  defaultBaseName?: string;
  existingExportNames?: string[];
  folderDelivery?: {
    onPrepareFile?: (
      filename: string,
    ) => Promise<{ handle: FileSystemFileHandle; filename: string }>;
    onPrepareDualFiles?: (
      baseName: string,
      includeMainOnly: boolean,
    ) => Promise<{
      exportNumber: number;
      homework: { handle: FileSystemFileHandle; filename: string };
      mainOnly?: { handle: FileSystemFileHandle; filename: string };
    }>;
  };
}

interface CompletedExportItem {
  filename: string;
  variant: 'homework' | 'main_only';
  result: ExportResult;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 15_000);
}

export function ExportModal({
  open,
  takes,
  settings,
  onClose,
  onAnnounce,
  defaultFilename,
  defaultBaseName,
  existingExportNames = [],
  folderDelivery,
}: ExportModalProps) {
  const preflightWorkerRef = useRef<Worker | null>(null);
  const exportWorkerRef = useRef<Worker | null>(null);
  const exportingRef = useRef(false);
  const wasOpenRef = useRef(false);
  const cancelForceRejectRef = useRef<(() => void) | null>(null);
  const cancelFallbackTimerRef = useRef<number | null>(null);
  const hasFilePicker =
    typeof window !== 'undefined' &&
    typeof (window as unknown as { showSaveFilePicker?: unknown }).showSaveFilePicker === 'function';
  const hasFolderDelivery = Boolean(folderDelivery);

  const initialBase = useMemo(
    () =>
      sanitizeExportBaseName(
        defaultBaseName ?? defaultFilename ?? 'Homework',
        'Homework',
      ),
    [defaultBaseName, defaultFilename],
  );

  const [mode, setMode] = useState<ExportMode>('smart_cut');
  const [qualityPreset, setQualityPreset] = useState<'high' | 'medium'>('high');
  const [baseName, setBaseName] = useState(initialBase);
  const [alsoExportMainOnly, setAlsoExportMainOnly] = useState(false);
  const [saveStrategy, setSaveStrategy] = useState<'picker' | 'opfs' | 'folder'>(
    hasFolderDelivery ? 'folder' : hasFilePicker ? 'picker' : 'opfs',
  );

  const [preflightLoading, setPreflightLoading] = useState(false);
  const [preflight, setPreflight] = useState<PreflightResult | null>(null);

  const [exporting, setExporting] = useState(false);
  const [activeExportNumber, setActiveExportNumber] = useState<number | null>(null);
  const [passLabel, setPassLabel] = useState<string | null>(null);
  const [progress, setProgress] = useState<ExportProgress | null>(null);
  const [completedItems, setCompletedItems] = useState<CompletedExportItem[]>([]);
  const [savedFolderNames, setSavedFolderNames] = useState<string[]>([]);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const keptTakes = useMemo(
    () => takes.filter((t) => computeKeptIntervals(t, settings).length > 0),
    [takes, settings],
  );

  const totalKeptDuration = useMemo(() => {
    return keptTakes.reduce(
      (sum, t) =>
        sum +
        computeKeptIntervals(t, settings).reduce((s, iv) => s + (iv.end - iv.start), 0),
      0,
    );
  }, [keptTakes, settings]);

  const keptVideoTakes = useMemo(
    () => keptTakes.filter((t) => t.kind !== 'image'),
    [keptTakes],
  );

  const missingCleanTakes = useMemo(
    () =>
      keptVideoTakes.filter(
        (t) =>
          t.cleanMainStatus !== 'closed' &&
          t.cleanMainStatus !== 'same-as-primary',
      ),
    [keptVideoTakes],
  );

  const hasAnyPipTake = useMemo(
    () => keptVideoTakes.some((t) => t.cleanMainStatus === 'closed'),
    [keptVideoTakes],
  );

  const canExportMainOnly =
    keptVideoTakes.length > 0 &&
    missingCleanTakes.length === 0 &&
    hasAnyPipTake;

  useEffect(() => {
    if (!canExportMainOnly && alsoExportMainOnly) {
      setAlsoExportMainOnly(false);
    }
  }, [canExportMainOnly, alsoExportMainOnly]);

  const safeBase = sanitizeExportBaseName(baseName, initialBase);
  const exportNumber = nextExportNumber(existingExportNames, safeBase);
  const displayedExportNumber = activeExportNumber ?? exportNumber;
  const previewHomeworkName = formatHomeworkExportName(safeBase, displayedExportNumber);
  const previewMainOnlyName = formatMainOnlyExportName(safeBase, displayedExportNumber);

  // Reset UI state strictly on modal open/close transitions so parent re-renders
  // (e.g. refreshing existingExportNames during export) never interrupt an active run.
  useEffect(() => {
    if (open && !wasOpenRef.current) {
      setCompletedItems([]);
      setSavedFolderNames([]);
      setErrorMsg(null);
      setProgress(null);
      setPassLabel(null);
      setActiveExportNumber(null);
      setBaseName(initialBase);
      setSaveStrategy(
        hasFolderDelivery ? 'folder' : hasFilePicker ? 'picker' : 'opfs',
      );
    } else if (!open && wasOpenRef.current) {
      if (cancelFallbackTimerRef.current !== null) {
        window.clearTimeout(cancelFallbackTimerRef.current);
        cancelFallbackTimerRef.current = null;
      }
      preflightWorkerRef.current?.terminate();
      preflightWorkerRef.current = null;
      exportWorkerRef.current?.terminate();
      exportWorkerRef.current = null;
      exportingRef.current = false;
      setExporting(false);
      setActiveExportNumber(null);
    }
    wasOpenRef.current = open;
  }, [open, initialBase, hasFolderDelivery, hasFilePicker]);

  // Run Pre-Flight check on a dedicated worker whenever modal opens or takes change while idle
  useEffect(() => {
    if (!open || exportingRef.current) return;

    const readyTakes = takes.filter((t) => t.scanStatus === 'ready');
    if (readyTakes.length === 0) {
      setPreflight(null);
      setPreflightLoading(false);
      return;
    }

    preflightWorkerRef.current?.terminate();
    const worker = new Worker(new URL('../workers/export.worker.ts', import.meta.url), {
      type: 'module',
    });
    preflightWorkerRef.current = worker;

    const reqId = crypto.randomUUID();
    setPreflightLoading(true);

    const onMessage = (e: MessageEvent<ExportWorkerResponse>) => {
      const msg = e.data;
      if (msg.type === 'PREFLIGHT_RESULT' && msg.requestId === reqId) {
        setPreflight(msg.result);
        setPreflightLoading(false);
        if (!msg.result.compatible) {
          setMode(msg.result.recommendedMode);
        }
      }
    };
    const onError = () => {
      setPreflightLoading(false);
    };
    worker.addEventListener('message', onMessage);
    worker.addEventListener('error', onError);
    worker.postMessage({
      type: 'PREFLIGHT',
      requestId: reqId,
      takes: readyTakes.map((t) => ({
        id: t.id,
        filename: t.filename,
        file: t.file,
        kind: t.kind,
        selectedAudioTrackIndex: t.selectedAudioTrackIndex,
        streamInfo: t.streamInfo,
      })),
    } satisfies ExportWorkerRequest);

    return () => {
      worker.removeEventListener('message', onMessage);
      worker.removeEventListener('error', onError);
      worker.terminate();
      if (preflightWorkerRef.current === worker) {
        preflightWorkerRef.current = null;
      }
    };
  }, [open, takes]);

  // Ensure both workers are terminated on component unmount
  useEffect(() => {
    return () => {
      if (cancelFallbackTimerRef.current !== null) {
        window.clearTimeout(cancelFallbackTimerRef.current);
        cancelFallbackTimerRef.current = null;
      }
      preflightWorkerRef.current?.terminate();
      preflightWorkerRef.current = null;
      exportWorkerRef.current?.terminate();
      exportWorkerRef.current = null;
    };
  }, []);

  const buildJobsForVariant = (variant: 'homework' | 'main_only'): ExportTakeJob[] => {
    return takes
      .map((t): ExportTakeJob => {
        const intervals = computeKeptIntervals(t, settings);
        if (t.kind === 'image') {
          return {
            takeId: t.id,
            filename: t.filename,
            file: t.file,
            kind: 'image',
            selectedAudioTrackIndex: t.selectedAudioTrackIndex,
            streamInfo: t.streamInfo,
            intervals,
            imageFile: t.file,
            durationSec: t.duration,
            imageTransform: t.imageTransform,
            naturalWidth: t.naturalWidth,
            naturalHeight: t.naturalHeight,
          };
        }
        const useCleanMain =
          variant === 'main_only' &&
          t.cleanMainStatus === 'closed' &&
          Boolean(t.cleanMainFile);
        return {
          takeId: t.id,
          filename: t.filename,
          file: useCleanMain ? t.cleanMainFile! : t.file,
          ...(useCleanMain ? { audioFile: t.file } : {}),
          kind: 'video',
          selectedAudioTrackIndex: t.selectedAudioTrackIndex,
          streamInfo: t.streamInfo,
          intervals,
          overlays: t.overlays,
          pipHistory: t.pipHistory,
          preservePipOnTop: variant === 'homework',
        };
      })
      .filter((j) => j.intervals.length > 0);
  };

  const runSinglePass = (
    worker: Worker,
    passJobs: ExportTakeJob[],
    outputFilename: string,
    fileHandle: FileSystemFileHandle | undefined,
  ): Promise<ExportResult> => {
    const reqId = crypto.randomUUID();
    return new Promise<ExportResult>((resolve, reject) => {
      const cleanup = () => {
        worker.removeEventListener('message', onMsg);
        worker.removeEventListener('error', onErr);
        worker.removeEventListener('messageerror', onMsgErr);
        if (cancelForceRejectRef.current === forceCancel) {
          cancelForceRejectRef.current = null;
        }
      };
      const forceCancel = () => {
        cleanup();
        reject(new Error('Export canceled by user.'));
      };
      const onMsg = (e: MessageEvent<ExportWorkerResponse>) => {
        const msg = e.data;
        if (msg.requestId !== reqId) return;
        if (msg.type === 'EXPORT_PROGRESS') {
          setProgress(msg.progress);
        } else if (msg.type === 'EXPORT_COMPLETE') {
          cleanup();
          resolve(msg.result);
        } else if (msg.type === 'EXPORT_ERROR') {
          cleanup();
          reject(new Error(msg.error));
        }
      };
      const onErr = (err: ErrorEvent) => {
        cleanup();
        reject(new Error(err.message || 'Export worker failed unexpectedly.'));
      };
      const onMsgErr = () => {
        cleanup();
        reject(new Error('Export worker could not serialize its message payload.'));
      };
      cancelForceRejectRef.current = forceCancel;
      worker.addEventListener('message', onMsg);
      worker.addEventListener('error', onErr);
      worker.addEventListener('messageerror', onMsgErr);
      worker.postMessage({
        type: 'RUN_EXPORT',
        requestId: reqId,
        mode,
        jobs: passJobs,
        qualityPreset,
        fileHandle,
        useOpfs: !fileHandle,
        outputFilename,
      } satisfies ExportWorkerRequest);
    });
  };

  const triggerDownloadForResult = async (res: ExportResult, filename: string) => {
    if (res.destination === 'opfs_download' && res.opfsFilename) {
      const root = await navigator.storage.getDirectory();
      const handle = await root.getFileHandle(res.opfsFilename);
      const file = await handle.getFile();
      triggerBlobDownload(file, filename);
      setTimeout(() => {
        void root.removeEntry(res.opfsFilename!).catch(() => {});
      }, 30_000);
    } else if (res.blob) {
      triggerBlobDownload(res.blob, filename);
    }
  };

  const handleStartExport = async () => {
    if (keptTakes.length === 0 || exportingRef.current) return;

    setErrorMsg(null);
    setCompletedItems([]);
    setSavedFolderNames([]);

    const wantMainOnly = Boolean(alsoExportMainOnly && canExportMainOnly);
    let hwName = previewHomeworkName;
    let mainName = previewMainOnlyName;
    let hwHandle: FileSystemFileHandle | undefined;
    let mainHandle: FileSystemFileHandle | undefined;

    if (saveStrategy === 'picker' && hasFilePicker) {
      try {
        const showPicker = (
          window as unknown as {
            showSaveFilePicker: (opts: unknown) => Promise<FileSystemFileHandle>;
          }
        ).showSaveFilePicker;
        hwHandle = await showPicker({
          suggestedName: hwName,
          types: [{ description: 'MP4 Video', accept: { 'video/mp4': ['.mp4'] } }],
        });
        if (wantMainOnly) {
          try {
            mainHandle = await showPicker({
              suggestedName: mainName,
              types: [{ description: 'MP4 Video', accept: { 'video/mp4': ['.mp4'] } }],
            });
          } catch (err2) {
            if (err2 instanceof DOMException && err2.name === 'AbortError') {
              return;
            }
            mainHandle = undefined;
          }
        }
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return;
        }
        hwHandle = undefined;
      }
    }

    exportingRef.current = true;
    setExporting(true);
    setActiveExportNumber(exportNumber);
    setProgress({
      phase: 'preflight',
      progress: 0.01,
      detail:
        saveStrategy === 'folder' && folderDelivery
          ? 'Preparing export files…'
          : 'Starting export pipeline…',
      copiedFrames: 0,
      reencodedFrames: 0,
    });

    const finished: CompletedExportItem[] = [];
    const folderNames: string[] = [];

    try {
      if (saveStrategy === 'folder' && folderDelivery) {
        if (folderDelivery.onPrepareDualFiles) {
          const prepped = await folderDelivery.onPrepareDualFiles(safeBase, wantMainOnly);
          setActiveExportNumber(prepped.exportNumber);
          hwHandle = prepped.homework.handle;
          hwName = prepped.homework.filename;
          if (wantMainOnly && prepped.mainOnly) {
            mainHandle = prepped.mainOnly.handle;
            mainName = prepped.mainOnly.filename;
          }
        } else if (folderDelivery.onPrepareFile) {
          const p1 = await folderDelivery.onPrepareFile(hwName);
          hwHandle = p1.handle;
          hwName = p1.filename;
          if (wantMainOnly) {
            const p2 = await folderDelivery.onPrepareFile(mainName);
            mainHandle = p2.handle;
            mainName = p2.filename;
          }
        }
      }

      exportWorkerRef.current?.terminate();
      const worker = new Worker(
        new URL('../workers/export.worker.ts', import.meta.url),
        { type: 'module' },
      );
      exportWorkerRef.current = worker;

      setPassLabel(
        wantMainOnly
          ? 'Exporting 1 of 2: Homework Submission (with PiP)…'
          : 'Exporting Homework Submission (with PiP)…',
      );
      const hwJobs = buildJobsForVariant('homework');
      const hwRes = await runSinglePass(worker, hwJobs, hwName, hwHandle);
      await triggerDownloadForResult(hwRes, hwName);
      finished.push({ filename: hwName, variant: 'homework', result: hwRes });
      if (hwHandle) folderNames.push(hwName);

      if (wantMainOnly) {
        setPassLabel('Exporting 2 of 2: Main Screen Only (NO PiP — do not submit)…');
        setProgress({
          phase: 'preflight',
          progress: 0.02,
          detail: 'Preparing clean main-screen export…',
          copiedFrames: 0,
          reencodedFrames: 0,
        });
        const mainJobs = buildJobsForVariant('main_only');
        const mainRes = await runSinglePass(worker, mainJobs, mainName, mainHandle);
        if (!mainHandle) {
          await new Promise((r) => setTimeout(r, 450));
        }
        await triggerDownloadForResult(mainRes, mainName);
        finished.push({ filename: mainName, variant: 'main_only', result: mainRes });
        if (mainHandle) folderNames.push(mainName);
      }

      setCompletedItems(finished);
      setSavedFolderNames(folderNames);
      onAnnounce(
        wantMainOnly
          ? `Exported 2 MP4 files: ${hwName} and ${mainName}`
          : `Export complete: ${hwName} (${formatBytes(hwRes.outputBytes)})`,
      );
    } catch (err) {
      if (finished.length > 0) {
        setCompletedItems(finished);
        setSavedFolderNames(folderNames);
      }
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      if (cancelFallbackTimerRef.current !== null) {
        window.clearTimeout(cancelFallbackTimerRef.current);
        cancelFallbackTimerRef.current = null;
      }
      exportWorkerRef.current?.terminate();
      exportWorkerRef.current = null;
      exportingRef.current = false;
      setExporting(false);
      setPassLabel(null);
      setActiveExportNumber(null);
    }
  };

  const handleCancelExport = () => {
    const worker = exportWorkerRef.current;
    if (!worker) {
      cancelForceRejectRef.current?.();
      return;
    }
    worker.postMessage({ type: 'CANCEL_EXPORT' } satisfies ExportWorkerRequest);
    if (cancelFallbackTimerRef.current !== null) {
      window.clearTimeout(cancelFallbackTimerRef.current);
    }
    cancelFallbackTimerRef.current = window.setTimeout(() => {
      cancelFallbackTimerRef.current = null;
      if (exportWorkerRef.current === worker) {
        worker.terminate();
        exportWorkerRef.current = null;
        cancelForceRejectRef.current?.();
      }
    }, 1500);
  };

  const handleDownloadItem = async (item: CompletedExportItem) => {
    await triggerDownloadForResult(item.result, item.filename);
  };

  return (
    <NativeDialog
      open={open}
      onClose={exporting ? () => {} : onClose}
      allowBackdropDismiss={!exporting}
      title="Export Finished Video"
      subtitle={`${keptTakes.length} items, ${formatTimecode(totalKeptDuration)} total length`}
      maxWidthClass="max-w-3xl"
    >
      <div className="flex flex-col gap-4 text-xs">
        {/* Export Compatibility Check */}
        <div className="rounded-lg border border-[#262c36] bg-[#161a22] p-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 font-semibold text-[#eef2f6]">
              <ShieldCheck className="h-4 w-4 text-[#2dd4bf]" aria-hidden="true" />
              <span>Export compatibility check</span>
            </div>
            {preflightLoading && (
              <span className="text-[#9aa7b8]">Checking browser video encoder…</span>
            )}
            {!preflightLoading && preflight && (
              <span
                className={`rounded px-2 py-0.5 text-[11px] font-semibold ${
                  preflight.compatible
                    ? 'bg-[#0f2928] text-[#5eead4]'
                    : 'bg-[#4c0519] text-[#fda4af]'
                }`}
              >
                {preflight.compatible ? 'Fast export ready' : 'Compatibility export recommended'}
              </span>
            )}
          </div>

          {!preflightLoading && preflight && (
            <div className="mt-2.5 flex flex-col gap-1.5 text-[11px]">
              {preflight.reasons.map((r, i) => (
                <div key={i} className="flex items-start gap-1.5 text-[#fda4af]">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>{r}</span>
                </div>
              ))}
              {preflight.warnings.map((w, i) => (
                <div key={i} className="flex items-start gap-1.5 text-[#fcd34d]">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>{w}</span>
                </div>
              ))}
              {preflight.reasons.length === 0 && preflight.warnings.length === 0 && (
                <div className="flex items-center gap-1.5 text-[#2dd4bf]">
                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>
                    Browser encoder passed ({preflight.testedCodecString}). Only cut boundaries and image overlays are re-encoded; audio stitches continuously at 48 kHz AAC.
                  </span>
                </div>
              )}

              {!preflight.compatible && preflight.encoderSupported && mode === 'smart_cut' && (
                <div className="mt-1">
                  <button
                    type="button"
                    onClick={() => setMode('compatibility')}
                    className="min-h-7 rounded border border-[#f59e0b]/70 bg-[#78350f]/40 px-2.5 font-semibold text-[#fef3c7] hover:bg-[#78350f]/70"
                  >
                    Switch to Compatibility export
                  </button>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Two-Mode Export Selector */}
        <div
          role="radiogroup"
          aria-label="Export mode"
          className="grid gap-2 sm:grid-cols-2"
        >
          <button
            type="button"
            disabled={exporting}
            role="radio"
            aria-checked={mode === 'smart_cut'}
            onClick={() => setMode('smart_cut')}
            className={`flex flex-col items-start rounded-lg border p-3 text-left transition-colors ${
              mode === 'smart_cut'
                ? 'border-[#f59e0b] bg-[#1e232e]'
                : 'border-[#262c36] bg-[#141820] hover:border-[#374151]'
            }`}
          >
            <div className="flex w-full items-center justify-between gap-2">
              <span className="font-semibold text-[#eef2f6]">Smart Cut (Fast)</span>
              <Zap className="h-3.5 w-3.5 text-[#f59e0b]" aria-hidden="true" />
            </div>
            <span className="mt-1 text-[11px] text-[#9aa7b8]">
              Stream-copies untouched spans and re-encodes only near cuts, slides, and overlays.
            </span>
          </button>

          <button
            type="button"
            disabled={exporting}
            role="radio"
            aria-checked={mode === 'compatibility'}
            onClick={() => setMode('compatibility')}
            className={`flex flex-col items-start rounded-lg border p-3 text-left transition-colors ${
              mode === 'compatibility'
                ? 'border-[#f59e0b] bg-[#1e232e]'
                : 'border-[#262c36] bg-[#141820] hover:border-[#374151]'
            }`}
          >
            <div className="flex w-full items-center justify-between gap-2">
              <span className="font-semibold text-[#eef2f6]">Compatibility</span>
              <ShieldCheck className="h-3.5 w-3.5 text-[#2dd4bf]" aria-hidden="true" />
            </div>
            <span className="mt-1 text-[11px] text-[#9aa7b8]">
              Re-encodes the entire video into standard H.264 MP4 for maximum player compatibility.
            </span>
          </button>
        </div>

        {/* Export Versions (Homework Submission Always-On + Optional Main Screen Only) */}
        <div className="rounded-lg border border-[#262c36] bg-[#161a22] p-3.5">
          <div className="mb-2 flex items-center justify-between gap-2">
            <span className="font-semibold text-[#eef2f6]">Export versions</span>
            <span className="text-[11px] text-[#9aa7b8]">
              Both filenames lock to export #{displayedExportNumber}
            </span>
          </div>

          <div className="flex flex-col gap-2">
            {/* Locked Homework Submission Version */}
            <div className="flex min-h-11 items-start gap-3 rounded-lg border border-[#f59e0b]/45 bg-[#1b202b] px-3 py-2">
              <input
                id="export-pip-required-checkbox"
                type="checkbox"
                checked
                disabled
                aria-label="With Picture-in-Picture (required for homework submission)"
                className="mt-1 h-4 w-4 shrink-0 accent-[#f59e0b]"
              />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <label
                    htmlFor="export-pip-required-checkbox"
                    className="font-semibold text-[#eef2f6]"
                  >
                    With Picture-in-Picture (Required)
                  </label>
                  <span className="inline-flex items-center gap-1 rounded bg-[#f59e0b] px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide text-[#0b0d10]">
                    <Lock className="h-2.5 w-2.5" aria-hidden="true" />
                    Submit for Homework
                  </span>
                </div>
                <p
                  data-testid="export-homework-filename-preview"
                  className="mono-num mt-0.5 break-words text-[11px] leading-snug text-[#fde68a]"
                >
                  {previewHomeworkName}
                </p>
              </div>
            </div>

            {/* Optional Clean Main-Screen Only Version */}
            <label
              htmlFor="export-main-only-checkbox"
              className={`flex min-h-11 items-start gap-3 rounded-lg border px-3 py-2 transition-colors ${
                canExportMainOnly
                  ? 'cursor-pointer border-[#2d3542] bg-[#12161e] hover:border-[#3b4556]'
                  : 'cursor-not-allowed border-[#232934] bg-[#101319]/70 opacity-75'
              }`}
            >
              <input
                id="export-main-only-checkbox"
                data-testid="export-main-only-checkbox"
                type="checkbox"
                disabled={exporting || !canExportMainOnly}
                checked={alsoExportMainOnly && canExportMainOnly}
                onChange={(e) => setAlsoExportMainOnly(e.target.checked)}
                className="mt-1 h-4 w-4 shrink-0 accent-[#f59e0b] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#f59e0b]"
              />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-[#eef2f6]">
                    Also export main screen only (no PiP — do not submit)
                  </span>
                  <span className="rounded bg-[#272e3a] px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-[#cbd5e1]">
                    Personal Copy Only
                  </span>
                </div>
                {canExportMainOnly ? (
                  <p
                    data-testid="export-mainonly-filename-preview"
                    className="mono-num mt-0.5 break-words text-[11px] leading-snug text-[#9aa7b8]"
                  >
                    {previewMainOnlyName}
                  </p>
                ) : (
                  <p
                    data-testid="export-mainonly-disabled-reason"
                    className="mt-0.5 text-[11px] text-[#f59e0b]"
                  >
                    {missingCleanTakes.length > 0
                      ? `Unavailable because ${missingCleanTakes.map((t) => t.filename).join(', ')} ${missingCleanTakes.length === 1 ? 'was' : 'were'} recorded earlier or imported without a clean main-screen track.`
                      : keptVideoTakes.length === 0
                        ? 'Add at least one picture-in-picture video recording to export a separate main-screen copy.'
                        : 'Unavailable because none of the kept recordings used a second picture-in-picture camera.'}
                  </p>
                )}
              </div>
            </label>
          </div>
        </div>

        {/* Naming, Quality & Save Location */}
        <div className="grid gap-3 rounded-lg border border-[#262c36] bg-[#161a22] p-3.5 sm:grid-cols-3 sm:items-end">
          <div>
            <label
              htmlFor="export-base-name-input"
              className="mb-1 block text-[11px] font-medium text-[#9aa7b8]"
            >
              Base title (prefix locked with submission label)
            </label>
            <input
              id="export-base-name-input"
              data-testid="export-base-name-input"
              type="text"
              disabled={exporting}
              value={baseName}
              onChange={(e) => setBaseName(e.target.value)}
              placeholder={initialBase}
              className="min-h-8 w-full rounded-md border border-[#343d4b] bg-[#101318] px-2.5 text-xs text-[#eef2f6]"
            />
          </div>

          <div>
            <label
              htmlFor="export-quality-select"
              className="mb-1 block text-[11px] font-medium text-[#9aa7b8]"
            >
              Quality
            </label>
            <select
              id="export-quality-select"
              disabled={exporting}
              value={qualityPreset}
              onChange={(e) => setQualityPreset(e.target.value as 'high' | 'medium')}
              className="min-h-8 w-full rounded-md border border-[#343d4b] bg-[#101318] px-2.5 text-xs text-[#eef2f6]"
            >
              <option value="high">High (matches camera bitrate)</option>
              <option value="medium">Compact (smaller file)</option>
            </select>
          </div>

          <div>
            <label
              htmlFor="export-destination-select"
              className="mb-1 block text-[11px] font-medium text-[#9aa7b8]"
            >
              Save to
            </label>
            <select
              id="export-destination-select"
              disabled={exporting}
              value={saveStrategy}
              onChange={(e) =>
                setSaveStrategy(e.target.value as 'picker' | 'opfs' | 'folder')
              }
              className="min-h-8 w-full rounded-md border border-[#343d4b] bg-[#101318] px-2.5 text-xs text-[#eef2f6]"
            >
              {folderDelivery && (
                <option value="folder">Homework folder (Exports)</option>
              )}
              {hasFilePicker && !folderDelivery && (
                <option value="picker">Choose save location</option>
              )}
              <option value="opfs">Browser download</option>
            </select>
          </div>
        </div>

        {/* Export Live Progress */}
        {exporting && progress && (
          <div className="rounded-lg border border-[#262c36] bg-[#161a22] p-3.5">
            {passLabel && (
              <p className="mb-1 text-[11px] font-semibold text-[#fbbf24]">{passLabel}</p>
            )}
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <span className="font-medium text-[#eef2f6]">{progress.detail}</span>
              <span className="mono-num font-semibold text-[#2dd4bf]">
                {Math.round(progress.progress * 100)}%
              </span>
            </div>
            <progress value={progress.progress} max={1} className="studio-progress w-full" />
            <div className="mono-num mt-2 flex gap-4 text-[11px] text-[#9aa7b8]">
              <span>Copied frames: {progress.copiedFrames}</span>
              <span>Re-encoded frames: {progress.reencodedFrames}</span>
            </div>
          </div>
        )}

        {/* Export Error */}
        {errorMsg && (
          <div className="rounded-lg border border-[#881337] bg-[#4c0519]/70 p-3 text-xs text-[#fecdd3]">
            {errorMsg}
          </div>
        )}

        {/* Completion Cards */}
        {completedItems.length > 0 && (
          <div className="flex flex-col gap-2">
            {completedItems.map((item) => (
              <div
                key={item.filename}
                data-testid={
                  item.variant === 'homework'
                    ? 'export-result-homework'
                    : 'export-result-mainonly'
                }
                className={`rounded-lg border p-3.5 ${
                  item.variant === 'homework'
                    ? 'border-[#115e59] bg-[#0f2928]/75'
                    : 'border-[#334155] bg-[#151b26]/90'
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <CheckCircle2
                      className={`h-4 w-4 ${
                        item.variant === 'homework' ? 'text-[#5eead4]' : 'text-[#94a3b8]'
                      }`}
                      aria-hidden="true"
                    />
                    <span className="font-semibold text-[#eef2f6]">
                      {item.filename} ({formatBytes(item.result.outputBytes)})
                    </span>
                    <span
                      className={`rounded px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide ${
                        item.variant === 'homework'
                          ? 'bg-[#f59e0b] text-[#0b0d10]'
                          : 'bg-[#334155] text-[#e2e8f0]'
                      }`}
                    >
                      {item.variant === 'homework'
                        ? 'SUBMIT THIS FILE FOR HOMEWORK'
                        : 'DO NOT SUBMIT FOR HOMEWORK'}
                    </span>
                  </div>
                  {(item.result.blob || item.result.opfsFilename) && (
                    <button
                      type="button"
                      onClick={() => void handleDownloadItem(item)}
                      className="inline-flex min-h-7 items-center gap-1 rounded bg-[#14b8a6] px-2.5 text-[11px] font-semibold text-[#0b0d10] hover:bg-[#2dd4bf]"
                    >
                      <Download className="h-3 w-3" aria-hidden="true" />
                      <span>Download MP4</span>
                    </button>
                  )}
                </div>

                {savedFolderNames.includes(item.filename) && (
                  <p
                    className="mt-1.5 text-[11px] font-medium text-[#5eead4]"
                    data-testid="export-folder-saved"
                  >
                    Saved to homework folder: Exports/{item.filename}
                  </p>
                )}

                <div className="mono-num mt-2 grid grid-cols-2 gap-2 text-[11px] text-[#cbd5e1] sm:grid-cols-4">
                  <div>
                    <span className="block text-[#9aa7b8]">Copied Frames</span>
                    <strong>{Math.round(item.result.copyRatio * 100)}%</strong> (
                    {item.result.copiedFrames}/
                    {item.result.copiedFrames + item.result.reencodedFrames})
                  </div>
                  <div>
                    <span className="block text-[#9aa7b8]">Time</span>
                    <strong>{(item.result.elapsedMs / 1000).toFixed(2)}s</strong>
                  </div>
                  <div>
                    <span className="block text-[#9aa7b8]">Format</span>
                    <strong>
                      {item.result.usedAvc3
                        ? 'avc3'
                        : item.result.usedHev1
                          ? 'hev1'
                          : 'avc1'}
                    </strong>
                  </div>
                  <div>
                    <span className="block text-[#9aa7b8]">Audio Encoder</span>
                    <strong>
                      {item.result.usedWasmAac ? 'AAC (WASM)' : 'Hardware AAC'}
                    </strong>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}

        {/* Footer Actions */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#262c36] pt-3">
          <div className="flex items-center gap-1.5 text-[11px] text-[#9aa7b8]">
            <HardDrive className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Processed locally in Chrome</span>
          </div>

          <div className="flex items-center gap-2">
            {exporting ? (
              <button
                type="button"
                onClick={handleCancelExport}
                className="min-h-9 rounded-lg border border-[#881337] bg-[#4c0519] px-4 text-xs font-semibold text-[#fecdd3] hover:bg-[#881337]"
              >
                Cancel Export
              </button>
            ) : (
              <>
                <button
                  type="button"
                  onClick={onClose}
                  className="min-h-9 rounded-lg border border-[#343d4b] bg-[#181c23] px-4 text-xs font-medium text-[#cbd5e1] hover:text-[#eef2f6]"
                >
                  Close
                </button>
                <button
                  type="button"
                  data-testid="export-start-btn"
                  disabled={
                    keptTakes.length === 0 ||
                    (preflight !== null && !preflight.encoderSupported)
                  }
                  onClick={() => void handleStartExport()}
                  className="inline-flex min-h-9 items-center gap-1.5 rounded-lg bg-[#f59e0b] px-4 text-xs font-semibold text-[#0b0d10] hover:bg-[#fbbf24] disabled:opacity-40"
                >
                  <Download className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>
                    {alsoExportMainOnly && canExportMainOnly
                      ? mode === 'smart_cut'
                        ? 'Export Both MP4s (Fast)'
                        : 'Export Both MP4s (Compatibility)'
                      : mode === 'smart_cut'
                        ? 'Export Homework MP4 (Fast)'
                        : 'Export Homework MP4 (Compatibility)'}
                  </span>
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </NativeDialog>
  );
}
