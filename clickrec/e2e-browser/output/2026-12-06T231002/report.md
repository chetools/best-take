# ClickRec browser battery — run 2026-12-06T231002

App build: /home/hatch/workspace/clickrec-unify-clips-2026-12-06/repo/hw-signing-v2/clickrec/dist served locally; headless Chromium, fake media devices,
OPFS-backed picker stub (see README.md).

| Scenario | Result | Time |
|---|---|---|
| S1 No folder: Start disabled with reason (both modes) | **PASS** | 3.9s |
| S2 Restored-folder trap: blocked until picker is used; cancel keeps it blocked | **PASS** | 8.0s |
| S3 Happy path Continuous: named MP4, project.json, audio+video tracks | **PASS** | 9.8s |
| S4 Audio without arming the clicker | **PASS** | 11.6s |
| S5 Clip mode: unified naming/counter; clip/homework separation (current behaviour) | **PASS** | 7.0s |
| S6 Folder switching: A intact, B becomes current | **PASS** | 11.7s |
| S7 Delete: file moves to Deleted/, stays gone after reload | **PASS** | 11.1s |
| S8 Edit & Export + standalone ClickCut control parity (parity expected to fail) | **FAIL** | 14.7s |
| S9 Reload persistence: takes listed, counter continues | **PASS** | 14.4s |
| S10 Round trip: edit saved to project.json, present after reopen, changeable again | **PASS** | 18.9s |

## S1 No folder: Start disabled with reason (both modes) — PASS

## S2 Restored-folder trap: blocked until picker is used; cancel keeps it blocked — PASS

## S3 Happy path Continuous: named MP4, project.json, audio+video tracks — PASS
- tracks: `["video:h264"]`
- audioAssertion: `"SANDBOX-LIMITED: this Chromium cannot encode AAC (WebCodecs mp4a.40.2 unsupported), so the closed MP4 is video-only here although the app requests AAC audio in conversion. Capture side proven by ffprobe of a raw WebM recorded from the same fake devices."`
- rawCaptureTracks: `["video:vp9", "audio:opus"]`
- files: `["CHE234Homework2-1.clickcut.json", "CHE234Homework2-1.mp4", "project.backup.json", "project.json"]`

## S4 Audio without arming the clicker — PASS
- tracks: `["video:h264"]`
- audioAssertion: `"SANDBOX-LIMITED: this Chromium cannot encode AAC (WebCodecs mp4a.40.2 unsupported), so the closed MP4 is video-only here although the app requests AAC audio in conversion. Capture side proven by ffprobe of a raw WebM recorded from the same fake devices."`
- rawCaptureTracks: `["video:vp9", "audio:opus"]`
- waveformAmberPixels: `1278`

## S5 Clip mode: unified naming/counter; clip/homework separation (current behaviour) — PASS
- note: `"CURRENT-BEHAVIOUR: clip is in Saved Clips only, not in the homework recordings panel. The user has challenged this separation ('some videos appear to have been lost')."`

## S6 Folder switching: A intact, B becomes current — PASS

## S7 Delete: file moves to Deleted/, stays gone after reload — PASS

## S8 Edit & Export + standalone ClickCut control parity (parity expected to fail) — FAIL

Failure: Control parity with standalone ClickCut fails: 25 missing, 3 partial (see parity list)
- exports: `["Exports/CHE234Homework2 \u2014 Finished video 1.mp4"]`

Control parity vs standalone ClickCut:

| Control | In combined Edit panel |
|---|---|
| Add Takes (file/folder ingest of arbitrary videos) | MISSING |
| Load Demo Takes | MISSING |
| Trimmed Preview ON/OFF toggle | MISSING |
| Undo | MISSING |
| Redo | MISSING |
| Rules (click-detection settings: segment rule, padding mode, padding times) | MISSING |
| Load Project (.clickcut.json import) | MISSING |
| Save Project (.clickcut.json export) | MISSING |
| Keyboard Shortcuts dialog | MISSING |
| Takes bin: drag-handle reorder of takes | MISSING |
| Takes bin: remove a take from the bin | MISSING |
| Takes bin: sort mode (OBS Date / Modified / Manual) | MISSING |
| Preview: play/pause, prev/next take, frame step, speed, mute, volume | partial (native <video> controls only) |
| Master (stitched) timeline strip | MISSING |
| Waveform editor canvas for the selected take | MISSING |
| Sensitivity slider (click detection) | MISSING |
| Waveform zoom in/out + Fit | MISSING |
| Add Marker button | partial (marker add exists only as the M keyboard shortcut) |
| Delete Pin button for a selected marker | partial (marker delete exists only as the D/Delete key) |
| Reset Auto (recompute auto markers) | MISSING |
| Sample a Click (calibration from a waveform slice) | MISSING |
| Segment keep/cut toggle strip | MISSING |
| Waveform pan slider when zoomed | MISSING |
| Export modal: mode choice (Smart Cut / Compatibility / Native Scripts) | MISSING |
| Export modal: quality choice (High source-matched / Medium) | MISSING |
| Export modal: delivery choice (Direct to Disk / Browser Download) | MISSING |
| Export modal: Download Bundle (.zip) | MISSING |
| Export modal: pre-flight compatibility / GOP check | MISSING |
- parityPass: `false`
- parityMissing: `["Add Takes (file/folder ingest of arbitrary videos)", "Load Demo Takes", "Trimmed Preview ON/OFF toggle", "Undo", "Redo", "Rules (click-detection settings: segment rule, padding mode, padding times)", "Load Project (.clickcut.json import)", "Save Project (.clickcut.json export)", "Keyboard Shortcuts dialog", "Takes bin: drag-handle reorder of takes", "Takes bin: remove a take from the bin", "Takes bin: sort mode (OBS Date / Modified / Manual)", "Master (stitched) timeline strip", "Waveform editor canvas for the selected take", "Sensitivity slider (click detection)", "Waveform zoom in/out + Fi`
- parityPartial: `["Preview: play/pause, prev/next take, frame step, speed, mute, volume", "Add Marker button", "Delete Pin button for a selected marker"]`
- screenshot: `"/home/hatch/workspace/clickrec-unify-clips-2026-12-06/repo/hw-signing-v2/clickrec/e2e-browser/output/2026-12-06T231002/edit-panel.png"`

## S9 Reload persistence: takes listed, counter continues — PASS

## S10 Round trip: edit saved to project.json, present after reopen, changeable again — PASS
- timelineAfterReAdd: `["take-mxcgh9cc-2-8ef720c6", "take-mxcghcoj-3-9aeb92ce"]`
