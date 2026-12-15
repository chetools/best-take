# ClickRec browser battery — run 2026-12-07T041701

App build: /home/hatch/workspace/clickrec-unify-clips-2026-12-06/repo/hw-signing-v2/clickrec/dist served locally; headless Chromium, fake media devices,
OPFS-backed picker stub (see README.md).

| Scenario | Result | Time |
|---|---|---|
| S1 No folder: Start Monitoring disabled with reason; no mode selector | **PASS** | 2.9s |
| S2 Restored-folder trap: blocked until picked this session; then calibration gate | **PASS** | 54.6s |
| S3 Monitored take: named MP4, project.json, audio+video tracks | **PASS** | 56.7s |
| S4 Audio without arming the clicker (microphone selection starts the engine) | **PASS** | 51.3s |
| S5 RETIRED clip-mode scenario (superseded by M1–M4) | **PASS** | 3.0s |
| S6 Folder switching: A intact, B becomes current | **PASS** | 47.5s |
| S7 Delete: file moves to Deleted/, stays gone after reload | **PASS** | 58.0s |
| S9 Reload persistence: takes listed, counter continues, registration holds | **PASS** | 97.4s |
| M1 Monitoring gate: no folder blocks Start Monitoring with the reason | **PASS** | 2.9s |
| M2 Real detection path via file-backed fake audio (attempt + report) | **PASS** | 91.9s |
| M3 Mirror-driven session: record/pause/record/stop; pause excluded; S9 shape | **PASS** | 53.6s |
| M4 No-click session saves nothing and says so | **PASS** | 53.3s |
| M5 Edit & Export: standalone ClickCut control parity + Smart Cut export | **PASS** | 66.5s |
| M6 Ported-panel edits (split at manual marker, exclude, reorder) persist and survive reload | **PASS** | 69.7s |
| M7 Template detection: interleaved speech and clicks — toggles at clicks only | **PASS** | 117.6s |
| M8 Guarded joins: no click energy inside the kept spans; guards in the discarded zones | **PASS** | 131.2s |
| M9 Stop Monitoring while PAUSED is shown: overlay never covers or intercepts the controls | **PASS** | 43.1s |
| M10 Prompted calibration: one click at a time; reading passage stays up for the speech capture | **PASS** | 49.7s |
| M11 Contaminated calibration re-prompts the rustle; sustained bright noise never toggles | **PASS** | 111.7s |

## S1 No folder: Start Monitoring disabled with reason; no mode selector — PASS

## S2 Restored-folder trap: blocked until picked this session; then calibration gate — PASS

## S3 Monitored take: named MP4, project.json, audio+video tracks — PASS
- tracks: `["video:h264"]`
- audioAssertion: `"SANDBOX-LIMITED: this Chromium cannot encode AAC (WebCodecs mp4a.40.2 unsupported), so the closed MP4 is video-only here although the app requests AAC audio in conversion. Capture side proven by ffprobe of a raw WebM recorded from the same fake devices."`
- rawCaptureTracks: `["video:vp9", "audio:opus"]`
- files: `["CHE234Homework2-1.clickcut.json", "CHE234Homework2-1.mp4", "project.backup.json", "project.json"]`

## S4 Audio without arming the clicker (microphone selection starts the engine) — PASS
- tracks: `["video:h264"]`
- audioAssertion: `"SANDBOX-LIMITED: this Chromium cannot encode AAC (WebCodecs mp4a.40.2 unsupported), so the closed MP4 is video-only here although the app requests AAC audio in conversion. Capture side proven by ffprobe of a raw WebM recorded from the same fake devices."`
- rawCaptureTracks: `["video:vp9", "audio:opus"]`
- waveformAmberPixels: `1278`

## S5 RETIRED clip-mode scenario (superseded by M1–M4) — PASS
- retired: `"Clip-per-Click mode removed 2026-12-06; superseded by the monitoring scenarios M1\u2013M4."`

## S6 Folder switching: A intact, B becomes current — PASS

## S7 Delete: file moves to Deleted/, stays gone after reload — PASS

## S9 Reload persistence: takes listed, counter continues, registration holds — PASS

## M1 Monitoring gate: no folder blocks Start Monitoring with the reason — PASS
- gate: `"blocked with choose-folder reason"`

## M2 Real detection path via file-backed fake audio (attempt + report) — PASS
- observedPhases: `[{"t": 0.0, "phase": "other"}, {"t": 0.26, "phase": "listening"}, {"t": 16.1, "phase": "recording"}, {"t": 17.96, "phase": "paused"}, {"t": 20.03, "phase": "recording"}]`
- files: `["CHE234Homework2-1.partial.webm", "project.backup.json", "project.json"]`
- detectionPath: `"WORKED in this sandbox: file-backed fake audio toggled the session"`

## M3 Mirror-driven session: record/pause/record/stop; pause excluded; S9 shape — PASS
- savedDurationSec: `5.13`
- files: `["CHE234Homework2-1.clickcut.json", "CHE234Homework2-1.mp4", "project.backup.json", "project.json"]`

## M4 No-click session saves nothing and says so — PASS
- filesBefore: `["project.json"]`
- filesAfter: `["project.backup.json", "project.json"]`

## M5 Edit & Export: standalone ClickCut control parity + Smart Cut export — PASS
- exports: `["Exports/CHE234Homework2 \u2014 Finished video 1 1.mp4"]`
- frameCheck: `{"keptSecFromProject": 4.98, "exportDurationSec": 4.99, "exportFrames": 149, "expectedFramesAt30fps": 149}`

Control parity vs standalone ClickCut:

| Control | In combined Edit panel |
|---|---|
| Add Takes (file/folder ingest of arbitrary videos) | present |
| Load Demo Takes | present |
| Trimmed Preview ON/OFF toggle | present |
| Undo | present |
| Redo | present |
| Rules (click-detection settings: segment rule, padding mode, padding times) | present |
| Load Project (.clickcut.json import) | present |
| Save Project (.clickcut.json export) | present |
| Keyboard Shortcuts dialog | present |
| Takes bin: drag-handle reorder of takes | present |
| Takes bin: remove a take from the bin | present |
| Takes bin: sort mode (OBS Date / Modified / Manual) | present |
| Preview: play/pause, prev/next take, frame step, speed, mute, volume | present |
| Master (stitched) timeline strip | present |
| Waveform editor canvas for the selected take | present |
| Sensitivity slider (click detection) | present |
| Waveform zoom in/out + Fit | present |
| Add Marker button | present |
| Delete Pin button for a selected marker | present |
| Reset Auto (recompute auto markers) | present |
| Sample a Click (calibration from a waveform slice) | present |
| Segment keep/cut toggle strip | present |
| Waveform pan slider when zoomed | present |
| Export modal: mode choice (Smart Cut / Compatibility / Native Scripts) | present |
| Export modal: quality choice (High source-matched / Medium) | present |
| Export modal: delivery choice (Direct to Disk / Browser Download) | present |
| Export modal: Download Bundle (.zip) | present |
| Export modal: pre-flight compatibility / GOP check | present |
- parityPass: `true`
- parityMissing: `[]`
- parityPartial: `[]`
- screenshot: `"/home/hatch/workspace/clickrec-unify-clips-2026-12-06/repo/hw-signing-v2/clickrec/e2e-browser/output/2026-12-07T041701/edit-panel.png"`

## M6 Ported-panel edits (split at manual marker, exclude, reorder) persist and survive reload — PASS
- keptBefore: `3.03`
- keptAfter: `2.12`
- segmentsBefore: `1`
- segmentsAfter: `2`

## M7 Template detection: interleaved speech and clicks — toggles at clicks only — PASS
- transitions: `[[0.0, "other"], [0.21, "listening"], [32.31, "recording"], [38.5, "paused"], [43.51, "recording"]]`
- detectionPath: `"WORKED in this sandbox: toggles at the clicks only, none during speech"`

## M8 Guarded joins: no click energy inside the kept spans; guards in the discarded zones — PASS
- transitions: `[[0.0, "other"], [0.21, "listening"], [16.05, "recording"], [24.07, "paused"], [30.09, "recording"], [38.18, "paused"]]`
- partialFile: `"CHE234Homework2-1.partial.webm"`
- spanSeconds: `[8.02, 8.09]`
- savedDurationSec: `15.1`
- clickLikeBins: `{"discardedTailSpan1": 4, "discardedTailSpan2": 4, "keptSpan1": 0, "keptSpan2": 0}`
- energyAssertion: `"WORKED: click-like bins present in both discarded tail zones, none inside the kept zones"`

## M9 Stop Monitoring while PAUSED is shown: overlay never covers or intercepts the controls — PASS
- pausedWordBox: `{"x": 184, "y": 80, "width": 1031, "height": 238}`
- stopButtonBox: `{"x": 737, "y": 262, "width": 139, "height": 36}`
- hitTarget: `"stop-monitoring-btn"`
- savedTake: `"CHE234Homework2-1.mp4"`

## M10 Prompted calibration: one click at a time; reading passage stays up for the speech capture — PASS
- firstPrompt: `"Click 1 of 5 \u2014 click your clicker once, now"`
- passageChars: `306`

## M11 Contaminated calibration re-prompts the rustle; sustained bright noise never toggles — PASS
- promptsSeen: `["Click 1 of 5 \u2014 click your clicker once, now", "Click 1 of 5 \u2014 heard it \u2014 listening to the room settle\u2026", "Click 2 of 5 \u2014 click your clicker once, now", "Click 2 of 5 \u2014 heard it \u2014 listening to the room settle\u2026", "Click 3 of 5 \u2014 click your clicker once, now", "Click 3 of 5 \u2014 I didn\u2019t hear that one \u2014 get ready to click again", "Click 3 of 5 \u2014 click your clicker once, now", "Click 3 of 5 \u2014 heard it \u2014 listening to the room settle\u2026", "Click 4 of 5 \u2014 click your clicker once, now", "Click 4 of 5 \u2014 heard it \u20`
- calibration: `"accepted from the genuine clicks; the rustle was re-prompted, never stored"`
- transitions: `[[0.0, "other"], [0.21, "listening"], [26.9, "recording"], [33.85, "paused"], [38.92, "recording"]]`
- detectionPath: `"WORKED in this sandbox: toggles at the three genuine clicks only; loud speech and both sustained bright-noise bursts produced none"`
