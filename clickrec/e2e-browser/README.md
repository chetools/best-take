# ClickRec browser battery

Browser-level scenario tests for the combined ClickRec app. The unit
suite (`npm test`, vitest) tests functions with mocked storage and
media; this battery drives the **assembled production build** through
complete student workflows in Chromium and asserts on observable
outcomes: DOM state, the exact files in the folder the app wrote to,
`project.json` contents, and media tracks via `ffprobe`. It exists
because the defects that reached the user in December 2026 (silent
audio loss, the folder gate, the picker shortcut) all lived in the gap
between unit-tested functions and the running app.

## Run

```sh
cd hw-signing-v2/clickrec
npm run build                      # or let the runner build: it does by default
python3 e2e-browser/run_battery.py            # full battery
python3 e2e-browser/run_battery.py --only S3,S8
python3 e2e-browser/run_battery.py --no-build # reuse an existing dist/
```

Requires Python 3 with Playwright (`pip install playwright` and
`playwright install chromium`) and `ffprobe` on the PATH. Each run
writes `output/<run-id>/` with `report.md`, `results.json`, the
Edit-panel screenshot (scenario S8), and a screenshot for every failed
scenario.

## How the folder works

Chrome's native folder picker cannot be automated. `picker_stub.js`
replaces **only** `window.showDirectoryPicker`: it returns a real
`FileSystemDirectoryHandle` for a named subdirectory of the Origin
Private File System (`navigator.storage.getDirectory()`). Everything
else the app does with that handle is genuine Chromium behaviour and
the app's own unmodified code: the storage sink's tiers, the project
store's atomic saves and subfolders (`Exports/`, `Deleted/`), the
IndexedDB persistence of the handle, and its restore on the next
visit. After each workflow the test enumerates the same OPFS directory
from the page and asserts exactly which files exist, their names, and
the parsed `project.json`. The stub also simulates a cancelled picker,
and a second visit (page reload in the same browser context) exercises
the app's own restore path for the restored-folder scenarios.

Media devices are Chromium's fake camera/microphone
(`--use-fake-device-for-media-stream`), and recordings are real-time
(2.5–3 s each; virtual time would starve MediaRecorder).

## What remains untestable here

- The native picker's appearance, and real Chrome permission prompts
  and their already-granted states on a user's machine (the stub
  replaces the dialog; handle permission behaviour is Chromium's, but
  the prompt UI is not exercised).
- Real devices: Iriun Webcam, real microphones (including
  multi-endpoint devices such as the eMeet speakerphone), phone
  connections over a real network.
- AAC audio in the closed MP4: this sandbox's Chromium has no
  WebCodecs AAC encoder (`AudioEncoder.isConfigSupported('mp4a.40.2')`
  is false), so the app's conversion — which requests AAC audio —
  emits a video-only MP4 here, although the WebM intermediate carries
  audio. Scenarios S3/S4 detect this and assert the capture side
  instead (ffprobe of a raw WebM recorded from the same fake devices,
  plus the live waveform analyser), recording the MP4 result as
  sandbox-limited in their details. On a machine whose Chrome can
  encode AAC (the user's Windows Chrome can), the same scenarios
  assert the audio track in the MP4 directly.

## Scenario map

| ID | Scenario |
|---|---|
| S1 | No folder: Start Monitoring disabled with the choose-folder reason; no mode selector exists |
| S2 | Restored-folder trap: restored handle does not enable monitoring; picker cancel keeps it blocked; a pick swaps the block to the calibration reason; calibrating enables Start |
| S3 | Monitored take (mirror toggles): folder-named MP4, no intermediate left, project.json lists the take, audio/video tracks |
| S4 | Audio without arming the clicker: microphone selection starts the engine (live waveform; recording carries audio) |
| S5 | RETIRED — the old clip-mode scenario; the mode it documented no longer exists (superseded by M1–M4) |
| S6 | Folder switching: the picked folder becomes the project; the previous folder stays intact |
| S7 | Delete: recording moves to `Deleted/`, leaves the list and project.json, stays gone after reload |
| S9 | Reload persistence: takes listed after reconnect; the counter continues; the post-reload recording registers in the same session |
| M1 | Monitoring gate: no folder blocks Start Monitoring with the reason (same assertions as S1, kept as the monitoring-specific gate) |
| M2 | Real detection path: file-backed fake audio capture playing a prepared click WAV — attempted and reported; if the mechanism does not reach the detector in this sandbox, coverage rests on M3 + the DSP/monitoring unit tests and the limit is stated in the report |
| M3 | Mirror-driven session: LISTENING → record → pause (large PAUSED word; paused span excluded from the file) → record → stop; saved take has the counter name, is registered, and is listed in the same session and after reload |
| M4 | No-click session: saves nothing and says so plainly |
| M5 | Edit & Export: the ported ClickCut panel — control-parity checklist against the standalone (the acceptance test for the editor port) + a Smart Cut export into `Exports/` with a frame-count check at frame precision where the sandbox's encoders permit |
| M6 | Ported-panel round trip: split take 1 at a manual marker, exclude a kept piece, reorder the takes — each edit persists to project.json (editor session + derived timeline) and survives reload |
| M7 | Template detection: interleaved speech and clicks — toggles at the clicks only |
| M8 | Guarded joins: a real-detection two-span session; the intermediate WebM's audio is analysed — click-like energy in the discarded guard zones, none inside the kept zones; saved duration = spans minus guards |
| M9 | Stop Monitoring while PAUSED: the PAUSED word is visible but neither covers nor intercepts the controls; clicking Stop ends the session and saves the take |
| M10 | Prompted calibration: the screen asks for one click at a time; the reading passage is shown in full and stays up for the whole speech capture |
| M11 | Contaminated calibration + sustained noise: a rustle in a prompt window is re-prompted, never stored; loud speech and sustained bright-noise bursts never toggle; genuine clicks do |
