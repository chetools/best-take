import { describe, expect, it } from 'vitest';
import {
  assessFolderGate,
  startRecordingBlockReason,
  CHOOSE_FOLDER_BEFORE_RECORDING,
  type FolderGateInput,
} from './folderGate';

/**
 * The gate is assessed once, in App.startRecording, on the single path
 * both recording modes share (Clip-per-Click and Continuous alike —
 * the clicker trigger calls the same function), so every refusal
 * below applies to both modes.
 */
const ready: FolderGateInput = {
  fsAccessSupported: true,
  folderGranted: true,
  regrantPending: false,
  directToDisk: true,
  folderSelectedThisSession: true,
  projectOpen: true,
};

describe('assessFolderGate', () => {
  it('allows recording when a folder is granted, selected in this session, and its project is open', () => {
    expect(assessFolderGate(ready).canRecord).toBe(true);
  });

  it('allows recording for any granted folder — the granted folder is the project, so no folder can mismatch', () => {
    const result = assessFolderGate(ready);
    expect(result.canRecord).toBe(true);
    expect(result.code).toBe('ok');
  });

  it('blocks a browser without the File System Access API (non-Chromium)', () => {
    const result = assessFolderGate({ ...ready, fsAccessSupported: false });
    expect(result.canRecord).toBe(false);
    expect(result.code).toBe('unsupported-browser');
    expect(result.message).toContain('only in Google Chrome');
  });

  it('blocks recording with no folder granted, with no browser-storage fallback', () => {
    const result = assessFolderGate({ ...ready, folderGranted: false, folderSelectedThisSession: false, projectOpen: false });
    expect(result.canRecord).toBe(false);
    expect(result.code).toBe('no-folder');
    expect(result.message).toContain('one folder for this homework');
  });

  it('blocks recording while a stored folder awaits re-grant via a user gesture', () => {
    const result = assessFolderGate({ ...ready, folderGranted: false, regrantPending: true });
    expect(result.canRecord).toBe(false);
    expect(result.code).toBe('regrant-required');
  });

  it('blocks recording when the sink only holds a folder restored from a previous visit, not selected in this session', () => {
    // The lost-work defect: at page load the sink silently adopts the
    // previous visit's handle (permission already granted), so a folder
    // is granted and direct-to-disk — yet the student has selected
    // nothing in this session. Recording must refuse.
    const result = assessFolderGate({ ...ready, folderSelectedThisSession: false });
    expect(result.canRecord).toBe(false);
    expect(result.code).toBe('folder-not-selected');
    expect(result.message).toBe(CHOOSE_FOLDER_BEFORE_RECORDING);
  });

  it('blocks recording when a folder was selected but its project is not open', () => {
    const result = assessFolderGate({ ...ready, projectOpen: false });
    expect(result.canRecord).toBe(false);
    expect(result.code).toBe('folder-not-selected');
  });

  it('blocks recording when the active tier is browser storage, not the granted folder', () => {
    const result = assessFolderGate({ ...ready, directToDisk: false });
    expect(result.canRecord).toBe(false);
    expect(result.code).toBe('not-direct-to-disk');
  });
});

describe('startRecordingBlockReason', () => {
  it('is null when recording may start', () => {
    expect(startRecordingBlockReason(assessFolderGate(ready))).toBeNull();
  });

  it('states the choose-folder line when no folder has been selected', () => {
    const noFolder = assessFolderGate({ ...ready, folderGranted: false, folderSelectedThisSession: false, projectOpen: false });
    expect(startRecordingBlockReason(noFolder)).toBe(CHOOSE_FOLDER_BEFORE_RECORDING);
    const restoredOnly = assessFolderGate({ ...ready, folderSelectedThisSession: false });
    expect(startRecordingBlockReason(restoredOnly)).toBe(CHOOSE_FOLDER_BEFORE_RECORDING);
  });

  it('states the reconnect line while a stored folder awaits re-grant', () => {
    const pending = assessFolderGate({ ...ready, folderGranted: false, regrantPending: true });
    expect(startRecordingBlockReason(pending)).toBe('Reconnect your folder before recording');
  });
});
