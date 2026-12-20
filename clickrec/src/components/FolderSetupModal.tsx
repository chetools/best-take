import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Folder, FolderOpen, FolderPlus, RefreshCw } from 'lucide-react';
import { NativeDialog } from './NativeDialog';
import { sanitizeHomeworkFolderName } from '../storage/workspaceFolders';

export interface FolderSetupModalProps {
  open: boolean;
  onClose: () => void;
  workspaceName: string | null;
  workspacePending: boolean;
  subfolders: string[];
  activeFolderName: string | null;
  error: string | null;
  busy: boolean;
  onSelectWorkspace: () => Promise<void>;
  onReconnectWorkspace: () => Promise<void>;
  onOpenStandaloneFolder: () => Promise<void>;
  onCreateHomework: (name: string) => Promise<void>;
  onOpenSubfolder: (name: string) => Promise<void>;
}

export function FolderSetupModal({
  open,
  onClose,
  workspaceName,
  workspacePending,
  subfolders,
  activeFolderName,
  error,
  busy,
  onSelectWorkspace,
  onReconnectWorkspace,
  onOpenStandaloneFolder,
  onCreateHomework,
  onOpenSubfolder,
}: FolderSetupModalProps) {
  const [newName, setNewName] = useState('');
  const [nameError, setNameError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) {
      setNewName('');
      setNameError(null);
      return;
    }
    if (workspaceName && !workspacePending) {
      const id = window.setTimeout(() => inputRef.current?.focus(), 20);
      return () => window.clearTimeout(id);
    }
  }, [open, workspaceName, workspacePending]);

  const handleSubmitNew = async (event: FormEvent) => {
    event.preventDefault();
    const clean = sanitizeHomeworkFolderName(newName);
    if (!clean) {
      setNameError('Enter a valid folder name (letters, numbers, spaces, hyphens).');
      return;
    }
    setNameError(null);
    await onCreateHomework(clean);
  };

  return (
    <NativeDialog open={open} onClose={onClose} title="Homework Folder" maxWidthClass="max-w-md">
      <div className="flex flex-col gap-3 text-xs text-[var(--text-secondary)]">
        {error && (
          <div
            role="alert"
            className="rounded-lg border border-amber-500/45 bg-amber-950/60 px-3 py-2 text-[11px] leading-snug text-amber-100"
          >
            {error}
          </div>
        )}

        {!workspaceName ? (
          <div className="flex flex-col gap-3">
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 p-3">
              <p className="font-semibold text-[var(--text-primary)]">
                Set up your workspace folder once
              </p>
              <p className="mt-1 leading-relaxed">
                Chrome blocks Documents, Desktop, and Downloads directly. Create one empty folder
                inside Documents, such as BestTake, and select it. Future assignments are created
                inside that folder automatically.
              </p>
              <ol className="mt-2 list-decimal space-y-1 pl-4 text-[11px] text-[var(--text-primary)]">
                <li>Click Select Workspace Folder.</li>
                <li>In Chrome's picker, click New Folder, open it, and click Select Folder.</li>
              </ol>
            </div>

            <button
              type="button"
              data-testid="select-workspace-btn"
              disabled={busy}
              onClick={() => void onSelectWorkspace()}
              className="inline-flex min-h-9 w-full items-center justify-center gap-2 rounded-lg bg-[var(--accent)] px-3 text-xs font-bold text-[#090b10] transition hover:bg-amber-400 disabled:opacity-45"
            >
              <FolderPlus className="h-4 w-4" aria-hidden="true" />
              <span>Select Workspace Folder…</span>
            </button>

            <div className="flex items-center justify-between border-t border-[var(--border-subtle)] pt-2.5">
              <span className="text-[11px] text-[var(--text-muted)]">
                Copied a homework folder from another computer?
              </span>
              <button
                type="button"
                data-testid="open-existing-folder-btn"
                disabled={busy}
                onClick={() => void onOpenStandaloneFolder()}
                className="shrink-0 font-medium text-[var(--accent)] hover:underline disabled:opacity-45"
              >
                Open an existing homework folder…
              </button>
            </div>
          </div>
        ) : workspacePending ? (
          <div className="flex flex-col gap-3">
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 p-3">
              <p className="text-[11px] text-[var(--text-muted)]">Saved workspace</p>
              <p className="mt-0.5 text-sm font-semibold text-[var(--text-primary)]">
                {workspaceName}
              </p>
              <p className="mt-1 leading-relaxed">
                Chrome requires a click after page reload to restore folder write access.
              </p>
            </div>

            <button
              type="button"
              data-testid="reconnect-workspace-btn"
              disabled={busy}
              onClick={() => void onReconnectWorkspace()}
              className="inline-flex min-h-9 w-full items-center justify-center gap-2 rounded-lg bg-[var(--accent)] px-3 text-xs font-bold text-[#090b10] transition hover:bg-amber-400 disabled:opacity-45"
            >
              <RefreshCw className="h-4 w-4" aria-hidden="true" />
              <span>Reconnect “{workspaceName}”</span>
            </button>

            <div className="flex items-center justify-between border-t border-[var(--border-subtle)] pt-2.5 text-[11px]">
              <button
                type="button"
                disabled={busy}
                onClick={() => void onSelectWorkspace()}
                className="text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:underline disabled:opacity-45"
              >
                Change workspace…
              </button>
              <button
                type="button"
                data-testid="open-existing-folder-btn"
                disabled={busy}
                onClick={() => void onOpenStandaloneFolder()}
                className="font-medium text-[var(--accent)] hover:underline disabled:opacity-45"
              >
                Open an existing homework folder…
              </button>
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            <div className="flex items-center justify-between rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 px-3 py-2">
              <div className="flex min-w-0 items-center gap-2">
                <Folder className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" aria-hidden="true" />
                <span className="truncate text-[11px]">
                  Workspace:{' '}
                  <strong className="font-semibold text-[var(--text-primary)]">
                    {workspaceName}
                  </strong>
                </span>
              </div>
              <button
                type="button"
                disabled={busy}
                onClick={() => void onSelectWorkspace()}
                className="shrink-0 text-[11px] font-medium text-[var(--accent)] hover:underline disabled:opacity-45"
              >
                Change
              </button>
            </div>

            <form onSubmit={(e) => void handleSubmitNew(e)} className="flex flex-col gap-1.5">
              <label
                htmlFor="new-homework-input"
                className="text-[11px] font-medium text-[var(--text-primary)]"
              >
                New homework folder
              </label>
              <div className="flex items-center gap-1.5">
                <input
                  ref={inputRef}
                  id="new-homework-input"
                  data-testid="new-homework-input"
                  type="text"
                  disabled={busy}
                  value={newName}
                  onChange={(e) => {
                    setNewName(e.target.value);
                    if (nameError) setNameError(null);
                  }}
                  placeholder="e.g. CHE234-HW2"
                  className="min-h-8 min-w-0 flex-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-2.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
                />
                <button
                  type="submit"
                  data-testid="create-homework-btn"
                  disabled={busy}
                  className="inline-flex min-h-8 shrink-0 items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 text-xs font-bold text-[#090b10] transition hover:bg-amber-400 disabled:opacity-45"
                >
                  <FolderPlus className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Create &amp; Open</span>
                </button>
              </div>
              {nameError && (
                <p role="alert" className="text-[11px] text-rose-300">
                  {nameError}
                </p>
              )}
            </form>

            {subfolders.length > 0 && (
              <div className="flex flex-col gap-1.5">
                <span className="text-[11px] font-medium text-[var(--text-primary)]">
                  Existing homework folders
                </span>
                <ul className="studio-scroll flex max-h-44 flex-col gap-1 overflow-y-auto pr-0.5">
                  {subfolders.map((name) => {
                    const isActive = activeFolderName === name;
                    return (
                      <li key={name}>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void onOpenSubfolder(name)}
                          className={`flex min-h-8 w-full items-center justify-between gap-2 rounded-lg border px-2.5 text-left text-xs transition disabled:opacity-45 ${
                            isActive
                              ? 'border-[var(--accent)]/60 bg-[var(--accent)]/10 text-[var(--text-primary)]'
                              : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]'
                          }`}
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <FolderOpen className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" aria-hidden="true" />
                            <span className="truncate font-medium">{name}</span>
                          </span>
                          {isActive && (
                            <span className="shrink-0 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-300">
                              Open
                            </span>
                          )}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}

            <div className="flex justify-end border-t border-[var(--border-subtle)] pt-2">
              <button
                type="button"
                data-testid="open-existing-folder-btn"
                disabled={busy}
                onClick={() => void onOpenStandaloneFolder()}
                className="text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:underline disabled:opacity-45"
              >
                Open a folder outside this workspace…
              </button>
            </div>
          </div>
        )}
      </div>
    </NativeDialog>
  );
}
