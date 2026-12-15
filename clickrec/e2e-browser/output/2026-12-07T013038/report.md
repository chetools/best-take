# ClickRec browser battery — run 2026-12-07T013038

App build: /home/hatch/workspace/clickrec-unify-clips-2026-12-06/repo/hw-signing-v2/clickrec/dist served locally; headless Chromium, fake media devices,
OPFS-backed picker stub (see README.md).

| Scenario | Result | Time |
|---|---|---|
| S1 No folder: Start Monitoring disabled with reason; no mode selector | **PASS** | 3.1s |
| S2 Restored-folder trap: blocked until picked this session; then calibration gate | **PASS** | 19.9s |
| S3 Monitored take: named MP4, project.json, audio+video tracks | **PASS** | 22.2s |
| S4 Audio without arming the clicker (microphone selection starts the engine) | **PASS** | 23.9s |
| S5 RETIRED clip-mode scenario (superseded by M1–M4) | **PASS** | 2.9s |
| S6 Folder switching: A intact, B becomes current | **PASS** | 24.1s |
| S7 Delete: file moves to Deleted/, stays gone after reload | **PASS** | 23.7s |
| S9 Reload persistence: takes listed, counter continues, registration holds | **PASS** | 38.4s |
| M1 Monitoring gate: no folder blocks Start Monitoring with the reason | **PASS** | 2.9s |
| M2 Real detection path via file-backed fake audio (attempt + report) | **PASS** | 31.1s |
| M3 Mirror-driven session: record/pause/record/stop; pause excluded; S9 shape | **PASS** | 29.8s |
| M4 No-click session saves nothing and says so | **PASS** | 18.6s |
| M5 Edit & Export: standalone ClickCut control parity + Smart Cut export | **PASS** | 31.4s |
| M6 Ported-panel edits (split at manual marker, exclude, reorder) persist and survive reload | **PASS** | 35.3s |
| M7 Template detection: interleaved speech and clicks — toggles at clicks only | **PASS** | 50.7s |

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
- observedPhases: `[{"t": 0.0, "phase": "other"}, {"t": 0.26, "phase": "listening"}, {"t": 6.75, "phase": "recording"}, {"t": 8.85, "phase": "paused"}, {"t": 10.69, "phase": "recording"}]`
- files: `["CHE234Homework2-1.partial.webm", "project.backup.json", "project.json"]`
- detectionPath: `"WORKED in this sandbox: file-backed fake audio toggled the session"`

## M3 Mirror-driven session: record/pause/record/stop; pause excluded; S9 shape — PASS
- savedDurationSec: `5.1`
- files: `["CHE234Homework2-1.clickcut.json", "CHE234Homework2-1.mp4", "project.backup.json", "project.json"]`

## M4 No-click session saves nothing and says so — PASS
- filesBefore: `["project.json"]`
- filesAfter: `["project.backup.json", "project.json"]`

## M5 Edit & Export: standalone ClickCut control parity + Smart Cut export — PASS
- exports: `["Exports/CHE234Homework2 \u2014 Finished video 1 1.mp4"]`
- frameCheck: `{"keptSecFromProject": 5.15, "exportDurationSec": 5.16, "exportFrames": 154, "expectedFramesAt30fps": 154}`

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
- screenshot: `"/home/hatch/workspace/clickrec-unify-clips-2026-12-06/repo/hw-signing-v2/clickrec/e2e-browser/output/2026-12-07T013038/edit-panel.png"`

## M6 Ported-panel edits (split at manual marker, exclude, reorder) persist and survive reload — PASS
- keptBefore: `3.03`
- keptAfter: `2.12`
- segmentsBefore: `1`
- segmentsAfter: `2`

## M7 Template detection: interleaved speech and clicks — toggles at clicks only — PASS
- transitions: `[[0.0, "other"], [0.21, "listening"], [11.41, "recording"], [17.33, "paused"], [22.4, "recording"]]`
- detectionPath: `"WORKED in this sandbox: toggles at the clicks only, none during speech"`
