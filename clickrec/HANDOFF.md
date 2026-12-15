# ClickRec (`clickrec/`) — Complete Handoff Document

**Prepared for:** Muse Wonder (continuation handoff)  
**Repository:** `chetools/antigravity`  
**Branch:** `wip/clickrec` (branched from `main` at `b089888`)  
**Status:** Core engines (M1–M4) and the 49-test Playwright E2E harness are **complete and passing** (`169/169` Vitest unit tests, `tsc -b && vite build` clean, `6/6` E2E harness self-checks pass). **Remaining work:** M5 (React UI + repo root links) and M6 (running the 43 Playwright E2E tests against the completed UI + final verification).

---

## 1. Original User Requirements

Build a standalone PWA at `clickrec/` in `chetools/antigravity` — a dual-camera classroom Picture-in-Picture (PiP) recorder with live dog-training audio-clicker start/stop, following all conventions in `AGENTS.md`:

1. **Dual Camera + PiP Compositor**
   - Main laptop camera (`getUserMedia`) + secondary wide-room camera supporting:
     - **(a) Built-in WebRTC phone camera mode** (`?mode=phone` via one-scan QR code using PeerJS/public WebSocket signaling + serverless manual QR SDP fallback)
     - **(b) VDO.Ninja tab capture** (`getDisplayMedia`)
     - **(c) Second local camera / Continuity Camera**
   - Default layout: bottom-right 1/3 PiP with quick presets (**1/3 Bottom-Right**, **Swap**, **Main Only**, **Side-by-Side**) plus a toggleable freeform drag-and-resize PiP box saved in `localStorage` (`clickrec:pip-layout:v1`).
2. **Live Audio Clicker Start/Stop**
   - 4th-order Butterworth 5 kHz HPF + 5 ms envelope + 225 ms double-snap refractory DSP adapted from `clickcut/src/dsp/` inside an `AudioWorkletNode` on a selectable laptop/USB mic (browser AEC/NS/AGC disabled for detection, plus an optional phone audio mix toggle into recording only).
   - 3-second calibration step, live HPF level meter, and UI setting for **Single-Click** (with 1.5–2 s cooldown) vs. **Double-Click** trigger.
3. **Recording Modes & Storage**
   - Toggle between **(a) Clip-per-Click** (auto-saving `clip-001.mp4`, etc.) and **(b) Continuous + ClickCut-compatible marker JSON export** (`.clickcut.json`).
   - Prefer H.264 1080p30 / 720p30 toggle, Web Worker compositor timer, Screen Wake Lock, direct-to-disk streaming via File System Access API (`showDirectoryPicker`), and OPFS / Blob fallback.
4. **Classroom Feedback**
   - High-visibility red screen border + large `REC` timer readable from the blackboard, optional chime played outside recording, and live `RECORDING` status synced to the phone screen via WebRTC DataChannel (`clickrec-ctrl`).
5. **Repo Integration (`AGENTS.md`)**
   - Match `clickcut/`'s React 19 + Vite 6 + TypeScript + Tailwind v4 + Vitest setup.
   - Scoped PWA (`public/sw.js` with `CACHE_PREFIX = 'clickrec-'` and scope guard).
   - Link from `site/index.html` and `README.md`, add `deploy:clickrec` in root `package.json`.
   - Verify with `npm run test`, `npm run build`, and `npm run deploy:dry-run`.
   - **NEVER create `.github/workflows/` files.**

---

## 2. Verified Current State (Baseline)

All commands below were run and verified immediately before pushing `wip/clickrec`:

| Check | Command | Result |
|---|---|---|
| Unit Tests | `cd clickrec && npm run test` | **PASS** — 10 test files, **169/169 tests passed** |
| Production Build | `cd clickrec && npm run build` | **PASS** — `tsc -b && vite build` clean (`dist/` generated) |
| E2E Harness Self-Check | `python3 clickrec/e2e/run_e2e.py --selfcheck` | **PASS** — **6/6 live-Chromium & schema self-checks passed** |

### Milestone Progress

| Milestone | Scope | Status |
|---|---|---|
| **M1** | Scaffold, PWA (`icon.svg`, `manifest.webmanifest`, scoped `sw.js`), Tailwind v4, `src/types/clickrec.ts` | **DONE** (verified) |
| **M2** | DSP (`butterworth.ts`, `realtimeClicker.ts`, `clickerWorklet.ts`), `audioEngine.ts`, `triggerFsm.ts` + 53 unit tests | **DONE** (including all 8 adversarial Challenger fixes; 53/53 pass) |
| **M3** | `pipLayout.ts`, `compositorTimer.worker.ts`, `compositor.ts`, `cameraSources.ts`, `qrCodec.ts`, `signaling.ts` + 75 unit tests | **DONE** (including all 5 adversarial Challenger fixes; 75/75 pass) |
| **M4** | `mimeNegotiator.ts`, `recorderEngine.ts`, `storageSink.ts`, `clickcutExport.ts`, `wakeLock.ts` + 38 unit tests | **DONE** (verified; 38/38 pass) |
| **E2E Suite** | `clickrec/e2e/` opaque-box Playwright suite (43 tests across Tiers 1–4 + 6 self-checks), `TEST_INFRA.md`, `TEST_READY.md` | **DONE** (verified) |
| **M5** | **Desktop Studio UI (`src/App.tsx`, `src/components/*.tsx`), Phone UI (`?mode=phone`), & Repo Root Integration (`site/index.html`, `README.md`, `package.json`)** | **TODO (Start Here)** |
| **M6** | **Run 43 E2E tests (`python3 clickrec/e2e/run_e2e.py --tier all`), fix any integration issues, final `npm run test` + `npm run build` + `npm run deploy:dry-run`** | **TODO** |

---

## 3. Existing Codebase & Ready-to-Use Engine APIs

Do **not** rewrite M1–M4 modules unless an E2E test uncovers a real bug. All engine contracts are already implemented, typed in `clickrec/src/types/clickrec.ts`, and unit-tested:

### M1 — Scaffold & PWA
- `clickrec/vite.config.ts` — `base: process.env.VITE_BASE_PATH || './'` already configured for `/antigravity/clickrec/` subpath builds.
- `clickrec/public/sw.js` — `CACHE_PREFIX = 'clickrec-'` with scope-filtered `fetch` and `activate` handlers (preserves sibling `clickcut-` caches).
- `clickrec/public/manifest.webmanifest` & `clickrec/public/icon.svg` — PWA manifest and icon ready.
- `clickrec/src/main.tsx` — Production `./sw.js` registration already wired.
- `clickrec/src/types/clickrec.ts` — All shared types (`PipPreset`, `PipLayoutState`, `TriggerMode`, `RecordingMode`, `ResolutionPreset`, `SecondarySourceKind`, `StorageTier`, `ClickerDetection`, `ClickerTelemetry`, `CalibrationResult`, `PhoneStatusPacket`, `ContinuousMarker`, `SavedClipRecord`, `ClickCutSerializedSession`, `RESOLUTION_PRESETS`).

### M2 — Audio Clicker DSP & Trigger FSM
- `clickrec/src/dsp/butterworth.ts` — `ButterworthHighPass4th` (4th-order Butterworth HPF, default 5 kHz).
- `clickrec/src/dsp/realtimeClicker.ts` — `RealtimeClickerDetector`, `calibrateFromPcm(pcm, sampleRate)`.
- `clickrec/src/dsp/clickerWorklet.ts` — `AudioWorkletProcessor` (`clicker-processor`) bundled via Vite `?worker&url`.
- `clickrec/src/audio/audioEngine.ts` — `AudioEngine`:
  - `init(micDeviceId?)`, `setMicDevice(deviceId)`, `setPhoneAudioStream(stream | null)`, `setPhoneAudioMixEnabled(enabled)`
  - `updateDetectorConfig(partial)`, `playChime('start' | 'stop' | 'marker')` (routed strictly to `AudioContext.destination`, never to recording destination, with 350 ms worklet mute gate)
  - `captureCalibrationPcm(durationMs = 3000)` → `{ pcm, sampleRate }`
  - `getRecordingAudioTrack()`, `onClick(cb)`, `onTelemetry(cb)`, `dispose()`
- `clickrec/src/core/triggerFsm.ts` — `TriggerFsm`:
  - `onClick(nowMs)` → `{ triggered, reason: 'triggered' | 'disarmed' | 'cooldown' | 'awaiting-second' }`
  - `setConfig({ mode, cooldownMs, doubleClickWindowMs, armed })`, `getState()`, `reset()`

### M3 — PiP Compositor, Camera Sources & WebRTC Phone
- `clickrec/src/layout/pipLayout.ts` — `DEFAULT_PIP_LAYOUT`, `PIP_LAYOUT_STORAGE_KEY = 'clickrec:pip-layout:v1'`, `clampNormalizedRect`, `loadPipLayout`, `savePipLayout`, `computeLayoutDraws`, `hitTestPipBox`.
- `clickrec/src/workers/compositorTimer.worker.ts` — 30 Hz background-safe Web Worker timer.
- `clickrec/src/video/compositor.ts` — `PipCompositor` (`attachCanvas`, `setSources`, `setLayout`, `setResolution`, `start`, `stop`, `getStream`).
- `clickrec/src/sources/cameraSources.ts` — `listMediaDevices`, `openMainCamera`, `openSecondCamera`, `openDisplayTabCapture`, `stopStream`.
- `clickrec/src/webrtc/qrCodec.ts` — `encodeSdpPayload`, `decodeSdpPayload` (`CR1:` deflate-raw + base64url, `CR0:` uncompressed fallback), `buildPhoneConnectUrl`, `parsePhoneConnectUrl`.
- `clickrec/src/webrtc/signaling.ts`:
  - `PhoneHostSession`: `startPeerJs(customServer?)`, `createManualOffer()`, `acceptManualAnswer(encoded)`, `sendStatus(packet)`, `onRemoteStream(cb)`, `onConnectionState(cb)`, `dispose()`.
  - `PhoneClientSession`: `connectPeerJs(hostPeerId, stream, customServer?)`, `acceptManualOfferAndCreateAnswer(encoded, stream)`, `replaceStream(stream)`, `onStatus(cb)`, `onConnectionState(cb)`, `dispose()`.

### M4 — Recorder, 3-Tier Storage, ClickCut Export & Wake Lock
- `clickrec/src/recording/mimeNegotiator.ts` — `negotiateRecorderMime()`, `formatClipFilename(clipIndex, extension)`.
- `clickrec/src/storage/storageSink.ts` — `StorageSinkManager` (`pickDirectory`, `getActiveTier`, `getDirectoryName`, `openRecordingFile`, `writeSmallTextFile`).
- `clickrec/src/recording/recorderEngine.ts` — `RecorderEngine` (`startRecording`, `stopRecording`, `isRecording`).
- `clickrec/src/export/clickcutExport.ts` — `buildClickCutProjectJson({ filename, fileSize, durationSec, markers, hpfCutoffHz, sensitivity })` → `ClickCutSerializedSession` (validates against `clickrec/e2e/clickcut_schema.py`).
- `clickrec/src/utils/wakeLock.ts` — `WakeLockManager` (`acquire`, `release`, `isActive`).

---

## 4. Step-by-Step Plan for Muse Wonder to Complete ClickRec

### Step 1: Implement M5 — Desktop Studio & Phone UI

Replace the placeholder `clickrec/src/App.tsx` and build the UI components under `clickrec/src/components/`.

**Recommended component breakdown (per `PROJECT.md`):**
1. `clickrec/src/App.tsx`
   - Parse `window.location.href` via `parsePhoneConnectUrl()` on boot.
   - If `isPhoneMode` is true → render `<PhoneCameraView initialPeerId={peerId} customServer={customServer} />`.
   - Otherwise → render the Desktop Studio coordinating `PipCompositor`, `AudioEngine`, `TriggerFsm`, `PhoneHostSession`, `StorageSinkManager`, `RecorderEngine`, and `WakeLockManager`.
   - Acquire `WakeLockManager` when armed or recording (and in Phone mode).
   - Broadcast `PhoneStatusPacket` over `PhoneHostSession.sendStatus()` on state changes and at 1 Hz while recording.
   - Clean up streams, worklets, PeerJS/RTCPeerConnection sessions, and Wake Lock on unmount.
2. `clickrec/src/components/NativeDialog.tsx`
   - Accessible `<dialog>` modal wrapper (`showModal()` / `close()`, backdrop click & Escape handling, `role="dialog"`).
3. `clickrec/src/components/PreviewStage.tsx`
   - Renders the `<canvas>` attached to `PipCompositor` (`aria-label="PiP preview canvas"`).
   - 4 quick preset buttons: **1/3 Bottom-Right**, **Swap**, **Main Only**, **Side-by-Side**.
   - **Freeform** toggle (`role="switch"` or `checkbox` / `button`) enabling pointer drag & 4-corner resize overlay (`hitTestPipBox`, `clampNormalizedRect`) persisted via `savePipLayout` / `loadPipLayout` (`clickrec:pip-layout:v1`).
4. `clickrec/src/components/SourcePanel.tsx`
   - **Main Camera** `<select>` (`<label>` "Main Camera") with hot-plug `navigator.mediaDevices.addEventListener('devicechange', ...)`.
   - Clear `role="alert"` error banner if camera permission is denied (`NotAllowedError`) or no camera is found (`NotFoundError` / empty device list).
   - **Secondary Source** selector tabs/buttons: **None**, **Phone (WebRTC)**, **VDO.Ninja Tab**, **2nd Local Camera**.
   - In **2nd Local Camera** mode: `<select>` labeled "2nd Camera", showing a `role="alert"` duplicate-device warning if the same `deviceId` as Main Camera is chosen.
   - In **VDO.Ninja Tab** mode: "Capture Tab" button calling `openDisplayTabCapture(onEnded)` and cleanly detaching when the shared tab ends or user cancels (`AbortError`/`NotAllowedError`).
   - In **Phone (WebRTC)** mode: "Connect Phone" button opening `PhoneConnectModal`, plus live connection status badge.
5. `clickrec/src/components/PhoneConnectModal.tsx`
   - Two tabs:
     - **One-Scan QR (PeerJS):** Calls `hostSession.startPeerJs(customServer?)`, renders QR code (via `qrcode.toDataURL`) for `buildPhoneConnectUrl(...)`, shows copyable URL, plus collapsible optional custom PeerServer host/port/path fields.
     - **Manual QR SDP (Serverless):** "Generate Offer" button (`hostSession.createManualOffer()`), displays Offer QR + readonly copyable `CR1:`/`CR0:` textarea, Answer paste `<textarea>` + optional camera QR scanner (`jsqr` / `BarcodeDetector`), and "Apply Answer" button (`hostSession.acceptManualAnswer()`). Invalid/corrupt SDP displays a `role="alert"` error without crashing.
6. `clickrec/src/components/ClickerPanel.tsx`
   - **Microphone** `<select>` (labeled "Microphone") opening mic with AEC/NS/AGC disabled via `AudioEngine`.
   - **Mix Phone Audio** toggle (`role="switch"` / `checkbox`) controlling `audioEngine.setPhoneAudioMixEnabled(...)`.
   - **Live HPF Level Meter** (`role="meter"`, `aria-label="HPF clicker level"`, `aria-valuenow`, threshold tick, crest factor & cooldown badge) fed by `audioEngine.onTelemetry(...)`.
   - **Calibrate (3s)** button opening `CalibrationModal`.
   - **Trigger Mode**: **Single-Click** (with cooldown slider `1500–2000 ms`, default `1750 ms`) vs. **Double-Click**.
   - **Arm Clicker** toggle (`role="switch"` or button) controlling `TriggerFsm` `armed` state.
   - **Chime** toggle (`role="switch"` / `checkbox`) enabling/disabling out-of-recording Web Audio start/stop/marker chime.
7. `clickrec/src/components/CalibrationModal.tsx`
   - Guided 3-second calibration inside `NativeDialog`: "Start Calibration" button → 3 s countdown capturing PCM via `audioEngine.captureCalibrationPcm(3000)` → runs `calibrateFromPcm(pcm, sampleRate)` → displays recommended cutoff Hz, sensitivity, baseline floor → **Apply**, **Retry**, and **Cancel** (cancelling mid-capture cleanly aborts without throwing).
8. `clickrec/src/components/RecordingPanel.tsx`
   - **Recording Mode**: **Clip-per-Click** vs. **Continuous**.
   - **Resolution**: **1080p30** vs. **720p30** (MUST be `disabled` while recording!).
   - **Storage**: "Choose Folder" button calling `storageSink.pickDirectory()` (gracefully falling back on `AbortError` / cancel), plus visible storage tier badge (`File System`, `OPFS`, or `Blob Download`).
   - **Start Recording** / **Stop Recording** button (and **Add Marker** button in Continuous mode).
   - **Saved Clips Tray**: Lists recorded clips (`clip-001.mp4`/`.webm`, duration, size, storage tier, download link if Blob). In Continuous mode, includes **Export `.clickcut.json`** button/link generating `buildClickCutProjectJson(...)` (even when 0 markers were recorded, `takes[0].segments` is populated).
9. `clickrec/src/components/ClassroomFeedbackHud.tsx`
   - When recording: renders a full-viewport `pointer-events: none` thick high-visibility red border (`border-8` / `10px` red) and a large high-contrast `REC` badge + `MM:SS` (`tabular-nums`) timer + clip/marker counter readable from across a classroom.
10. `clickrec/src/components/PhoneCameraView.tsx` (`?mode=phone`)
    - Minimal, mobile-first full-screen viewfinder (`<video playsInline muted autoPlay>`), defaulting to rear camera (`facingMode: { ideal: 'environment' }`).
    - **Flip Camera** button toggling front/rear camera and calling `clientSession.replaceStream(newStream)`.
    - Auto-connects via PeerJS if `?peer=<id>` is present; also provides a **Manual QR SDP** drawer/tab to paste or scan the host's Offer (`CR1:`/`CR0:`), generate an Answer QR + copyable textarea (`acceptManualOfferAndCreateAnswer`), and display `role="alert"` on invalid SDP.
    - Displays live connection status (`Standby` / `Connecting` / `Connected`) and full-screen high-visibility red **RECORDING** border + `REC` + `MM:SS` timer when `PhoneStatusPacket.recording === true`.

> **IMPORTANT — E2E Selector Contract:**  
> Before writing UI components, read `clickrec/e2e/selectors.py` in full. The 43 E2E tests are strictly opaque-box and locate controls by accessible ARIA roles, `<label>`s, and visible text (with `data-testid` fallbacks). Using clear semantic `<label>`s, `<button>`, `role="switch"`, `role="meter"`, `role="alert"`, `<dialog>`, and matching `data-testid` attributes from `selectors.py` will ensure clean E2E passage.

---

### Step 2: Repo Root Integration (Required by `AGENTS.md` & E2E Tier 1 `E1`)

1. **`site/index.html`** — Add a ClickRec card inside `<ul class="project-list">` linking to `./clickrec/` (matching the ClickCut and Liquid-Level Estimator cards).
2. **`README.md`** — Document `clickrec/` in the Applications table/list and development/deployment commands.
3. **`package.json` (repo root)** — Add script:
   ```json
   "deploy:clickrec": "bash scripts/deploy-gh-pages.sh --only hub --only clickrec"
   ```

---

### Step 3: M6 Verification & E2E Pass

Run all checks in order:

```bash
# 1. Unit tests (must stay 100% green; add any UI/helper tests as needed)
cd /home/antigravity/chetools/antigravity/clickrec
npm run test

# 2. Strict TypeScript & Vite production build
npm run build

# 3. Full opaque-box Playwright E2E suite (43 tests across Tiers 1–4)
cd /home/antigravity/chetools/antigravity
python3 clickrec/e2e/run_e2e.py --tier all

# 4. Monorepo subpath build & dry-run deployment verification
npm run deploy:dry-run
```

For targeted E2E debugging while iterating on M5:
```bash
python3 clickrec/e2e/run_e2e.py --tier 1
python3 clickrec/e2e/run_e2e.py --filter "test_t3_phone_manual_sdp"
```

---

### Step 4: Final Cleanup & Merge to `main` / Deploy

Before merging `wip/clickrec` into `main`:
1. Confirm **zero** `.github/workflows/` files exist (`AGENTS.md` rule 1).
2. Confirm no `node_modules/`, `dist/`, `__pycache__/`, `.agents/`, or scratch screenshots are tracked in git.
3. Decide whether to remove temporary planning/handoff files (`PROJECT.md`, `TEST_INFRA.md`, `TEST_READY.md`, `clickrec/HANDOFF.md`) before merging to `main` (keep `clickrec/e2e/` if desired, or keep repo root tidy).
4. Merge to `main`, push `main`, and if the user asks to deploy live, run:
   ```bash
   npm run deploy -- --only hub --only clickrec
   ```

---

## 5. Key Reference Files in This Branch

- `AGENTS.md` — Mandatory repository conventions
- `PROJECT.md` — Full architecture, 21-feature inventory (`A1`–`E1`), and interface contracts
- `TEST_INFRA.md` — Playwright E2E harness architecture & mock/fake-media details
- `TEST_READY.md` — Complete 43-test E2E catalog mapped to features `A1`–`E1`
- `clickrec/e2e/selectors.py` — Accessible-first selector registry for M5 UI controls
- `clickcut/src/types/project.ts` — Upstream ClickCut `.clickcut.json` schema reference
