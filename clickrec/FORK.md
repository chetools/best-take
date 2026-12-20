# ClickRec — Best Take fork

This is the Best Take fork of ClickRec, copied 2026-12-05 from
`chetools/antigravity` at commit `19819c2`. Upstream ClickRec is a
general clicker-based recording tool; this fork is the version
students use to record Best Take homework explanations.

Sync policy: this fork diverges deliberately and is not pushed back
upstream. Upstream fixes are ported by hand, tests re-run, and the
port recorded here.

- 2026-12-10, **Dual Picture-in-Picture / Clean Main-Screen Recording & Export,
  Native Scripts removal, and Images in Cut & Export**:
  (1) Always-on parallel clean-main recording (`src/video/compositor.ts`,
  `src/recording/mimeNegotiator.ts`, `src/combined/closeTake.ts`): whenever
  a secondary PiP camera is active, a second lightweight video-only WebM
  stream capturing only the primary (large) camera — following Swap Cams
  and capturing the left/primary camera full-screen in Split mode — is
  recorded into `CleanMainSource/` and closed sequentially after the
  primary PiP take so the homework submission take always finishes first.
  Per-take `pipHistory` snapshots record PiP region/swap transitions with
  active recording timestamps; clean-main write/close failures degrade to
  PiP-only without interrupting recording.
  (2) Dual export with locked submission names (`src/combined/lifecycle.ts`,
  `src/clickcut/components/ExportModal.tsx`): **With Picture-in-Picture**
  is always required and exports `<Base> — SUBMIT FOR HOMEWORK (with PiP) N.mp4`;
  an additive **Also export main screen only (no PiP — do not submit)**
  checkbox pairs a second export `<Base> — Main Screen Only (NO PiP - do not submit) N.mp4`
  sharing the same export number `N` (combining `CleanMainSource/` video
  with primary AAC audio, disabled with named missing takes when older/imported
  takes lack a clean-main track). Removed **Native Scripts** export
  (`src/clickcut/export/scriptGenerator.ts`) in favor of Smart Cut and
  Compatibility MP4 exports directly in Chrome.
  (3) Images in Cut & Export (`src/clickcut/types/images.ts`,
  `src/clickcut/core/imageOverlays.ts`, `imageRender.ts`,
  `src/clickcut/components/ImageTransformOverlay.tsx`, `PreviewStage.tsx`,
  `WaveformEditor.tsx`, `export.worker.ts`): supports both reorderable
  silent standalone slides (`kind: 'image'`, adjustable duration, White/Dark BG)
  and single-lane non-overlapping in-take overlay cutaways (import via
  buttons, drag-drop, or `Ctrl/Cmd+V`; saved in `<HomeworkFolder>/Images/`).
  Non-destructive Full Frame / Box framing, corner/edge resize, rotation,
  and crop handles work directly on the 16:9 stage. Homework PiP exports
  preserve the student's PiP box over in-take overlays (`drawPipPunchThrough`),
  while Main Screen Only exports show the unobstructed overlay while
  keeping Smart Cut stream-copying for untouched video spans.

- 2026-12-06, three fixes on the template-detection build: the
  click is guarded out of the kept recording, calibration becomes
  prompted one click at a time and measures the click's decay
  (room echo), captured sounds are validated for consistency
  before they may enter the template, and the PAUSED overlay can
  no longer cover the monitoring controls. (1) Decay guards
  (`src/combined/monitoring.ts`): calibration now measures, per
  click, how long the click's energy takes to fall back to the
  room noise floor — 5 ms RMS bins; the decay ends at the first
  run of 3 consecutive bins below max(2 × noise floor, 1% of the
  peak bin), capped at 1.5 s (`measureClickDecay` in
  `src/dsp/clickTemplate.ts`). The template (now version 2)
  stores the maximum measured decay across the calibration
  clicks and a guard of min(1500, ceil(measured × 1.25) + 25)
  ms. A kept span ends 50 ms before the click onset (the
  pre-guard reuses the editor's asymmetric click padding —
  `preClickPaddingSec`/`postClickPaddingSec` in the ClickCut
  timeline — modelled as a guard pair) and the next kept span
  begins only after onset + decay, so the click and its echo
  fall entirely in the discarded interval; the same guards
  apply at the session edges, and sub-second merging is
  computed on the guarded spans. Templates stored by the
  previous build carry no decay figure: monitoring refuses
  them with a recalibration message, and the session
  constructor's 600 ms fallback exists only as a defensive
  default, never reached from the UI. (2) Prompted calibration
  (`src/components/CalibrationModal.tsx`): step 1 asks for one
  click at a time ("Click N of 5 — click your clicker once,
  now"), captures 2.5 s per click in isolation, and re-prompts
  (up to 3 attempts) when the capture fails a shape test
  (crest, duration ≤ 0.12 s, and a sustain ratio — RMS 40–90 ms
  after the peak against RMS at the peak — of at most 0.8), so
  a rustle during a prompt is never stored as a click. The
  captured clicks are then clustered on level, high-band
  fraction, centroid, duration and decay against their medians
  (with one refinement pass); sounds outside the dominant
  cluster are excluded and disclosed in the result ("N
  sound(s) were not used — they did not match your other
  clicks."), and too few consistent clicks is a plain-language
  refusal. The template also gains a sustain ceiling
  (max click sustain ratio × 1.35 + 0.08, clamped to
  [0.4, 0.85]) that the matcher enforces. Step 2 shows a full
  reading passage (`CALIBRATION_READING_PASSAGE`, ~52 words of
  ordinary prose) on screen for the whole 18 s speech capture.
  During monitoring the detector now re-arms only after ~30 ms
  below half the template's peak floor, so a sustained sound
  yields at most its onset as a candidate, and that onset then
  fails the sustain axis; the feature window moved to 110 ms
  so the sustain measurement exists before the decision.
  (3) PAUSED overlay (`src/components/ClassroomFeedbackHud.tsx`,
  `src/components/RecordingPanel.tsx`): the PAUSED word moved
  from a viewport-centred layer to the top band, every HUD
  layer is pointer-events-none, and while monitoring the
  controls row sits on an opaque elevated layer (z-70) above
  the HUD — Stop Monitoring stays visible and clickable in
  every state, PAUSED still rendered at up to 15 rem. Unit
  411/411; battery 19/19 (report:
  `e2e-browser/output/2026-12-07T041701/report.md`), including
  new M8 (guarded joins: click-like energy bins present in both
  discarded tail zones, zero inside the kept spans of the
  capture-side WebM; kept spans shortened by the guards), M9
  (Stop Monitoring clicked while PAUSED is displayed), M10
  (prompted flow and the passage), and M11 (the independent
  tester's passage: a rustle inside a prompt window is
  re-prompted, calibration accepts from the genuine clicks, and
  sustained bright noise in monitoring never toggles). The
  battery's synthetic WAVs are now generated at 44,100 Hz, this
  sandbox Chromium's AudioContext rate: at 48 kHz the fake
  device resamples and narrow transients arrive attenuated
  phase-dependently, which had made the monitoring scenarios
  flaky. Sandbox limits unchanged (video-only MP4s here; the
  M8 energy analysis runs on the capture-side WebM partial).
- 2026-12-06, click detection becomes a recorded-template match
  (`src/dsp/clickTemplate.ts`), replacing the level/crest-only
  trigger for monitoring toggles. The old criterion — a 5 ms bin of
  the 5 kHz high-passed signal whose peak cleared a noise floor and
  whose crest factor against the local RMS cleared a
  sensitivity-derived threshold — fired on spoken sounds: plosives
  and loud syllables are loud and spiky too. Calibration is now
  two steps, both run by the student with their own clicker in
  their own room: (1) a 6-second capture of 5 clicks, from which a
  template is built — per click: peak, RMS, crest factor, transient
  duration, high-band (≥ 3 kHz) energy fraction and spectral
  centroid (1024-point FFT over a ~21 ms window at the peak);
  the template stores the medians and the derived floors/ceilings;
  (2) a 4-second capture of the student speaking a sentence at
  normal recording volume, analysed with the same features.
  Separation check: the calibration is accepted only if no event in
  the speech sample matches the template rule, loud speech stays
  spectrally clear of the template's high-band floor, the clicks
  are not too quiet in absolute terms, and the speech sample was
  loud enough to prove anything; otherwise the modal says plainly
  what to change (clicker closer to the microphone, voice at its
  normal distance, speak up during the speech step) and Apply is
  not offered — a template speech can trip is never stored.
  Detection: the existing DSP plumbing (HPF, 1,750 ms cooldown,
  TriggerFsm/monitoring state machine) is unchanged; the trigger
  criterion is now the match. Candidates are generated loosely
  (peak above 80% of the template floor, crest above 3) and decided
  ~20 ms later, once the transient's forward window exists in the
  detector's raw-sample ring, by `matchClickTemplate`: peak inside
  the calibrated level window, high-band fraction and centroid at
  or above the template floors, crest and duration inside the
  template's transient envelope. The sensitivity value now only
  widens/narrows the match tolerances (scale band 0.7–1.4); it
  cannot disable an axis, and narrowing never lowers the level
  ceiling below the clicks' own level (regression-tested: a strong
  clean calibration recommends sensitivity 0.15, which once scaled
  the ceiling down and rejected every real click). Without a
  template the detector keeps the legacy trigger, but monitoring
  stays gated on a template calibration, and the old 3-second
  quick calibration no longer exists anywhere. The ClickCut
  panel's offline file scanner is a different instrument (it
  analyses finished recordings) and is unchanged. Verified by the
  builder: unit 391/391 (new `clickTemplate.test.ts`: template
  construction, separation refusals — quiet clicks, muffled
  speech-like clicks, too few clicks, missing/quiet speech — and
  detector tests feeding synthetic clicks, voiced harmonics, loud
  plosives and loud speech at the click's own peak level) and the
  browser battery 15/15
  (`e2e-browser/output/2026-12-07T013038/report.md`), including
  the new M7: after a template calibration driven through the UI,
  a WAV interleaving loud speech and real clicks toggles only at
  the clicks (transitions at the click spacing, none during
  speech). Sandbox limits, stated: the fake-audio files are
  synthetic speech (harmonic stacks and low-passed-noise plosives),
  not a human voice, and this Chromium runs the audio graph at
  44.1 kHz and cannot encode AAC (known battery limit).

- 2026-12-06, the monitoring workflow replaces the Continuous /
  Clip-per-Click duality, and the standalone ClickCut editor is
  ported into the Edit & Export panel.
  Recording: one workflow. Start Monitoring (folder gate plus a
  calibrated microphone) starts the click-detection engine in a
  LISTENING state; each detected click toggles recording <-> paused
  through one state machine (`src/combined/monitoring.ts`, built on
  the shared TriggerFsm, so the existing 1,750 ms single-click
  cooldown governs toggles); only recorded spans are kept, with span
  boundaries at the click onset (the detection's age in the audio
  buffer is subtracted, so the click is not heard and no speech is
  clipped by detection delay). Recorded spans under 1 s are merged
  into their neighbours in the segment list; their media is still
  kept. The on-screen Record/Pause button and the spacebar drive
  the same machine. Indicators: teal LISTENING border, red border
  while recording, a large PAUSED word while paused; the clock
  shows recorded time only; the existing start/stop chimes sound on
  every accepted toggle. Stop Monitoring joins the kept spans into
  ONE take: whole-file close when one range covers the recording,
  otherwise a ranges close
  (`transcode.closeIntermediateRangesToMp4`: per-range conversion,
  packet-level join, take identity stamped), named by the
  folder-prefix + shared counter scheme and registered in
  project.json before the app reports it saved. A session with no
  click saves nothing and says so. Calibration: required once per
  microphone per session before the first Start Monitoring, run by
  the student with their own clicker in their own room (the
  existing 3-second capture), re-runnable at any time; detection
  settings stay behind defaults. The mode selector, the Saved
  Clips destination, `src/cutexport/`, `combined/closeClip.ts` and
  `storage/recordingModeStore.ts` are removed — with no modes there
  is no mode state to persist, which subsumes the S9 fix's store;
  the S9 guarantee (registration before "saved") is kept by
  registering the take when recording starts. The phone status
  packet's mode is now 'monitoring'.
  Editor: the standalone ClickCut tree is ported verbatim into
  `src/clickcut/` and mounted as the panel (`PanelApp`); the
  folder's recordings are its only inputs and its edit state
  autosaves into project.json (`manifest.editor` +
  `src/clickcut/editorBridge.ts`, which also derives the manifest
  timeline/markers the rest of the app reads). Deviations from the
  standalone, all deliberate: (1) manual markers behave as in a
  typical non-linear editor — a manual marker splits the segment
  it falls in (both halves keep their state; deleting the marker
  removes the split, not content), where the standalone treats
  manual markers as neutral; click padding is shaved only at
  boundaries where an auto (click) marker sits, so a manual split
  rejoins losslessly. (2) Export: Smart Cut (Mode A) is the
  governing frame-accurate smart render — GOPs with no cut point
  are stream-copied untouched, only GOPs spanning a cut are
  re-encoded; Compatibility (Mode B) re-encodes the whole timeline
  and is kept as an option for sources Smart Cut rejects; Native
  Scripts (Mode C) emits local smartcut/FFmpeg scripts and is
  approximate. Export delivery defaults to the folder's Exports/
  subfolder under the existing numbering ("Direct to Disk
  (Homework Folder)"); Browser Download remains. (3) Add Takes
  re-adds the folder's recordings and adopts unknown MP4s in the
  folder instead of opening a file picker; files from elsewhere
  enter through Import Files… (copied into the folder first) or
  drag-and-drop; Load/Save Project remain for .clickcut.json
  interchange. Demo takes stay in-memory only.
  Verification: unit tests 377/377 (including 10 new monitoring
  state-machine tests); browser battery 14/14
  (`e2e-browser/output/2026-12-07T001003/report.md`) — S5 retired
  (the clip mode it documented no longer exists), M1–M6 added:
  M5's parity checklist (the old S8) is 28 present / 0 partial /
  0 missing, and its Smart Cut export matched the kept timeline at
  frame precision (152 frames for 5.08 s at 30 fps); M2's
  file-backed fake-audio detection path worked in the sandbox
  (clicks at 2 s spacing toggled listening -> recording -> paused
  -> recording).

- 2026-12-06, the S9 defect is fixed: the recording mode now
  persists across sessions (`src/storage/recordingModeStore.ts`,
  localStorage, restored before first render; a first-ever visit
  keeps the clip-per-click default). Root cause, established with a
  manifest-timeline probe of the failing flow: the mode was plain
  component state, re-initialised to 'clip-per-click' on every page
  load, so the first recording of a later sitting — made by a
  student who had chosen Continuous at the previous sitting — was
  processed as a clip-per-click clip. It received the
  folder-and-counter name and advanced the shared counter (the
  allocation save was the only `project.json` write of the whole
  recording), was closed to MP4 by `closeClipInStore`, and appeared
  in Saved Clips — but a clip is by design never registered as a
  take, and `closeClipInStore` passes no take id to the conversion,
  so the MP4 carries no embedded take identity and the folder
  scan's added-back reconciliation could never adopt it. Orphaned
  permanently, in the same observable shape as the user's "videos
  appear to have been lost" report. With the mode restored, the
  sitting's recording is a take: registered in `project.json` and
  saved before closing begins, and marked closed in a second save
  before the app reports it saved (both writes observed in the
  probe timeline after the fix). The scan's added-back check now
  also compares a file's embedded identity against each take's
  recorded identity (`takeIdentity`), not only its id. Clips
  orphaned in existing folders by the old behaviour carry no
  identity and cannot be told apart from intended clips; they
  remain visible in Saved Clips, and no new ones are created.
  Unit tests 348/348 (343 before, +5 for the mode store). Browser
  battery 9/10: S9 passes, S1–S7 and S10 unchanged, S8 parity
  still fails as the separate editor-parity build's acceptance
  test (`e2e-browser/output/2026-12-06T231002/report.md`).

- 2026-12-06, a browser-level scenario battery (`e2e-browser/`)
  now drives the assembled production build through complete
  student workflows in Chromium — folder picking via a real
  OPFS-backed handle stub, recording, folder contents and
  `project.json` asserted after each workflow, media tracks checked
  with ffprobe — because the December 2026 defects (audio, folder
  gate, picker shortcut) all lived between the unit-tested functions
  and the running app. First run: 8/10 scenarios pass
  (`e2e-browser/output/2026-12-06T223948/report.md`). The two
  failures are recorded, not fixed: (1) S8's control-parity
  checklist against the standalone ClickCut finds 0 of 28 controls
  present in the combined Edit panel (3 partial, 25 missing) — that
  checklist is the acceptance test for the editor-parity work;
  (2) S9 found a real defect: the first recording made after a page
  reload is written to the folder and shown in Saved Clips but is
  never registered as a take in `project.json`, in that session or
  after a further reload — the file is orphaned from the project.
  No app code changed in this entry; the battery is test-only.

- 2026-12-06, the Choose folder button always opens the picker
  (user direction, after a report from real Chrome). The in-session
  selection rule above had one shortcut too many: clicking the
  folder button with a restored, already-granted folder silently
  "confirmed" that folder — no picker appeared, yet Start
  Recording activated. A button named Choose must choose, visibly.
  Now every Choose/Open-folder button ("Choose folder…", "Choose a
  different folder", "Open a different folder", "Choose the folder
  that has it") always opens Chrome's folder picker, which opens at
  the currently granted folder (the handle passed as `startIn`);
  only a successful pick — the picker returning a folder — sets the
  in-session selection and opens its project, and cancelling the
  picker changes nothing. The one non-picker path that still
  selects is the explicitly labelled "Reconnect Folder" button: its
  re-grant of the restored folder is itself the student's act of
  choosing that folder (a denied re-grant falls through to the
  picker). The sink's `pickDirectory` now returns the picked name or
  null on cancel, and the App keys the selection on that result, not
  on whatever handle the sink happens to hold. Unit tests 343/343
  (341 before, +2 in `storageSink.test.ts`: picker opened at the
  granted folder via `startIn`; a cancelled pick returns null and
  keeps the previously granted folder). Verification limit: the
  native picker and Chrome's permission states cannot be exercised
  in the sandbox's headless Chromium — this is verified by the code
  path and mocked-picker tests; the dialog itself is checkable only
  in a real Chrome.

- 2026-12-06, recording requires a folder selected in this session
  (user direction, after a lost-work report). The defect: the start
  gate tested only the recorder sink's directory handle, and at page
  load the sink silently adopts the previous visit's handle from
  IndexedDB — when Chrome reports its permission already granted,
  the handle is active with no selection this visit, so recording
  started and wrote direct-to-disk into that restored folder while
  the student had set no folder; in Clip-per-Click mode the
  recordings were clips, which never appear in the homework project,
  so the project showed nothing recorded. The gate
  (`src/combined/folderGate.ts`) now also requires the sink's active
  tier to be the granted folder itself (never OPFS/blob), the folder
  to have been selected in this session, and its project to be open.
  Selection is the folder button's act: picking a folder, re-granting
  a restored folder, or — when a restored folder's permission is
  already granted — clicking the folder button to confirm it and
  open its project ("Open a different folder" still always opens the
  picker). Start Recording follows the Edit-and-export footer
  convention: while blocked it is disabled, with the reason beside
  it — "Choose the folder for this homework before recording —
  recordings are saved only into the folder you choose.", or
  "Reconnect your folder before recording" while a re-grant is
  pending. The gate is assessed on the one path both modes share, so
  the refusal covers Clip-per-Click and Continuous alike. Unit tests
  341/341 (335 before, +6 in `folderGate.test.ts`).

- 2026-12-06, clip-per-click clips unified with homework takes
  (user direction). A clip is no longer saved directly as a final
  `clip-NNN.webm`: it allocates from the same project counter
  (`nextTakeNumber` in `project.json`) the takes use — one counter
  for every recording in the folder, so numbers may skip across
  kinds — and is recorded to the same crash-safe intermediate
  under the same folder-and-counter base name
  (`CHE234Homework2-2.partial.webm`). On Stop it is closed to MP4
  with the same injected mediabunny conversion the takes use
  (`src/combined/closeClip.ts`, reusing the `CloseFn` seam, not
  the manifest-bound take closing), the MP4 written atomically
  and verified before the intermediate is removed. A clip
  advances only the counter: it is never registered in the
  manifest's takes, timeline or recordings list. If a clip's
  conversion fails, the WebM is kept as the clip's file under
  the plain `.webm` name (`CHE234Homework2-2.webm`, never left
  as a `.partial.webm` a recovery scan would adopt as a take)
  with a plain notice — a recording is never lost to a
  conversion failure. The `.clickcut.json` companion now carries
  the recording's own base name
  (`CHE234Homework2-2.clickcut.json`) for takes and clips alike,
  replacing the clip-NNN naming; its contents and format are
  unchanged, and a clip's companion carries no markers (a clip's
  clicks are its start/stop triggers). The Saved Clips list
  shows the real file names. Existing recordings keep their
  names; nothing is renamed on load. One consequence of the
  shared naming, stated plainly: an intermediate left behind by
  a crash during a clip is indistinguishable from a take's, so
  the launch recovery closes it and surfaces it as a recovered
  take with Keep/Delete — in the normal record-and-stop flow a
  clip never enters the manifest. Unit tests 335/335 (329
  before, +6 for `closeClip.ts` and the shared counter).

- 2026-12-06, three user-directed changes to this fork. (1) The
  opened-folder banner ("Opened …: last saved …, check that the
  recordings listed below are the ones you expect — the app can see
  the folder's name, but not where the folder is on this computer.")
  is removed; the shared project-notice channel and its other
  notices (recovery, renamed, found-back and missing recordings) are
  unchanged. (2) The folder the student selects sets the project:
  the folder-mismatch gate (`folderGate.ts` 'folder-mismatch' code,
  its message and the `folderMatchesProject` input) is deleted, and
  the project-switch confirmation in the folder sync is removed —
  the chosen folder's project simply becomes the current one. The
  previously open project loses nothing: every change to it was
  saved into its own folder when it was made. (3) Deleting a
  recording from the recordings list is now a trash-bin icon button
  that moves the file into a `Deleted` subfolder of the homework
  folder (copy, verify, then remove the original; a numbered suffix
  on a name collision; the take leaves the project only after the
  move succeeds) — a web page cannot use the computer's Recycle Bin
  or Trash, and `Deleted` is the recoverable equivalent. The loader
  never ingests the `Deleted` subfolder as recordings. Recording
  files are now named from the folder and a counter stored in
  `project.json` (`nextTakeNumber`, never reused, initialised for
  pre-existing projects above the numbers their file names already
  carry, or at take count + 1): the folder name's words joined in
  camel case, one dash, then the counter (`CHE234Homework2-1.mp4`);
  the WebM intermediate and the closed MP4 share the base name, a
  take's id and embedded identity are unchanged, and existing
  recordings are not renamed. Unit tests 329/329 (302 before).


- 2026-12-06, upstream secondary-source options ported by hand
  (upstream `chetools/antigravity` 6083a8b and the toggle renaming
  from 6e0e93c; the user directed that these were intended for this
  student app all along): two further secondary sources join WebRTC
  and Webcam 2. VDONinja: `src/sources/vdoNinja.ts` (new, with its
  tests) generates a per-session VDO.Ninja director room (never
  shown or typed); the panel offers "Open VDO.Ninja in a new tab"
  and then "Capture the VDO.Ninja tab" through the existing
  `openDisplayTabCapture` engine, and the captured stream is cached
  per source like the other kinds (`sourceStreams.ts` cache kinds
  extended with `vdo` and `iriun`). Iriun: no separate transport —
  a camera whose label contains "Iriun" is recognised, labelled
  "(Iriun phone camera)" in the camera lists, opened automatically
  when it appears (device-change / "Check again" re-enumeration, no
  reload), and a three-step instruction (install on phone and
  computer, USB cable preferred, then it appears on its own) shows
  while none is found. The four secondary-source toggles are named
  exactly WebRTC, VDONinja, Iriun, Webcam 2, with no On/Off suffix;
  the on state is the amber semibold styling plus `aria-checked`,
  and the Webcam 2 camera selector and its duplicate warning use
  the same name. The upstream audio initialisation fix was NOT
  re-ported: this fork already carries it (see the 2026-12-05
  audio initialisation entry; `src/audio/audioReadiness.ts` is
  present and wired into microphone selection and Start Recording).
  One clean-context student review cycle was run on the fork's
  source-selection states; its in-scope findings (the "WebRTC
  toggle" wording, where no control is labelled a toggle, and the
  "2nd Camera" name) were fixed in this port. Unit tests 302/302
  (294 before, +8 for `vdoNinja.ts`); the e2e failure set in the
  sandbox is identical before and after the port.

Fork changes after the initial copy:

- 2026-12-05, recordings-folder control
  (`src/components/RecordingPanel.tsx`, `src/App.tsx`,
  `src/storage/storageSink.ts`): the folder control is now a
  standard path-selection widget — a "Choose folder…" button beside
  a read-only field showing the chosen folder's name (the File
  System Access API exposes only the name, never a full path), with
  a persistent hint giving the recommended location — a dedicated
  folder created inside Documents — and explaining that Chrome
  will not open system folders such as Downloads or Desktop
  themselves. The directory picker now starts in
  Documents (`startIn: 'documents'`, previously `'downloads'` —
  the blocklisted location itself, which made Chrome refuse the
  picker before the user could choose anything), and the
  blocked-folder error message states the cause and remedy plainly.
  No recording or storage-write behaviour changed.

- 2026-12-05, create-the-folder-first instruction
  (`src/components/RecordingPanel.tsx`, `src/App.tsx`): on the
  user's Windows machine Chrome's picker refuses Documents itself
  as a system folder, so creating the folder from inside the picker
  is not a reliable route through. The hint under the folder
  control and the blocked-folder error message now both give one
  concise instruction: create the folder first in Explorer/Finder
  (for example ClickRec Recordings inside Documents), then choose
  it here; Chrome blocks Documents, Downloads and Desktop
  themselves. The picker still starts in Documents.

- 2026-12-05, no-signal microphone warning (`src/App.tsx`,
  `src/components/ClickerPanel.tsx`, logic in the unit-tested
  `src/audio/noSignal.ts`): Windows lists the same hardware several
  times (physical endpoint plus "Default -" and "Communications -"
  aliases), and on the user's machine only the "Communications -"
  entry for their speakerphone delivers audio — the plain entry
  acquires but is silent. While the audio engine is live, the
  recording-mix analyser is sampled four times a second; ~3 s of
  continuous near-zero signal shows a warning beside the microphone
  selector advising the user to try the other entry naming the same
  device. The warning clears as soon as signal appears or the
  device changes. Device acquisition is unchanged.

- 2026-12-05, audio initialisation fixes (`src/App.tsx`, logic in
  the unit-tested `src/audio/audioReadiness.ts`): the audio engine
  previously started only when the clicker was armed, so choosing a
  microphone from a cold state left the Recording audio waveform on
  its idle line, and Start Recording could produce a video-only
  clip. Now choosing a microphone initialises the engine with that
  device when it is not yet running (a live switch when it is), and
  Start Recording initialises audio with the selected microphone
  before building the recording stream, refusing to start — with
  the reason shown — when the microphone cannot be opened.

- 2026-12-05, no-signal microphone warning removed (the warning
  described earlier in this file): the user found it unnecessary. The warning UI in
  `src/components/ClickerPanel.tsx`, the analyser-sampling interval
  and tracker wiring in `src/App.tsx`, and `src/audio/noSignal.ts`
  with its tests are deleted outright; no dead code remains. The
  audio initialisation fixes are unchanged.

- 2026-12-05, folder-name display field eliminated
  (`src/components/RecordingPanel.tsx`): at the user's direction
  the read-only field beside the "Choose folder…" button — the
  field that showed the chosen folder's name, added in the
  path-selection entry above — is removed. The button (including
  its Reconnect state), the "Storage: …" line, and the
  create-the-folder-first hint remain; the `directoryName` state
  still drives the reconnect prompt. The e2e storage test now
  asserts the field's absence instead of its empty-state text.

- 2026-12-05, combined Best Take app (this app): the Record panel
  and a new Cut & Export panel now live in one webapp, with a panel
  switch at the top of the page. Architecture: the editor was NOT
  re-implemented and the standalone ClickCut app is unchanged. The
  combined panel (`src/cutexport/`) reuses the standalone fork's
  pure modules by verbatim copy — `core/keyboardShortcuts.ts` —
  the same one-way, by-hand port the
  sync policy already prescribes for upstream fixes; the editor
  model (`src/cutexport/editor.ts`) mirrors the standalone rules
  (only detected markers cut, padded either side; manual markers
  neutral; D/Delete removes the selected marker, M adds one, both
  text-entry guarded). The standalone ClickCut app remains the
  single rendering pipeline for multi-interval cut exports (see
  deviations). New combined-app modules live in `src/combined/`:
  - Folder REQUIRED (`folderGate.ts`): recording cannot start
    without a granted recordings folder. A browser without the
    File System Access API (Safari, Firefox) is blocked before any
    recording with a plain explanation; a pending re-grant and a
    folder whose name does not match the open project's folder
    also block. There is no fallback to browser storage for a
    project in this app. (The standalone behaviour of the sink's
    OPFS/blob tiers is unchanged for the legacy per-clip paths.)
  - Crash-safe lifecycle (`lifecycle.ts`, `closeTake.ts`,
    `transcode.ts`): continuous (homework) takes are recorded to a
    WebM intermediate only — negotiation is WebM-only in this app
    (`negotiateWebmRecorderMime`) — named `<take-id>.partial.webm`
    under a stable id. On Stop the take is closed automatically:
    converted with mediabunny (the library the standalone export
    worker is built on; now a dependency of this app) to MP4 at
    the export preset (up to 1080p, constant 30 fps), verified by
    size and read-back duration, and only then marked closed in
    the manifest and handed to Cut & Export in-session. On launch,
    orphan intermediates (no matching closed MP4) are closed
    automatically by the same path and surfaced as recovered
    takes with Keep/Delete choices.
  - Project integrity (`project.ts`, `fsProjectStore.ts`): a
    versioned manifest `project.json` in the recordings folder
    lists takes by stable id, with the format (resolution, 30 fps,
    layout) locked at the first take; a later sitting whose setup
    differs produces a warning at Record. The manifest is
    autosaved after every take and edit. All manifest/project
    writes are write-to-temporary-then-rename. Takes are
    found via the manifest; missing files are reported by name
    (`findMissingTakes`). A chunk-write failure during recording
    now stops the recording immediately with a visible error via
    RecorderEngine's new `onWriteError` option — recording never
    continues to nowhere.
  - Transfer: there is no bundle. The folder is the project, and
    copying the whole folder to another computer is the transfer
    method (user direction, 2026-12-06; the earlier ZIP bundle and
    its checksum manifest were removed). The project file carries a
    revision count and last-saved time, and the open screen states
    folder name, last saved, number of takes and number of cuts —
    the student's completeness check after a copy.
  - Edit state in the project file (2026-12-06): `project.json`
    also holds per-take markers and the finished video's timeline
    (ordered parts referencing take ids and times, never file
    names). Every save keeps the previous good copy as
    `project.backup.json`; an unreadable project file falls back
    to the backup, and if both are unusable the project is rebuilt
    by scanning the folder's video files (takes recovered, cuts
    and markers lost) with the student told plainly. Each closed
    MP4 carries its take identity in its own metadata tags
    (mediabunny `comment` tag), so a file renamed outside the app
    is recognised on the next open, its record updated, and its
    cuts unchanged; a fingerprint (size, duration, sampled bytes)
    is the fallback matcher. A missing take is held as a named
    placeholder and blocks export until the student finds the file
    or removes the take from the project. Exports are written to
    an `Exports` subfolder inside the homework folder, numbered on
    repeat, never overwritten.
  - Panel rendering (2026-12-06): the Cut & Export panel renders
    the full multi-interval edit itself (`cutexport/render.ts`:
    each part is converted at the export preset, then the parts
    are joined at packet level with shifted timestamps). The
    Record panel warns when the project has cuts that the final
    export is made from the Cut & Export panel.
  Deviations, stated plainly:
  - The project lives in the granted recordings folder itself,
    not in a per-project subfolder inside it: the recorder's
    storage sink writes to the granted folder, and the folder
    guidance already requires a dedicated recordings folder. The
    unused `openProjectSubfolder` helper is retained in
    `fsProjectStore.ts` for a future subfolder move.
  - Folder identity for the mismatch check is the folder NAME —
    the File System Access API never exposes a path — so two
    different folders with the same name are indistinguishable.
  - The standalone ClickCut opens the same folder format: its
    ingest converts `project.json` (order, markers, timeline) into
    its own session model (`clickcut/src/core/bestTakeProject.ts`).
  - In-browser closing (WebCodecs/mediabunny) is covered by the
    production build, not by unit tests; the decision logic
    around it (gate, manifest, recovery, identity, verification)
    is unit-tested with the conversion injected.
