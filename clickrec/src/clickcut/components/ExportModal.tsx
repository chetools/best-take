import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Copy,
  Download,
  FileCode2,
  HardDrive,
  ShieldCheck,
  Zap,
} from 'lucide-react';
import { computeKeptIntervals, formatTimecode } from '../core/timeline';
import { generateScriptBundle } from '../export/scriptGenerator';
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

interface ExportModalProps {
  open: boolean;
  takes: Take[];
  settings: ProjectSettings;
  onClose: () => void;
  onAnnounce: (msg: string) => void;
  /**
   * Combined-app additions (absent in the standalone): the suggested
   * output name (the folder's next Exports number) and a folder
   * delivery channel. When folderDelivery is present, "Direct to
   * Disk" writes into the open homework folder's Exports subfolder
   * through the prepared handle — the student's finished video lands
   * beside the project, not in a picker-chosen location.
   */
  defaultFilename?: string;
  folderDelivery?: {
    onPrepareFile: (
      filename: string,
    ) => Promise<{ handle: FileSystemFileHandle; filename: string }>;
  };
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
  folderDelivery,
}: ExportModalProps) {
  const workerRef = useRef<Worker | null>(null);
  const hasFilePicker =
    typeof window !== 'undefined' &&
    typeof (window as unknown as { showSaveFilePicker?: unknown }).showSaveFilePicker === 'function';

  const [mode, setMode] = useState<ExportMode>('smart_cut');
  const [qualityPreset, setQualityPreset] = useState<'high' | 'medium'>('high');
  const [outputFilename, setOutputFilename] = useState(
    defaultFilename ?? 'clickcut_export.mp4',
  );
  const [saveStrategy, setSaveStrategy] = useState<'picker' | 'opfs' | 'folder'>(
    folderDelivery ? 'folder' : hasFilePicker ? 'picker' : 'opfs',
  );
  const [folderSavedName, setFolderSavedName] = useState<string | null>(null);

  const [preflightLoading, setPreflightLoading] = useState(false);
  const [preflight, setPreflight] = useState<PreflightResult | null>(null);

  const [exporting, setExporting] = useState(false);
  const [progress, setProgress] = useState<ExportProgress | null>(null);
  const [result, setResult] = useState<ExportResult | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [activeScriptTab, setActiveScriptTab] = useState<'bash' | 'ps1' | 'json'>('bash');
  const [copiedTab, setCopiedTab] = useState<string | null>(null);

  const jobs = useMemo<ExportTakeJob[]>(() => {
    return takes
      .map((t) => ({
        takeId: t.id,
        filename: t.filename,
        file: t.file,
        selectedAudioTrackIndex: t.selectedAudioTrackIndex,
        streamInfo: t.streamInfo,
        intervals: computeKeptIntervals(t, settings),
      }))
      .filter((j) => j.intervals.length > 0);
  }, [takes, settings]);

  const totalKeptDuration = useMemo(() => {
    return jobs.reduce(
      (sum, j) => sum + j.intervals.reduce((s, iv) => s + (iv.end - iv.start), 0),
      0,
    );
  }, [jobs]);

  const scriptBundle = useMemo(() => {
    if (mode !== 'native_script' || takes.length === 0) return null;
    return generateScriptBundle(takes, settings, outputFilename || 'clickcut_export.mp4');
  }, [mode, takes, settings, outputFilename]);

  // Run Pre-Flight check whenever Export modal opens
  useEffect(() => {
    if (!open) return;
    setResult(null);
    setErrorMsg(null);
    setProgress(null);
    setFolderSavedName(null);
    if (defaultFilename) setOutputFilename(defaultFilename);
    if (folderDelivery) setSaveStrategy('folder');

    const readyTakes = takes.filter((t) => t.scanStatus === 'ready');
    if (readyTakes.length === 0) {
      setPreflight(null);
      return;
    }

    const worker = new Worker(new URL('../workers/export.worker.ts', import.meta.url), {
      type: 'module',
    });
    workerRef.current = worker;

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
    worker.addEventListener('message', onMessage);
    worker.postMessage({
      type: 'PREFLIGHT',
      requestId: reqId,
      takes: readyTakes.map((t) => ({
        id: t.id,
        filename: t.filename,
        file: t.file,
        selectedAudioTrackIndex: t.selectedAudioTrackIndex,
        streamInfo: t.streamInfo,
      })),
    } satisfies ExportWorkerRequest);

    return () => {
      worker.removeEventListener('message', onMessage);
      worker.terminate();
      workerRef.current = null;
    };
  }, [open, takes]);

  const handleStartExport = async () => {
    if (jobs.length === 0 || exporting) return;
    if (mode === 'native_script') return;

    setErrorMsg(null);
    setResult(null);

    const safeName = outputFilename.trim().endsWith('.mp4')
      ? outputFilename.trim()
      : `${outputFilename.trim() || 'clickcut_export'}.mp4`;

    let fileHandle: FileSystemFileHandle | undefined;
    let effectiveName = safeName;
    if (saveStrategy === 'folder' && folderDelivery) {
      try {
        const prepared = await folderDelivery.onPrepareFile(safeName);
        fileHandle = prepared.handle;
        effectiveName = prepared.filename;
        setFolderSavedName(prepared.filename);
      } catch (err) {
        setErrorMsg(
          `Could not create the export file in your homework folder: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        return;
      }
    } else if (saveStrategy === 'picker' && hasFilePicker) {
      try {
        const showPicker = (
          window as unknown as {
            showSaveFilePicker: (opts: unknown) => Promise<FileSystemFileHandle>;
          }
        ).showSaveFilePicker;
        fileHandle = await showPicker({
          suggestedName: safeName,
          types: [
            {
              description: 'MP4 Video',
              accept: { 'video/mp4': ['.mp4'] },
            },
          ],
        });
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return;
        }
        // Fall back seamlessly to OPFS stream if picker rejected due to context
        fileHandle = undefined;
      }
    }

    if (!workerRef.current) {
      workerRef.current = new Worker(
        new URL('../workers/export.worker.ts', import.meta.url),
        { type: 'module' },
      );
    }
    const worker = workerRef.current;
    const reqId = crypto.randomUUID();
    setExporting(true);
    setProgress({
      phase: 'preflight',
      progress: 0.01,
      detail: 'Starting export pipeline…',
      copiedFrames: 0,
      reencodedFrames: 0,
    });

    const handleMsg = async (e: MessageEvent<ExportWorkerResponse>) => {
      const msg = e.data;
      if (msg.requestId !== reqId) return;

      if (msg.type === 'EXPORT_PROGRESS') {
        setProgress(msg.progress);
      } else if (msg.type === 'EXPORT_COMPLETE') {
        worker.removeEventListener('message', handleMsg);
        setExporting(false);
        setResult(msg.result);

        if (msg.result.destination === 'opfs_download' && msg.result.opfsFilename) {
          try {
            const root = await navigator.storage.getDirectory();
            const handle = await root.getFileHandle(msg.result.opfsFilename);
            const file = await handle.getFile();
            triggerBlobDownload(file, safeName);
            setTimeout(() => {
              void root.removeEntry(msg.result.opfsFilename!).catch(() => {});
            }, 30_000);
          } catch (dlErr) {
            setErrorMsg(
              `Export succeeded in OPFS, but triggering download failed: ${
                dlErr instanceof Error ? dlErr.message : String(dlErr)
              }`,
            );
          }
        } else if (msg.result.blob) {
          triggerBlobDownload(msg.result.blob, safeName);
        }

        onAnnounce(`Export complete: ${effectiveName} (${formatBytes(msg.result.outputBytes)})`);
      } else if (msg.type === 'EXPORT_ERROR') {
        worker.removeEventListener('message', handleMsg);
        setExporting(false);
        setErrorMsg(msg.error);
      }
    };

    worker.addEventListener('message', handleMsg);
    worker.postMessage({
      type: 'RUN_EXPORT',
      requestId: reqId,
      mode,
      jobs,
      qualityPreset,
      fileHandle,
      useOpfs: !fileHandle,
      outputFilename: effectiveName,
    } satisfies ExportWorkerRequest);
  };

  const handleCancelExport = () => {
    workerRef.current?.postMessage({ type: 'CANCEL_EXPORT' } satisfies ExportWorkerRequest);
  };

  const handleDownloadOpfsAgain = async () => {
    if (!result) return;
    if (result.blob) {
      triggerBlobDownload(result.blob, outputFilename || 'clickcut_export.mp4');
      return;
    }
    if (result.opfsFilename) {
      const root = await navigator.storage.getDirectory();
      const handle = await root.getFileHandle(result.opfsFilename);
      const file = await handle.getFile();
      triggerBlobDownload(file, outputFilename || 'clickcut_export.mp4');
    }
  };

  const handleCopyText = async (key: string, text: string) => {
    await navigator.clipboard.writeText(text);
    setCopiedTab(key);
    setTimeout(() => setCopiedTab(null), 1500);
  };

  return (
    <NativeDialog
      open={open}
      onClose={exporting ? () => {} : onClose}
      allowBackdropDismiss={!exporting}
      title="Export Merged MP4"
      subtitle={`${jobs.length} active takes · ${formatTimecode(totalKeptDuration)} kept duration · Fast Start MP4`}
      maxWidthClass="max-w-3xl"
    >
      <div className="flex flex-col gap-4 text-xs">
        {/* Pre-Flight Compatibility Card */}
        <div className="rounded-lg border border-[#262c36] bg-[#161a22] p-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 font-semibold text-[#eef2f6]">
              <ShieldCheck className="h-4 w-4 text-[#2dd4bf]" aria-hidden="true" />
              <span>Pre-Flight Compatibility & 1-GOP Encoder Check</span>
            </div>
            {preflightLoading && (
              <span className="text-[#9aa7b8]">Probing WebCodecs encoder…</span>
            )}
            {!preflightLoading && preflight && (
              <span
                className={`rounded px-2 py-0.5 text-[11px] font-semibold ${
                  preflight.compatible
                    ? 'bg-[#0f2928] text-[#5eead4]'
                    : 'bg-[#4c0519] text-[#fda4af]'
                }`}
              >
                {preflight.compatible ? 'Smart Cut Ready' : 'Compatibility Mode Recommended'}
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
                    1-GOP encode check passed ({preflight.testedCodecString}). Boundary splice safety via{' '}
                    {preflight.requiresInBandParamSets ? 'in-band avc3/hev1 SPS/PPS' : 'uniform stream copy'} + continuous 48 kHz AAC.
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
                    Switch to Mode B (Compatibility Mode)
                  </button>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Three-Mode Export Selector */}
        <div
          role="radiogroup"
          aria-label="Export mode"
          className="grid gap-2 sm:grid-cols-3"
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
              <span className="font-semibold text-[#eef2f6]">Mode A: Smart Cut</span>
              <Zap className="h-3.5 w-3.5 text-[#f59e0b]" aria-hidden="true" />
            </div>
            <span className="mt-1 text-[11px] text-[#9aa7b8]">
              Re-encodes boundary GOPs only + copies interior OBS video packets with avc3/hev1 splice tags.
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
              <span className="font-semibold text-[#eef2f6]">Mode B: Compatibility</span>
              <ShieldCheck className="h-3.5 w-3.5 text-[#2dd4bf]" aria-hidden="true" />
            </div>
            <span className="mt-1 text-[11px] text-[#9aa7b8]">
              Full hardware WebCodecs re-encode (avc1 + AAC). Best for QuickTime/Safari if Smart Cut glitches.
            </span>
          </button>

          <button
            type="button"
            disabled={exporting}
            role="radio"
            aria-checked={mode === 'native_script'}
            onClick={() => setMode('native_script')}
            className={`flex flex-col items-start rounded-lg border p-3 text-left transition-colors ${
              mode === 'native_script'
                ? 'border-[#f59e0b] bg-[#1e232e]'
                : 'border-[#262c36] bg-[#141820] hover:border-[#374151]'
            }`}
          >
            <div className="flex w-full items-center justify-between gap-2">
              <span className="font-semibold text-[#eef2f6]">Mode C: Native Scripts</span>
              <FileCode2 className="h-3.5 w-3.5 text-[#9aa7b8]" aria-hidden="true" />
            </div>
            <span className="mt-1 text-[11px] text-[#9aa7b8]">
              Downloads cutlist.json + macOS/Linux & Windows scripts for local smartcut or FFmpeg.
            </span>
          </button>
        </div>

        {/* Mode A / Mode B Settings */}
        {mode !== 'native_script' ? (
          <div className="grid gap-3 rounded-lg border border-[#262c36] bg-[#161a22] p-3.5 sm:grid-cols-3">
            <div>
              <label
                htmlFor="export-filename-input"
                className="mb-1 block text-[11px] font-medium text-[#9aa7b8]"
              >
                Output Filename
              </label>
              <input
                id="export-filename-input"
                type="text"
                disabled={exporting}
                value={outputFilename}
                onChange={(e) => setOutputFilename(e.target.value)}
                className="min-h-8 w-full rounded-md border border-[#343d4b] bg-[#101318] px-2.5 text-xs text-[#eef2f6]"
              />
            </div>

            <div>
              <label
                htmlFor="export-quality-select"
                className="mb-1 block text-[11px] font-medium text-[#9aa7b8]"
              >
                Re-encode Quality
              </label>
              <select
                id="export-quality-select"
                disabled={exporting}
                value={qualityPreset}
                onChange={(e) => setQualityPreset(e.target.value as 'high' | 'medium')}
                className="min-h-8 w-full rounded-md border border-[#343d4b] bg-[#101318] px-2.5 text-xs text-[#eef2f6]"
              >
                <option value="high">High (Source-matched bitrate)</option>
                <option value="medium">Medium (Smaller file)</option>
              </select>
            </div>

            <div>
              <label
                htmlFor="export-destination-select"
                className="mb-1 block text-[11px] font-medium text-[#9aa7b8]"
              >
                Disk Streaming Destination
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
                  <option value="folder">Direct to Disk (Homework Folder)</option>
                )}
                {hasFilePicker && !folderDelivery && (
                  <option value="picker">Direct to Disk (Save Picker)</option>
                )}
                <option value="opfs">Browser Download (OPFS Stream)</option>
              </select>
            </div>
          </div>
        ) : (
          scriptBundle && (
            <div className="rounded-lg border border-[#262c36] bg-[#161a22] p-3.5">
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                <div className="flex gap-1 rounded-md border border-[#262c36] bg-[#101318] p-0.5">
                  {(
                    [
                      { id: 'bash', label: 'export_mac_linux.sh' },
                      { id: 'ps1', label: 'export_windows.ps1' },
                      { id: 'json', label: 'cutlist.json' },
                    ] as const
                  ).map((tab) => (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => setActiveScriptTab(tab.id)}
                      className={`rounded px-2.5 py-1 text-[11px] font-medium ${
                        activeScriptTab === tab.id
                          ? 'bg-[#222732] text-[#f59e0b]'
                          : 'text-[#9aa7b8] hover:text-[#eef2f6]'
                      }`}
                    >
                      {tab.label}
                    </button>
                  ))}
                </div>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      const text =
                        activeScriptTab === 'bash'
                          ? scriptBundle.bashScript
                          : activeScriptTab === 'ps1'
                            ? scriptBundle.powershellScript
                            : scriptBundle.cutlistJson;
                      void handleCopyText(activeScriptTab, text);
                    }}
                    className="inline-flex min-h-7 items-center gap-1 rounded border border-[#343d4b] bg-[#181c23] px-2.5 text-[11px] text-[#eef2f6] hover:border-[#f59e0b]/60"
                  >
                    <Copy className="h-3 w-3" aria-hidden="true" />
                    <span>{copiedTab === activeScriptTab ? 'Copied!' : 'Copy'}</span>
                  </button>

                  <button
                    type="button"
                    onClick={() =>
                      triggerBlobDownload(
                        new Blob([scriptBundle.zipBytes as unknown as BlobPart], { type: 'application/zip' }),
                        'clickcut_export_scripts.zip',
                      )
                    }
                    className="inline-flex min-h-7 items-center gap-1 rounded bg-[#f59e0b] px-3 text-[11px] font-semibold text-[#0b0d10] hover:bg-[#fbbf24]"
                  >
                    <Download className="h-3 w-3" aria-hidden="true" />
                    <span>Download Bundle (.zip)</span>
                  </button>
                </div>
              </div>

              <pre className="studio-scroll max-h-52 overflow-auto rounded-md border border-[#262c36] bg-[#0b0d10] p-3 text-[11px] leading-relaxed text-[#cbd5e1]">
                {activeScriptTab === 'bash'
                  ? scriptBundle.bashScript
                  : activeScriptTab === 'ps1'
                    ? scriptBundle.powershellScript
                    : scriptBundle.cutlistJson}
              </pre>
            </div>
          )
        )}

        {/* Export Live Progress */}
        {exporting && progress && (
          <div className="rounded-lg border border-[#262c36] bg-[#161a22] p-3.5">
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <span className="font-medium text-[#eef2f6]">{progress.detail}</span>
              <span className="mono-num font-semibold text-[#2dd4bf]">
                {Math.round(progress.progress * 100)}%
              </span>
            </div>
            <progress value={progress.progress} max={1} className="studio-progress w-full" />
            <div className="mono-num mt-2 flex gap-4 text-[11px] text-[#9aa7b8]">
              <span>Stream-copied frames: {progress.copiedFrames}</span>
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

        {/* Completion Stats */}
        {result && (
          <div className="rounded-lg border border-[#115e59] bg-[#0f2928]/75 p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 font-semibold text-[#5eead4]">
                <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
                <span>Export Complete ({formatBytes(result.outputBytes)})</span>
              </div>
              {(result.blob || result.opfsFilename) && (
                <button
                  type="button"
                  onClick={() => void handleDownloadOpfsAgain()}
                  className="inline-flex min-h-7 items-center gap-1 rounded bg-[#14b8a6] px-2.5 text-[11px] font-semibold text-[#0b0d10] hover:bg-[#2dd4bf]"
                >
                  <Download className="h-3 w-3" aria-hidden="true" />
                  <span>Download MP4</span>
                </button>
              )}
            </div>
            {folderSavedName && (
              <p className="mt-2 text-[11px] font-medium text-[#5eead4]" data-testid="export-folder-saved">
                Saved to your homework folder: Exports/{folderSavedName}
              </p>
            )}
            <div className="mono-num mt-2.5 grid grid-cols-2 gap-2 text-[11px] text-[#cbd5e1] sm:grid-cols-4">
              <div>
                <span className="block text-[#9aa7b8]">Stream Copy Ratio</span>
                <strong>{Math.round(result.copyRatio * 100)}%</strong> ({result.copiedFrames}/
                {result.copiedFrames + result.reencodedFrames})
              </div>
              <div>
                <span className="block text-[#9aa7b8]">Elapsed</span>
                <strong>{(result.elapsedMs / 1000).toFixed(2)}s</strong>
              </div>
              <div>
                <span className="block text-[#9aa7b8]">Video Entry</span>
                <strong>{result.usedAvc3 ? 'avc3 (in-band)' : result.usedHev1 ? 'hev1' : 'avc1'}</strong>
              </div>
              <div>
                <span className="block text-[#9aa7b8]">Audio Encoder</span>
                <strong>{result.usedWasmAac ? 'AAC WASM' : 'Native WebCodecs'}</strong>
              </div>
            </div>
          </div>
        )}

        {/* Footer Actions */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#262c36] pt-3">
          <div className="flex items-center gap-1.5 text-[11px] text-[#9aa7b8]">
            <HardDrive className="h-3.5 w-3.5" aria-hidden="true" />
            <span>100% local · Zero uploads · Fast Start moov</span>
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
                {mode !== 'native_script' && (
                  <button
                    type="button"
                    disabled={jobs.length === 0 || (preflight !== null && !preflight.encoderSupported)}
                    onClick={() => void handleStartExport()}
                    className="inline-flex min-h-9 items-center gap-1.5 rounded-lg bg-[#f59e0b] px-4 text-xs font-semibold text-[#0b0d10] hover:bg-[#fbbf24] disabled:opacity-40"
                  >
                    <Download className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>
                      {mode === 'smart_cut' ? 'Export Smart Cut MP4' : 'Export Compatibility MP4'}
                    </span>
                  </button>
                )}
              </>
            )}
          </div>
        </div>
      </div>
    </NativeDialog>
  );
}
