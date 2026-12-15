// Picker stub for the ClickRec browser battery.
//
// The native showDirectoryPicker dialog cannot be automated. This stub
// replaces ONLY that one function: it returns a real
// FileSystemDirectoryHandle obtained from the Origin Private File
// System (navigator.storage.getDirectory() -> a named subdirectory).
// Every other File System Access call the app makes — getFileHandle,
// createWritable, getDirectoryHandle for subfolders, removeEntry,
// directory iteration, handle persistence in IndexedDB and the
// permission queries on restored handles — runs against Chromium's
// genuine handle implementation, and the files the app writes can be
// enumerated afterwards through the same OPFS root (see folder.js
// helpers in run_battery.py).
//
// Test controls (set from the test via page.evaluate):
//   window.__nextFolderName : name of the folder the next pick returns
//   window.__pickerMode     : 'pick' (default) or 'cancel'
//   window.__pickerCalls    : number of times the picker was invoked
window.__pickerCalls = 0;
window.__pickerMode = 'pick';
window.__nextFolderName = 'CHE234Homework2';
window.showDirectoryPicker = async function (opts) {
  window.__pickerCalls += 1;
  if (window.__pickerMode === 'cancel') {
    throw new DOMException('The user aborted a request.', 'AbortError');
  }
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(window.__nextFolderName, { create: true });
};
