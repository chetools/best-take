/**
 * The folder gate for the combined Best Take app: recording cannot
 * start without a granted recordings folder, on a browser that can
 * grant one. There is no silent fallback to browser storage for a
 * project — the OPFS/blob tiers of the standalone app remain available
 * to that app only.
 *
 * The folder the student grants is the project: whichever folder is
 * granted becomes the current project (its project file is loaded, or
 * a new one started there). There is no folder/project mismatch state.
 *
 * A granted folder is not enough on its own. The folder must have been
 * selected in this session — by picking it, by reconnecting it, or by
 * confirming the folder restored from a previous visit — and its
 * project must be open (the state the project panel shows). A
 * directory handle the recorder sink happens to hold, restored
 * silently from a previous visit, never makes recording possible by
 * itself: a student who has not selected a folder in this session
 * cannot record into a folder they did not choose, and lose the work
 * to a project they never opened.
 */

export interface FolderGateInput {
  /** `window.showDirectoryPicker` exists (Chromium desktop). */
  fsAccessSupported: boolean;
  /** A recordings folder is granted and active for this session. */
  folderGranted: boolean;
  /** A stored folder handle exists but its permission has not been re-granted via a user gesture yet. */
  regrantPending: boolean;
  /** The recorder sink's active tier is the granted folder itself (direct to disk), not OPFS or blob/browser storage. */
  directToDisk: boolean;
  /** The student selected the folder in this session (pick, reconnect/re-grant, or confirming the restored folder). */
  folderSelectedThisSession: boolean;
  /** A project is open for the selected folder — the state the project panel shows. */
  projectOpen: boolean;
}

export type FolderGateCode =
  | 'ok'
  | 'unsupported-browser'
  | 'no-folder'
  | 'regrant-required'
  | 'not-direct-to-disk'
  | 'folder-not-selected';

export interface FolderGateResult {
  canRecord: boolean;
  code: FolderGateCode;
  /** Plain explanation for the student when recording is blocked. */
  message: string;
}

/** The one line shown beside Start Recording whenever no folder has been selected. */
export const CHOOSE_FOLDER_BEFORE_RECORDING =
  'Choose the folder for this homework before recording — recordings are saved only into the folder you choose.';

export function assessFolderGate(input: FolderGateInput): FolderGateResult {
  if (!input.fsAccessSupported) {
    return {
      canRecord: false,
      code: 'unsupported-browser',
      message:
        'This app works only in Google Chrome, because only Chrome gives a web page continuing access to a folder on your computer. Open this page in Chrome on a laptop or desktop computer to record.',
    };
  }
  if (input.regrantPending && !input.folderGranted) {
    return {
      canRecord: false,
      code: 'regrant-required',
      message:
        'Your recordings folder from a previous visit needs your permission again before recording can start. Use the Reconnect Folder button, which must come from a click, and approve access to the same folder.',
    };
  }
  if (!input.folderGranted) {
    return {
      canRecord: false,
      code: 'no-folder',
      message:
        'Choose the folder for this homework before recording. First make one folder for this homework — for example a folder named “CHE 234 — Homework 2” (any name you will recognise works) inside Documents — then choose that folder here. The Documents folder itself cannot be chosen, but a folder inside it can. Everything for this homework — recordings and edits — is saved in that folder, not inside the browser, so the folder can be copied to another computer.',
    };
  }
  if (!input.directToDisk) {
    return {
      canRecord: false,
      code: 'not-direct-to-disk',
      message:
        'Recordings are saved only into the folder you choose, never inside the browser. Choose the folder for this homework before recording.',
    };
  }
  if (!input.folderSelectedThisSession || !input.projectOpen) {
    return {
      canRecord: false,
      code: 'folder-not-selected',
      message: CHOOSE_FOLDER_BEFORE_RECORDING,
    };
  }
  return { canRecord: true, code: 'ok', message: '' };
}

/**
 * The short reason shown beside the disabled Start Recording button —
 * the same convention as the Edit-and-export footer's "Nothing
 * recorded yet": the button stays in place, disabled, with the reason
 * beside it, visible without clicking anything. Returns null when
 * recording may start.
 */
export function startRecordingBlockReason(result: FolderGateResult): string | null {
  switch (result.code) {
    case 'ok':
      return null;
    case 'regrant-required':
      return 'Reconnect your folder before recording';
    case 'unsupported-browser':
      return result.message;
    default:
      return CHOOSE_FOLDER_BEFORE_RECORDING;
  }
}
