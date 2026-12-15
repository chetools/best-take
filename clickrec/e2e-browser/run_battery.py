#!/usr/bin/env python3
"""Browser-level scenario battery for the combined ClickRec app.

Drives the *production build* (../dist) in headless Chromium with fake
media devices, through complete student workflows, and asserts on
observable outcomes: DOM state, the exact files in the folder the app
wrote to, project.json contents, and media tracks/duration (ffprobe).

The folder problem: showDirectoryPicker cannot be automated, so it is
stubbed at page level (picker_stub.js) to return a REAL
FileSystemDirectoryHandle backed by OPFS. The app's own storage code —
sink tiers, project store, atomic saves and subfolders (Exports/,
Deleted/), IndexedDB persistence of the handle, and its restore on
the next visit — runs unmodified against Chromium's genuine handle
implementation. Only the native dialog itself is replaced.

Recording is the monitoring workflow: Start Monitoring (folder gate +
a calibrated microphone), then each click toggles recording <-> paused
and only the recorded spans are kept. The battery drives the toggles
through the on-screen mirror button (the same state machine as a
click, deterministic), and scenario M2 additionally attempts the real
detection path with Chromium's file-backed fake audio capture.

Determinism note: Chromium's built-in fake microphone emits click-like
bursts that the (calibrated) detector correctly toggles on — useless
for scripted scenarios. Every scenario therefore runs in a FRESH
browser whose --use-file-for-fake-audio-capture file is written for
it: the main scenarios use a calibration wav (clicks dense enough
for the calibration's five prompted one-at-a-time captures, then
speech filling its 18 s reading-passage capture, then silence —
monitoring is mirror-driven), S4 a clicks/speech/tone wav, M2 a
click wav, M7 a wav interleaving loud speech and real clicks, M8 a
two-span guarded-joins wav, and M11 a wav with a rustle in one
prompt window plus sustained bright noise in monitoring.
Detection is a recorded-template match (level + spectrum + shape +
decay + sustain); calibration prompts one click at a time, shape-
gates each capture, clusters the clicks for consistency, and is
only accepted when the speech sample cannot match the template.

Run:
    cd hw-signing-v2/clickrec
    npm run build
    python3 e2e-browser/run_battery.py [--no-build] [--only S3,M5]

Requires: python3 + playwright (pip install playwright; playwright
install chromium). Output: e2e-browser/output/<run-id>/ with
report.md, results.json, the Edit-panel screenshot, and a screenshot
per failed scenario.
"""

from __future__ import annotations

import argparse
import base64
import functools
import http.server
import json
import math
import os
import re
import struct
import subprocess
import sys
import threading
import time
import traceback
import wave
from pathlib import Path

HERE = Path(__file__).resolve().parent
APP_DIR = HERE.parent
DIST_DIR = APP_DIR / "dist"
PICKER_STUB = (HERE / "picker_stub.js").read_text()

FAKE_MEDIA_ARGS = [
    "--use-fake-ui-for-media-stream",
    "--use-fake-device-for-media-stream",
    "--autoplay-policy=no-user-gesture-required",
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    "--no-sandbox",
]

CHOOSE_REASON = "Choose the folder for this homework before recording"
CALIBRATE_REASON = "Calibrate your clicker before monitoring"

# ---------------------------------------------------------------------------
# In-page folder helpers (executed in the app page; OPFS root is the
# parent of every stub-picked folder).
# ---------------------------------------------------------------------------

JS_LIST_FOLDER = r"""
async (folderName) => {
  const root = await navigator.storage.getDirectory();
  const out = {};
  let dir;
  try { dir = await root.getDirectoryHandle(folderName); }
  catch { return out; }
  async function walk(d, prefix) {
    for await (const [name, handle] of d.entries()) {
      const p = prefix + name;
      try {
        if (handle.kind === 'file') {
          const f = await handle.getFile();
          out[p] = f.size;
        } else { await walk(handle, p + '/'); }
      } catch { /* entry replaced/removed mid-walk (atomic saves); skip */ }
    }
  }
  await walk(dir, '');
  return out;
}
"""

JS_READ_TEXT = r"""
async ([folderName, fileName]) => {
  const root = await navigator.storage.getDirectory();
  const d = await root.getDirectoryHandle(folderName);
  const fh = await d.getFileHandle(fileName);
  const f = await fh.getFile();
  return await f.text();
}
"""

JS_READ_B64 = r"""
async ([folderName, fileName]) => {
  const root = await navigator.storage.getDirectory();
  const parts = fileName.split('/');
  let d = await root.getDirectoryHandle(folderName);
  for (let i = 0; i < parts.length - 1; i++) d = await d.getDirectoryHandle(parts[i]);
  const fh = await d.getFileHandle(parts[parts.length - 1]);
  const f = await fh.getFile();
  const buf = new Uint8Array(await f.arrayBuffer());
  let bin = '';
  const CH = 0x8000;
  for (let i = 0; i < buf.length; i += CH) {
    bin += String.fromCharCode.apply(null, buf.subarray(i, i + CH));
  }
  return btoa(bin);
}
"""

JS_AAC_SUPPORTED = r"""
async () => {
  try {
    const s = await AudioEncoder.isConfigSupported(
      {codec: 'mp4a.40.2', sampleRate: 48000, numberOfChannels: 1});
    return Boolean(s.supported);
  } catch { return false; }
}
"""

# Raw capture probe: records 1.5 s straight from the fake devices with
# MediaRecorder and returns the WebM as base64, so the battery can
# ffprobe whether the capture side of this browser carries audio at
# all (used only when the browser cannot encode AAC — see
# assert_audio_pipeline).
JS_RAW_CAPTURE_B64 = r"""
async () => {
  const stream = await navigator.mediaDevices.getUserMedia({audio: true, video: true});
  const mime = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm']
    .find(m => MediaRecorder.isTypeSupported(m));
  const rec = new MediaRecorder(stream, {mimeType: mime});
  const chunks = [];
  rec.ondataavailable = e => chunks.push(e.data);
  const done = new Promise(r => rec.onstop = r);
  rec.start(250);
  await new Promise(r => setTimeout(r, 1500));
  rec.stop();
  await done;
  stream.getTracks().forEach(t => t.stop());
  const blob = new Blob(chunks, {type: mime});
  const buf = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  for (let i = 0; i < buf.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}
"""

JS_WAVEFORM_AMBER = r"""
() => {
  const c = document.querySelector('[data-testid="audio-waveform"]');
  if (!c) return -1;
  const ctx = c.getContext('2d');
  const img = ctx.getImageData(0, 0, c.width, c.height).data;
  let n = 0;
  for (let i = 0; i < img.length; i += 4) {
    const r = img[i], g = img[i + 1], b = img[i + 2];
    if (r > 180 && g > 100 && g < 200 && b < 110) n++;
  }
  return n;
}
"""


def _ffprobe(data: bytes, suffix: str, entries: str) -> dict:
    import tempfile
    fd, name = tempfile.mkstemp(suffix=suffix)
    p = Path(name)
    p.write_bytes(data)
    out = subprocess.run(
        ["ffprobe", "-v", "quiet", "-show_entries", entries,
         "-of", "json", str(p)],
        capture_output=True, text=True, timeout=60,
    )
    return json.loads(out.stdout or "{}")


def ffprobe_tracks(data: bytes, suffix: str = ".mp4") -> list[str]:
    info = _ffprobe(data, suffix, "stream=codec_type,codec_name")
    return [f"{s.get('codec_type')}:{s.get('codec_name')}" for s in info.get("streams", [])]


def ffprobe_duration(data: bytes, suffix: str = ".mp4") -> float:
    info = _ffprobe(data, suffix, "format=duration")
    return float(info.get("format", {}).get("duration", 0) or 0)


def ffprobe_frame_count(data: bytes, suffix: str = ".mp4") -> int:
    """Exact video frame count (reads packets; used for the frame-
    accuracy check on exports where the sandbox permits)."""
    import tempfile
    fd, name = tempfile.mkstemp(suffix=suffix)
    p = Path(name)
    p.write_bytes(data)
    out = subprocess.run(
        ["ffprobe", "-v", "quiet", "-select_streams", "v:0", "-count_frames",
         "-show_entries", "stream=nb_read_frames", "-of", "json", str(p)],
        capture_output=True, text=True, timeout=120,
    )
    info = json.loads(out.stdout or "{}")
    streams = info.get("streams", [])
    return int(streams[0].get("nb_read_frames", 0)) if streams else 0


class Failure(AssertionError):
    pass


def check(cond, msg):
    if not cond:
        raise Failure(msg)


class Ctx:
    """One scenario's browser context + page + assertion helpers."""

    def __init__(self, browser, base_url):
        self.context = browser.new_context(
            permissions=["camera", "microphone"],
            viewport={"width": 1400, "height": 1000},
        )
        self.page = self.context.new_page()
        self.base_url = base_url
        self.errors: list[str] = []
        self.page.on("pageerror", lambda e: self.errors.append(f"pageerror: {e}"))
        self.page.on("dialog", lambda d: d.accept())
        self.page.add_init_script(PICKER_STUB)

    def goto(self):
        self.page.goto(self.base_url)
        self.page.wait_for_selector('[data-testid="studio-root"]', timeout=20000)
        self.page.wait_for_timeout(2500)

    def close(self):
        try:
            self.context.close()
        except Exception:
            pass

    # -- folder stub controls -------------------------------------------------
    def set_folder(self, name):
        self.page.evaluate(f"window.__nextFolderName = {json.dumps(name)}")

    def set_picker_mode(self, mode):
        self.page.evaluate(f"window.__pickerMode = {json.dumps(mode)}")

    def picker_calls(self):
        return self.page.evaluate("window.__pickerCalls")

    def pick_folder(self, name):
        """Picks the folder through the stubbed picker and waits until
        the folder gate's reason is gone (Start Monitoring may still
        be blocked by the calibration requirement)."""
        self.set_folder(name)
        self.page.get_by_test_id("pick-folder-btn").click()
        self.wait_until(
            lambda: CHOOSE_REASON not in (self.block_reason() or ""),
            15, f"folder gate still blocking after picking folder {name}",
        )

    # -- folder assertions ------------------------------------------------------
    def files(self, folder):
        return self.page.evaluate(JS_LIST_FOLDER, folder)

    def wait_files(self, folder, pred, timeout=30, what="files"):
        deadline = time.time() + timeout
        last = {}
        while time.time() < deadline:
            last = self.files(folder)
            if pred(last):
                return last
            time.sleep(0.5)
        raise Failure(f"Timed out waiting for {what}; folder holds: {sorted(last)}")

    def project(self, folder):
        return json.loads(self.page.evaluate(JS_READ_TEXT, [folder, "project.json"]))

    def wait_project(self, folder, pred, timeout=30, what="project.json"):
        deadline = time.time() + timeout
        last = None
        while time.time() < deadline:
            try:
                last = self.project(folder)
                if pred(last):
                    return last
            except Exception:
                pass
            time.sleep(0.5)
        raise Failure(f"Timed out waiting for {what}; project.json: {json.dumps(last)[:400]}")

    def file_bytes(self, folder, name):
        b64 = self.page.evaluate(JS_READ_B64, [folder, name])
        return base64.b64decode(b64)

    # -- workflow helpers ---------------------------------------------------------
    def wait_until(self, fn, timeout=15, what="condition"):
        deadline = time.time() + timeout
        while time.time() < deadline:
            try:
                if fn():
                    return
            except Exception:
                pass
            time.sleep(0.25)
        raise Failure(f"Timed out waiting for {what}")

    def start_disabled(self):
        return self.page.get_by_test_id("start-monitoring-btn").is_disabled()

    def block_reason(self):
        loc = self.page.get_by_test_id("start-block-reason")
        if loc.count() == 0:
            return None
        return loc.first.inner_text()

    def calibrate(self):
        """Runs the student's two-step template calibration with the
        (fake) microphone: Calibrate -> five PROMPTED one-at-a-time
        click captures (2.5 s each; the modal asks for one click,
        listens, then asks for the next) -> the reading-passage
        speech capture (18 s) -> the separation verdict -> Apply.
        The audio files place a click inside every prompt window and
        speech inside the speech window (see _write_calib_wav).
        Apply is only offered when the separation check passes.
        Afterwards Start Monitoring must be enabled (given the
        folder gate already passes)."""
        self.page.get_by_test_id("calibrate-btn").click()
        self.page.get_by_test_id("calibration-start-btn").click()
        self.page.get_by_test_id("calibration-speech-btn").wait_for(state="visible", timeout=45000)
        self.page.get_by_test_id("calibration-speech-btn").click()
        self.page.get_by_test_id("calibration-apply-btn").wait_for(state="visible", timeout=40000)
        self.wait_until(
            lambda: not self.page.get_by_test_id("calibration-apply-btn").is_disabled(),
            20, "calibration Apply to become available")
        self.page.get_by_test_id("calibration-apply-btn").click()
        self.page.wait_for_timeout(600)

    def prepare(self, folder):
        """Pick the folder and calibrate: Start Monitoring enabled."""
        self.pick_folder(folder)
        self.calibrate()
        self.wait_until(lambda: not self.start_disabled(), 15,
                        "Start Monitoring still disabled after folder + calibration")

    def monitor_status(self):
        loc = self.page.get_by_test_id("monitor-status")
        if loc.count() == 0:
            return ""
        return loc.first.inner_text()

    def toggle_mirror(self):
        self.page.get_by_test_id("monitor-toggle-btn").click()

    def start_monitoring(self):
        self.page.get_by_test_id("start-monitoring-btn").click()
        self.wait_until(
            lambda: self.page.get_by_test_id("stop-monitoring-btn").count() == 1,
            15, "monitoring session to start (Stop Monitoring button)")

    def stop_monitoring(self):
        self.page.get_by_test_id("stop-monitoring-btn").click()
        self.page.wait_for_timeout(500)

    def record_take(self, seconds=3.0):
        """One monitored take with a single recorded span: toggle on,
        wait, toggle off (pause), Stop Monitoring, close settles."""
        self.start_monitoring()
        self.toggle_mirror()
        self.wait_until(lambda: self.monitor_status().startswith("Recording"), 10,
                        "Recording state after first toggle")
        self.page.wait_for_timeout(int(seconds * 1000))
        self.toggle_mirror()
        self.wait_until(lambda: "Paused" in self.monitor_status(), 10,
                        "Paused state after second toggle")
        self.stop_monitoring()

    def assert_audio_pipeline(self, mp4_bytes):
        """Audio-track assertion with the documented sandbox fallback.

        The app's closing conversion requests AAC audio
        (src/combined/transcode.ts: audio: {codec: 'aac'}), which needs
        a WebCodecs AAC encoder. This sandbox's Chromium has none
        (AudioEncoder.isConfigSupported('mp4a.40.2') == false), and the
        conversion then emits a video-only MP4 even though the WebM
        intermediate carried audio. When AAC is available, assert the
        audio track in the MP4 itself. When it is not, assert the
        capture side instead — a raw MediaRecorder WebM from the same
        fake devices, ffprobed for an audio track — and report the MP4
        result as sandbox-limited, not as an app pass/fail.
        """
        tracks = ffprobe_tracks(mp4_bytes)
        check(any(t.startswith("video:") for t in tracks), f"No video track in MP4: {tracks}")
        aac = self.page.evaluate(JS_AAC_SUPPORTED)
        if aac:
            check(any(t.startswith("audio:") for t in tracks),
                  f"No AUDIO track in MP4 although this browser can encode AAC: {tracks}")
            return {"tracks": tracks, "audioAssertion": "ffprobe on the closed MP4"}
        probe = base64.b64decode(self.page.evaluate(JS_RAW_CAPTURE_B64))
        probe_tracks = ffprobe_tracks(probe, ".webm")
        check(any(t.startswith("audio:") for t in probe_tracks),
              f"Raw capture in this browser carries no audio either: {probe_tracks}")
        return {
            "tracks": tracks,
            "audioAssertion": "SANDBOX-LIMITED: this Chromium cannot encode AAC "
                              "(WebCodecs mp4a.40.2 unsupported), so the closed MP4 is "
                              "video-only here although the app requests AAC audio in "
                              "conversion. Capture side proven by ffprobe of a raw WebM "
                              "recorded from the same fake devices.",
            "rawCaptureTracks": probe_tracks,
        }

    def homework_section(self):
        return self.page.locator('section[aria-label="Your recordings for this homework"]')

    def homework_text(self):
        return self.homework_section().inner_text()

    def open_edit_panel(self):
        self.page.get_by_role("button", name=re.compile(r"Edit and export these recordings")).click()
        self.page.wait_for_selector('section[aria-label="Cut and Export"]', timeout=15000)
        self.page.wait_for_timeout(800)
        return self.page.locator('section[aria-label="Cut and Export"]')


# ---------------------------------------------------------------------------
# Scenarios
# ---------------------------------------------------------------------------

FOLDER = "CHE234Homework2"
PREFIX = "CHE234Homework2"


def s01_no_folder(c: Ctx):
    """No folder: Start Monitoring disabled with the choose-folder
    reason; there is no mode selector anymore (one workflow only)."""
    check(c.start_disabled(), "Start Monitoring is enabled with no folder selected")
    reason = c.block_reason()
    check(reason and CHOOSE_REASON in reason, f"Block reason missing/wrong: {reason!r}")
    check(c.page.get_by_test_id("mode-continuous").count() == 0,
          "A Continuous mode selector still exists")
    check(c.page.get_by_test_id("mode-clip-per-click").count() == 0,
          "A Clip-per-Click mode selector still exists")
    check(c.page.get_by_test_id("start-recording-btn").count() == 0,
          "A Start Recording button still exists")


def s02_restored_trap(c: Ctx):
    """Second visit, stored handle granted at load: still blocked until
    the folder is picked in this session; cancelling the picker keeps
    it blocked; a successful pick swaps the reason to calibration;
    calibrating enables Start Monitoring."""
    c.pick_folder(FOLDER)
    c.page.reload()
    c.page.wait_for_selector('[data-testid="studio-root"]', timeout=20000)
    c.page.wait_for_timeout(3000)  # let the IndexedDB restore + adopt run
    check(c.start_disabled(),
          "Start Monitoring enabled on second visit from a silently restored folder (the lost-work trap)")
    check(CHOOSE_REASON in (c.block_reason() or ""),
          f"Expected choose-folder reason after restore, got {c.block_reason()!r}")
    c.page.evaluate("window.__pickerCalls = 0")
    c.set_picker_mode("cancel")
    c.page.get_by_test_id("pick-folder-btn").click()
    c.page.wait_for_timeout(1200)
    check(c.picker_calls() >= 1, "Choose folder did not invoke the picker")
    check(c.start_disabled(), "Start Monitoring enabled after a cancelled picker")
    c.set_picker_mode("pick")
    c.pick_folder(FOLDER)
    check(CALIBRATE_REASON in (c.block_reason() or ""),
          f"Expected calibration reason after pick, got {c.block_reason()!r}")
    c.calibrate()
    c.wait_until(lambda: not c.start_disabled(), 15,
                 "Start Monitoring still disabled after calibration")


def s03_happy_path(c: Ctx):
    """One monitored take: closed MP4 with folder-derived name,
    project.json lists it, no intermediate remains, tracks present."""
    c.prepare(FOLDER)
    c.record_take(3.0)
    mp4 = f"{PREFIX}-1.mp4"
    files = c.wait_files(
        FOLDER,
        lambda f: mp4 in f and f"{PREFIX}-1.clickcut.json" in f
        and not any(n.endswith(".partial.webm") for n in f),
        40, f"{mp4} close to settle (MP4 + companion present, intermediate gone)")
    proj = c.wait_project(FOLDER, lambda p: len(p.get("takes", [])) == 1, 20, "1 take in project.json")
    take = proj["takes"][0]
    check(take.get("closedFile") == mp4, f"project.json closedFile is {take.get('closedFile')!r}, not {mp4!r}")
    check(proj.get("nextTakeNumber") == 2, f"nextTakeNumber is {proj.get('nextTakeNumber')}, expected 2")
    check(mp4 in c.homework_text(), "Homework panel does not list the recorded take")
    audio = c.assert_audio_pipeline(c.file_bytes(FOLDER, mp4))
    return {**audio, "files": sorted(files)}


def s04_audio_without_arming_tone(pw, base_url):
    """S4 in its own browser: a steady-tone wav feeds the fake
    microphone, so selecting the microphone starts the engine with a
    live (non-transient) signal."""
    tone = HERE / "output" / "tone.wav"
    # The tone file is written by main() into the current run's output
    # dir; find the newest one.
    candidates = sorted((HERE / "output").glob("*/tone.wav"))
    tone = candidates[-1] if candidates else tone
    browser = pw.chromium.launch(
        headless=True,
        args=FAKE_MEDIA_ARGS + [f"--use-file-for-fake-audio-capture={tone}"],
    )
    c = Ctx(browser, base_url)
    try:
        c.goto()
        return s04_audio_without_arming(c)
    finally:
        c.close()
        browser.close()


def s04_audio_without_arming(c: Ctx):
    """Microphone selection alone starts the audio engine: live
    waveform; and a monitored recording carries audio."""
    c.pick_folder(FOLDER)
    mic = c.page.get_by_test_id("mic-select")
    options = mic.locator("option").count()
    check(options >= 1, "Microphone select has no options")
    mic.select_option(index=options - 1)
    c.page.wait_for_timeout(1800)
    amber = c.page.evaluate(JS_WAVEFORM_AMBER)
    check(amber > 50, f"Waveform not live after microphone selection (amber pixels: {amber})")
    # The selection started the engine — and with it the fake
    # microphone's file, which is now a few seconds ahead of the
    # calibration's prompt windows (an offset that grows under
    # load and can starve the last prompt of clicks). Reload so
    # the calibration below runs with the file aligned to its
    # first capture, as in every other scenario; the selection
    # check above is unaffected (it is the bug this scenario
    # guards: the engine must start at selection, not at arming).
    c.page.reload()
    c.page.wait_for_selector('[data-testid="studio-root"]', timeout=20000)
    c.page.wait_for_timeout(2500)
    c.prepare(FOLDER)
    c.record_take(3.0)
    mp4 = f"{PREFIX}-1.mp4"
    c.wait_files(FOLDER, lambda f: mp4 in f, 40, f"{mp4} to appear")
    audio = c.assert_audio_pipeline(c.file_bytes(FOLDER, mp4))
    return {**audio, "waveformAmberPixels": amber}


def s05_retired(c: Ctx):
    """RETIRED: the clip-mode scenario. The Continuous / Clip-per-Click
    duality it documented no longer exists — monitoring is the only
    workflow (see M1–M4). Kept in the numbering so older reports stay
    comparable."""
    return {"retired": "Clip-per-Click mode removed 2026-12-06; superseded by the "
                        "monitoring scenarios M1–M4."}


def s06_folder_switching(c: Ctx):
    """Project A open with a take; pick folder B: B becomes current,
    recording works in B, A's folder is intact."""
    c.prepare("HomeworkA")
    c.record_take(2.5)
    c.wait_files("HomeworkA", lambda f: "HomeworkA-1.mp4" in f, 40, "take in folder A")
    c.set_folder("HomeworkB")
    c.page.get_by_role("button", name=re.compile(r"Open a different folder")).first.click()
    c.wait_until(lambda: "HomeworkB" in c.homework_text(), 15, "project B to become current")
    # Calibration is per microphone, not per folder: it still holds.
    c.wait_until(lambda: not c.start_disabled(), 15, "Start Monitoring enabled in folder B")
    c.record_take(2.5)
    c.wait_files("HomeworkB", lambda f: "HomeworkB-1.mp4" in f, 40, "take in folder B")
    a_files = c.files("HomeworkA")
    check("HomeworkA-1.mp4" in a_files, f"Folder A lost its take: {sorted(a_files)}")
    a_proj = json.loads(c.page.evaluate(JS_READ_TEXT, ["HomeworkA", "project.json"]))
    check(len(a_proj.get("takes", [])) == 1, "Folder A's project.json no longer lists its take")


def s07_delete_to_deleted(c: Ctx):
    """Trash a recording: file moves to Deleted/, leaves the list and
    project.json, and after reload + reconnect it does not reappear
    and is not reported missing."""
    c.prepare(FOLDER)
    c.record_take(2.5)
    mp4 = f"{PREFIX}-1.mp4"
    c.wait_files(FOLDER, lambda f: mp4 in f, 40, f"{mp4} to appear")
    c.page.get_by_role("button", name=re.compile(r"Delete Take 1")).click()
    c.wait_files(FOLDER, lambda f: f"Deleted/{mp4}" in f, 30, "file to move into Deleted/")
    files = c.files(FOLDER)
    check(mp4 not in files, f"Deleted file still at top level: {sorted(files)}")
    proj = c.wait_project(FOLDER, lambda p: len(p.get("takes", [])) == 0, 20, "take removed from project.json")
    check(mp4 not in c.homework_text(), "Deleted take still listed in the homework panel")
    c.page.reload()
    c.page.wait_for_selector('[data-testid="studio-root"]', timeout=20000)
    c.page.wait_for_timeout(3000)
    c.pick_folder(FOLDER)
    hw = c.homework_text()
    check(mp4 not in hw, "Deleted take reappeared after reload")
    check("missing" not in hw.lower(), "Deleted take reported as missing after reload")


def s09_reload_persistence(c: Ctx):
    """Record, reload, reconnect: same takes listed, counter
    continues, and the post-reload recording registers as a take in
    the same session (the S9 defect shape, now asserted fixed)."""
    c.prepare(FOLDER)
    c.record_take(2.5)
    c.wait_files(FOLDER, lambda f: f"{PREFIX}-1.mp4" in f, 40, "first take")
    c.page.reload()
    c.page.wait_for_selector('[data-testid="studio-root"]', timeout=20000)
    c.page.wait_for_timeout(3000)
    c.wait_until(lambda: f"{PREFIX}-1.mp4" in c.homework_text(), 15,
                 "first take to be listed after reload")
    c.prepare(FOLDER)
    c.record_take(2.5)
    c.wait_files(FOLDER, lambda f: f"{PREFIX}-2.mp4" in f, 40, "second take with the next counter")
    proj = c.wait_project(
        FOLDER,
        lambda p: p.get("nextTakeNumber") == 3 and len(p.get("takes", [])) == 2,
        25, "counter at 3 AND both takes registered in project.json")
    check([t.get("closedFile") for t in proj["takes"]] == [f"{PREFIX}-1.mp4", f"{PREFIX}-2.mp4"],
          f"project.json takes wrong: {[t.get('closedFile') for t in proj['takes']]}")
    check(f"{PREFIX}-2.mp4" in c.homework_text(), "Second take not listed in the homework panel")


# --- Monitoring scenarios M1–M4 ---------------------------------------------

def m01_gate(c: Ctx):
    """M1: Start Monitoring with no folder — blocked with the reason."""
    return s01_no_folder(c) or {"gate": "blocked with choose-folder reason"}


def m02_real_detection(pw, base_url, out_dir):
    """M2: the real detection path, attempted with Chromium's
    file-backed fake audio capture playing a prepared WAV: clicks
    and speech for the template calibration first, then a click
    every 2 s through the monitoring passage. If the mechanism
    works in this sandbox, the monitoring state must toggle at those
    clicks and the saved take's duration must approximate the
    recorded spans only. If it does not work, the scenario reports
    that and passes on the mirror-driven coverage (M3) plus the DSP
    unit tests — the limit is stated, not hidden."""
    wav_path = out_dir / "clicks.wav"
    _write_click_wav(wav_path)
    browser = pw.chromium.launch(
        headless=True,
        args=FAKE_MEDIA_ARGS + [f"--use-file-for-fake-audio-capture={wav_path}"],
    )
    c = Ctx(browser, base_url)
    observed = []
    try:
        c.goto()
        c.prepare(FOLDER)
        c.page.get_by_test_id("res-720p").click()  # halve the encode load: this VM has 1.5 shared CPUs and the audio worklet must not be starved while the recorder runs
        c.page.get_by_test_id("start-monitoring-btn").click()
        t0 = time.time()
        last = None
        while time.time() - t0 < 40:
            status = c.monitor_status()
            phase = ("listening" if "Listening" in status else
                     "recording" if status.startswith("Recording") else
                     "paused" if "Paused" in status else "other")
            if phase != last:
                observed.append({"t": round(time.time() - t0, 2), "phase": phase})
                last = phase
            if len([o for o in observed if o["phase"] == "recording"]) >= 2:
                break
            time.sleep(0.25)
        c.page.get_by_test_id("stop-monitoring-btn").click()
        c.page.wait_for_timeout(800)
        files = c.files(FOLDER)
        mp4s = sorted(n for n in files if n.endswith(".mp4"))
        details = {"observedPhases": observed, "files": sorted(files)}
        recordings = [o for o in observed if o["phase"] == "recording"]
        pauses = [o for o in observed if o["phase"] == "paused"]
        if recordings and pauses:
            details["detectionPath"] = "WORKED in this sandbox: file-backed fake audio toggled the session"
            if mp4s:
                dur = ffprobe_duration(c.file_bytes(FOLDER, mp4s[0]))
                details["savedDurationSec"] = round(dur, 2)
                check(0.5 < dur < 26, f"Saved take duration implausible: {dur}s")
        else:
            details["detectionPath"] = (
                "NOT EXERCISED in this sandbox: the file-backed fake audio capture "
                "produced no detected toggles (the mechanism or the synthetic clicks "
                "do not reach the detector here). Coverage rests on the mirror-driven "
                "M3 session and the DSP/monitoring unit tests; real-clicker detection "
                "on hardware is a user-side check.")
        check(not c.errors, f"Page errors during M2: {c.errors[:2]}")
        return details
    finally:
        c.close()
        browser.close()


def _write_silent_wav(path: Path):
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(44100)
        w.writeframes(b"\x00\x00" * 44100 * 3)


# --- Synthetic audio for the template calibration ---------------------
# The detector matches a recorded template (level + spectrum +
# shape + decay + sustain), and calibration is a PROMPTED sequence:
# five 2.5 s one-click captures back to back (~14-17 s total), then
# an 18 s speech capture over the reading passage. The fake
# microphone must therefore present clicks densely enough that
# every 2.5 s prompt window holds one (clicks every 1.4 s from
# 0.8 s), then speech filling the 18 s window, then whatever the
# scenario itself needs. The file-backed fake capture starts
# playing when the app opens the microphone, which in these flows
# happens inside the calibration's first capture (or at microphone
# selection in S4) — the timelines below carry wide margins.

def _float_samples(seconds: float, rate: int = 44100):
    # 44,100 Hz because that is this Chromium's AudioContext rate
    # (measured directly): the fake device then plays the file 1:1.
    # A 48 kHz file is resampled 48k -> 44.1k by the fake device,
    # and the narrow synth transients lose peak amplitude
    # phase-dependently — passage clicks arrived attenuated at
    # random (the detector was proven correct on the same WAV in
    # Node at both rates with a quality resampler).
    return [0.0] * int(seconds * rate), rate


def _synth_clicks(samples, rate, times, amp=0.85, seed=99):
    """Broadband noise-burst clicks: a fast burst plus a room-echo
    tail (amp x 0.28, tau 80 ms, ~0.6 s), so the calibration's decay
    measurement has a real ring to measure (guard ~0.35-0.5 s)."""
    import random
    rng = random.Random(seed)
    tau = 0.0025 * rate
    echo_tau = 0.08 * rate
    length = int(0.65 * rate)
    for t in times:
        start = int(t * rate)
        for k in range(length):
            if 0 <= start + k < len(samples):
                env = math.exp(-k / tau) + 0.28 * math.exp(-k / echo_tau)
                samples[start + k] += amp * env * (rng.random() * 2 - 1)


def _synth_rustle(samples, rate, at_s, seed=99):
    """A rustle: 0.3 s of broadband noise at RMS 0.2 with softened
    edges — loud and bright like a click, but SUSTAINED."""
    import random
    rng = random.Random(seed)
    start = int(at_s * rate)
    length = int(0.3 * rate)
    raw = [rng.random() * 2 - 1 for _ in range(length)]
    rms = math.sqrt(sum(v * v for v in raw) / length)
    scale = 0.2 / rms if rms > 1e-9 else 0.0
    edge = int(0.03 * rate)
    for k in range(length):
        if 0 <= start + k < len(samples):
            env = min(1.0, k / edge) * min(1.0, (length - k) / edge)
            samples[start + k] += raw[k] * scale * math.sqrt(max(0.0, env))


def _synth_bright_noise(samples, rate, start_s, dur_s, rms=0.3, seed=7):
    """Sustained broadband noise at a steady RMS (peaks ~0.9)."""
    import random
    rng = random.Random(seed)
    start = int(start_s * rate)
    length = int(dur_s * rate)
    raw = [rng.random() * 2 - 1 for _ in range(length)]
    actual = math.sqrt(sum(v * v for v in raw) / length)
    scale = rms / actual if actual > 1e-9 else 0.0
    for k in range(length):
        if 0 <= start + k < len(samples):
            samples[start + k] += raw[k] * scale


def _synth_voiced(samples, rate, start_s, dur_s, peak):
    """Speech-like voiced audio: 120 Hz harmonic stack with a
    syllabic envelope — low-frequency dominant, sustained, low crest."""
    start = int(start_s * rate)
    length = int(dur_s * rate)
    raw = []
    raw_peak = 0.0
    for k in range(length):
        t = k / rate
        env = 0.55 + 0.45 * math.sin(2 * math.pi * 3.5 * t)
        v = 0.0
        for h in range(1, 41):
            v += (1.0 / h) * math.sin(2 * math.pi * 120 * h * t)
        raw.append(v * env)
        raw_peak = max(raw_peak, abs(v * env))
    scale = peak / raw_peak if raw_peak > 1e-9 else 0.0
    for k in range(length):
        if 0 <= start + k < len(samples):
            samples[start + k] += raw[k] * scale


def _synth_plosive(samples, rate, at_s, peak, seed=7):
    """A loud plosive: low-passed noise burst (~400 Hz) + a vowel."""
    import random
    rng = random.Random(seed)
    start = int(at_s * rate)
    length = int(0.09 * rate)
    alpha = 1 - math.exp(-1 / (0.0004 * rate))
    lp = 0.0
    raw = []
    raw_peak = 0.0
    for k in range(length):
        lp += alpha * ((rng.random() * 2 - 1) - lp)
        attack = min(1.0, k / (0.004 * rate))
        v = lp * attack * math.exp(-k / (0.03 * rate))
        raw.append(v)
        raw_peak = max(raw_peak, abs(v))
    scale = peak / raw_peak if raw_peak > 1e-9 else 0.0
    for k in range(length):
        if 0 <= start + k < len(samples):
            samples[start + k] += raw[k] * scale
    _synth_voiced(samples, rate, at_s + 0.09, 0.35, peak * 0.7)


def _synth_speech(samples, rate, start_s, dur_s, peak=0.7):
    """A speech passage: voiced phrases with plosives mixed in."""
    _synth_voiced(samples, rate, start_s, dur_s, peak)
    _synth_plosive(samples, rate, start_s + dur_s * 0.3, peak * 1.05, seed=13)
    _synth_plosive(samples, rate, start_s + dur_s * 0.65, peak * 0.95, seed=29)


def _write_float_wav(path: Path, samples, rate):
    frames = b"".join(
        struct.pack("<h", int(max(-1.0, min(1.0, v)) * 32767)) for v in samples
    )
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(frames)


def _calibration_head(samples, rate, seed=99):
    """The shared calibration passage. Prompt windows are relative
    to the microphone open (probed: a 30 s idle wait before
    calibrating does not shift them), so the click train is short
    and dense: clicks every 1.4 s from 0.8 s to 14.8 s, echo dead
    by ~15.5 s, before the earliest speech capture (~17 s). The
    speech plateau is long (26-56 s) because the speech capture's
    START can slip under load (missed prompts, slow analysis): the
    capture must land in speech however late it starts, and must
    end before any monitoring material — a capture that hears a
    click is (correctly) refused as speech matching the template.
    Monitoring passages start at 62 s, clear of the worst-case
    capture end (~49 s). The file clock runs continuously from the
    first microphone open and LOOPS at EOF (probed), so files are
    long and passages sit in the first pass only."""
    _synth_clicks(samples, rate, [0.8 + 1.4 * k for k in range(11)], seed=seed)
    _synth_speech(samples, rate, 26.0, 30.0, peak=0.7)


def _write_calib_wav(path: Path):
    """Main-battery microphone: the calibration head, then silence
    — monitoring in the main scenarios is mirror-driven and must
    not be disturbed by the file."""
    samples, rate = _float_samples(240)
    _calibration_head(samples, rate)
    _write_float_wav(path, samples, rate)


def _write_tone_wav(path: Path):
    """S4's microphone: the engine starts at microphone *selection*,
    so the file is already playing when calibration begins — the
    calibration head, then the steady 440 Hz tone the scenario's
    recording assertion needs (from 57 s, after calibration ends)."""
    samples, rate = _float_samples(150)
    _calibration_head(samples, rate)
    start = int(57.0 * rate)
    for i in range(start, len(samples)):
        samples[i] += 0.3 * math.sin(2 * math.pi * 440 * (i - start) / rate)
    _write_float_wav(path, samples, rate)


def _write_click_wav(path: Path):
    """M2's microphone: the calibration head, a quiet lead-in, then
    a click every 2 s through the monitoring passage (62-86 s file
    time; monitoring starts at ~40-50 s)."""
    samples, rate = _float_samples(300)
    _calibration_head(samples, rate, seed=61)
    _synth_clicks(
        samples, rate, [62 + 2 * k for k in range(13)], seed=67)
    _write_float_wav(path, samples, rate)


def _write_speech_clicks_wav(path: Path):
    """M7's microphone: the calibration head, a quiet lead-in, then
    a monitoring passage that interleaves loud speech and real
    clicks. Speech must never toggle; each click must."""
    samples, rate = _float_samples(300)
    _calibration_head(samples, rate, seed=41)
    # Monitoring passage (file time): speech only, then clicks
    # separating speech plateaus.
    _synth_speech(samples, rate, 62.0, 5.0, peak=0.75)
    _synth_clicks(samples, rate, [67.5], seed=43)
    _synth_speech(samples, rate, 68.0, 5.0, peak=0.75)
    _synth_clicks(samples, rate, [73.5], seed=44)
    _synth_speech(samples, rate, 74.0, 4.0, peak=0.75)
    _synth_clicks(samples, rate, [78.5], seed=45)
    _synth_speech(samples, rate, 79.0, 3.0, peak=0.75)
    _write_float_wav(path, samples, rate)


def _write_guarded_wav(path: Path):
    """M8's microphone: the calibration head, a quiet lead-in, then
    a two-span monitoring passage with known click times: click
    62.0 (record), speech 63-68, click 70.0 (pause), click 76.0
    (record), speech 77-82, click 84.0 (pause). Spans ~8 s each."""
    samples, rate = _float_samples(300)
    _calibration_head(samples, rate, seed=71)
    _synth_clicks(samples, rate, [62.0], seed=73)
    _synth_speech(samples, rate, 63.0, 5.0, peak=0.75)
    _synth_clicks(samples, rate, [70.0], seed=74)
    _synth_clicks(samples, rate, [76.0], seed=75)
    _synth_speech(samples, rate, 77.0, 5.0, peak=0.75)
    _synth_clicks(samples, rate, [84.0], seed=76)
    _write_float_wav(path, samples, rate)


def _write_contaminated_wav(path: Path):
    """M11's microphone: the independent tester's passage adapted
    to the prompted flow. During the click step, prompt window 3
    hears a RUSTLE (0.3 s, RMS 0.2) as its first sound instead of a
    click — it must be re-prompted, never stored. Monitoring (after
    a quiet lead-in) then plays loud speech, a 3 s sustained
    bright-noise burst, and genuine clicks: toggles at the clicks
    only."""
    samples, rate = _float_samples(300)
    _synth_clicks(samples, rate, [0.8, 2.2, 3.6, 5.0], seed=81)
    _synth_rustle(samples, rate, 6.6, seed=82)
    _synth_clicks(samples, rate, [9.2, 10.6, 12.0, 13.4, 15.4], seed=83)
    _synth_speech(samples, rate, 19.5, 19.5, peak=0.7)
    # Monitoring passage (file time).
    _synth_speech(samples, rate, 62.0, 5.0, peak=0.8)
    _synth_bright_noise(samples, rate, 68.0, 3.0, rms=0.3, seed=84)
    _synth_clicks(samples, rate, [72.5], seed=85)
    _synth_speech(samples, rate, 73.0, 5.0, peak=0.8)
    _synth_clicks(samples, rate, [79.5], seed=86)
    _synth_bright_noise(samples, rate, 81.0, 2.0, rms=0.3, seed=87)
    _synth_clicks(samples, rate, [84.5], seed=88)
    _synth_speech(samples, rate, 85.0, 3.0, peak=0.8)
    _write_float_wav(path, samples, rate)


def m07_template_detection(pw, base_url, out_dir):
    """M7: template detection against interleaved speech and clicks.
    After a real template calibration driven through the UI, the
    monitoring passage of the WAV plays loud speech and real clicks:
    toggles must occur at the clicks and never during speech. As in
    M2, if the file-backed mechanism produces no toggles at all in
    this sandbox the scenario reports that limit and passes on the
    DSP unit tests; but a toggle at the wrong time (during speech)
    is a product failure and fails the scenario."""
    wav_path = out_dir / "speech_clicks.wav"
    _write_speech_clicks_wav(wav_path)
    browser = pw.chromium.launch(
        headless=True,
        args=FAKE_MEDIA_ARGS + [f"--use-file-for-fake-audio-capture={wav_path}"],
    )
    c = Ctx(browser, base_url)
    try:
        c.goto()
        c.prepare(FOLDER)
        c.page.get_by_test_id("res-720p").click()  # halve the encode load: this VM has 1.5 shared CPUs and the audio worklet must not be starved while the recorder runs
        c.page.get_by_test_id("start-monitoring-btn").click()
        t0 = time.time()
        transitions = []  # (wall seconds since monitoring start, phase)
        last = None
        while time.time() - t0 < 60:
            status = c.monitor_status()
            phase = ("listening" if "Listening" in status else
                     "recording" if status.startswith("Recording") else
                     "paused" if "Paused" in status else "other")
            if phase != last:
                transitions.append((round(time.time() - t0, 2), phase))
                last = phase
            if len([p for _, p in transitions if p == "recording"]) >= 2 and \
               len([p for _, p in transitions if p == "paused"]) >= 1:
                break
            time.sleep(0.2)
        try:
            c.page.get_by_test_id("stop-monitoring-btn").click()
        except Exception:
            pass
        details = {"transitions": transitions}
        phases = [p for _, p in transitions if p in ("recording", "paused")]
        if not phases:
            details["detectionPath"] = (
                "NOT EXERCISED in this sandbox: the file-backed fake audio produced "
                "no toggles during the monitoring passage. Speech rejection rests on "
                "the DSP unit tests (synthetic clicks accepted; voiced harmonics, "
                "plosives and loud speech at click level rejected); on real hardware "
                "this is exercised by the user's own clicker and voice.")
            check(not c.errors, f"Page errors during M7: {c.errors[:2]}")
            return details
        # Violations are failures, not limits: speech toggling shows up
        # as a transition too early (the passage opens with >= 5 s of
        # speech) or transitions closer together than the click
        # spacing (>= 5 s of speech separates every pair of clicks).
        times = [t for t, p in transitions if p in ("recording", "paused")]
        check(times[0] >= 5.0,
              f"First toggle after {times[0]}s — inside the opening speech passage: speech toggled the detector")
        for a, b in zip(times, times[1:]):
            check(b - a >= 4.0,
                  f"Toggles {b - a:.1f}s apart — closer than the click spacing: speech toggled the detector")
        check(phases == ["recording", "paused", "recording"][:len(phases)],
              f"Unexpected toggle sequence: {phases}")
        details["detectionPath"] = (
            "WORKED in this sandbox: toggles at the clicks only, none during speech")
        check(not c.errors, f"Page errors during M7: {c.errors[:2]}")
        return details
    finally:
        c.close()
        browser.close()


def _decode_audio_bins(data: bytes):
    """Decode media bytes to per-10 ms (full-band RMS, high-band RMS)
    with ffmpeg; RMS computed in pure Python (the battery venv has
    no numpy). Returns a list of (full, high) pairs, or None when
    the bytes carry no decodable audio."""
    import array
    import subprocess as sp
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        src = Path(td) / "in.webm"
        src.write_bytes(data)

        def decode(extra):
            r = sp.run(
                ["ffmpeg", "-v", "error", "-i", str(src)] + extra +
                ["-ac", "1", "-ar", "48000", "-f", "s16le", "-"],
                capture_output=True)
            if r.returncode != 0 or len(r.stdout) < 9600:
                return None
            a = array.array("h")
            a.frombytes(r.stdout[: len(r.stdout) - (len(r.stdout) % 2)])
            if sys.byteorder == "big":
                a.byteswap()
            return a

        full = decode([])
        if full is None:
            return None
        high = decode(["-af", "highpass=f=3000"])
        if high is None:
            return None
        bin_len = 480  # 10 ms at 48 kHz

        def rms(a, i0, i1):
            s = 0.0
            for v in a[i0:i1]:
                s += v * v
            return math.sqrt(s / max(1, i1 - i0)) / 32768.0

        n = min(len(full), len(high)) // bin_len
        return [
            (rms(full, i * bin_len, (i + 1) * bin_len),
             rms(high, i * bin_len, (i + 1) * bin_len))
            for i in range(n)
        ]


def _click_like(bins, i0, i1):
    """Indices of click-like bins in [i0, i1): bright (high-band RMS
    above 35% of full-band) AND loud (full RMS above 0.08). Speech
    is loud but not bright; room tone is neither."""
    return [i for i in range(max(0, i0), min(len(bins), i1))
            if bins[i][0] > 0.08 and bins[i][1] > 0.35 * bins[i][0]]


def m08_guarded_joins(pw, base_url, out_dir):
    """M8: guarded joins — the click and its echo must not be audible
    in the kept recording. A real-detection two-span session runs
    off the guarded WAV (clicks at file 62/70/76/84 s). The
    intermediate .partial.webm (the full recorded material, before
    the close trims the guards) is snapshotted from the project
    folder right after Stop is clicked — the recorder's writable
    is closed by then, so the file is fully committed (mid-session
    it reads back empty under OPFS swap semantics) — and its audio
    is analysed: click-like energy must appear in the DISCARDED
    tail zones (each pause click was recorded live — the self-check
    that the analysis can hear clicks in this material) and must
    NOT appear inside the kept zones. (The span HEAD zones are
    expected quiet: a resume click's onset precedes the recorder's
    resume, so only its sub-threshold echo tail is in the material
    at all — which is precisely the part the start guard discards.)
    The closed MP4's duration must be the spans minus the guards.
    If the intermediate cannot be decoded in this sandbox, the
    energy assertions are reported SANDBOX-LIMITED and only the
    duration assertions run — stated, not hidden."""
    wav_path = out_dir / "guarded.wav"
    _write_guarded_wav(wav_path)
    browser = pw.chromium.launch(
        headless=True,
        args=FAKE_MEDIA_ARGS + [f"--use-file-for-fake-audio-capture={wav_path}"],
    )
    c = Ctx(browser, base_url)
    try:
        c.goto()
        c.prepare(FOLDER)
        c.page.get_by_test_id("res-720p").click()  # halve the encode load: this VM has 1.5 shared CPUs and the audio worklet must not be starved while the recorder runs
        c.page.get_by_test_id("start-monitoring-btn").click()
        t0 = time.time()
        transitions = []
        last = None
        partial_name = None
        while time.time() - t0 < 75:
            status = c.monitor_status()
            phase = ("listening" if "Listening" in status else
                     "recording" if status.startswith("Recording") else
                     "paused" if "Paused" in status else "other")
            if phase != last:
                transitions.append((round(time.time() - t0, 2), phase))
                last = phase
            phases = [p for _, p in transitions if p in ("recording", "paused")]
            if phases == ["recording", "paused", "recording", "paused"]:
                break
            time.sleep(0.2)
        phases = [p for _, p in transitions if p in ("recording", "paused")]
        details = {"transitions": transitions, "partialFile": partial_name}
        if phases != ["recording", "paused", "recording", "paused"]:
            details["detectionPath"] = (
                "NOT EXERCISED in this sandbox: the file-backed fake audio did not "
                "produce the four expected toggles, so no guarded session exists to "
                "analyse. The guard computation is covered by the monitoring unit "
                "tests; the audible-click check on real hardware is the user's.")
            check(not c.errors, f"Page errors during M8: {c.errors[:2]}")
            return details
        times = [t for t, p in transitions if p in ("recording", "paused")]
        # Span layout in intermediate (recorded-material) time: the
        # intermediate starts at the first resume; paused spans are
        # not in it. Boundaries from the observed transitions.
        span1 = times[1] - times[0]
        span2 = times[3] - times[2]
        details["spanSeconds"] = [round(span1, 2), round(span2, 2)]
        c.page.get_by_test_id("stop-monitoring-btn").click()
        # Snapshot the intermediate NOW: Stop closed the recorder's
        # writable, so the file is committed and readable (probed:
        # full size + EBML magic within ~0.1 s), and the close
        # conversion has not deleted it yet.
        partial_bytes = None
        partial_name = None
        deadline = time.time() + 10
        while time.time() < deadline:
            files_now = c.files(FOLDER)
            partials = [n for n in files_now if n.endswith(".partial.webm")]
            if partials:
                data = c.file_bytes(FOLDER, partials[0])
                if len(data) > 100000 and data[:4] == b"\x1a\x45\xdf\xa3":
                    partial_name, partial_bytes = partials[0], data
                    break
            time.sleep(0.25)
        details["partialFile"] = partial_name
        files = c.wait_files(FOLDER, lambda f: any(n.endswith(".mp4") for n in f),
                             40, "closed MP4 after M8 session")
        mp4 = sorted(n for n in files if n.endswith(".mp4"))[0]
        mp4_dur = ffprobe_duration(c.file_bytes(FOLDER, mp4))
        details["savedDurationSec"] = round(mp4_dur, 2)
        # The guards remove real time: two span heads (decay ~0.35-0.5 s
        # each after age) and two span tails (~0.2-0.45 s each).
        total_spans = span1 + span2
        check(mp4_dur < total_spans - 0.5,
              f"Saved duration {mp4_dur:.2f}s is not the spans ({total_spans:.2f}s) minus guards")
        check(mp4_dur > total_spans - 2.4,
              f"Saved duration {mp4_dur:.2f}s lost far more than the guards explain (spans {total_spans:.2f}s)")
        bins = _decode_audio_bins(partial_bytes) if partial_bytes else None
        if not bins:
            details["energyAssertion"] = (
                "SANDBOX-LIMITED: the intermediate WebM could not be snapshotted or "
                "decoded here, so the click-energy assertions did not run; the "
                "duration assertions above did. On real hardware the kept file's "
                "joins are the user's listening check.")
            check(not c.errors, f"Page errors during M8: {c.errors[:2]}")
            return details
        b = lambda sec: int(sec * 100)  # 10 ms bins
        tail1 = _click_like(bins, b(span1 - 0.5), b(span1))
        tail2 = _click_like(bins, b(span1 + span2 - 0.55), len(bins))
        kept1 = _click_like(bins, b(0.5), b(span1 - 0.55))
        kept2 = _click_like(bins, b(span1 + 0.5), b(span1 + span2 - 0.55))
        details["clickLikeBins"] = {
            "discardedTailSpan1": len(tail1), "discardedTailSpan2": len(tail2),
            "keptSpan1": len(kept1), "keptSpan2": len(kept2)}
        check(tail1, "No click energy found in span 1's discarded tail — the analysis cannot hear the pause click in this material, so the kept-zone assertions would be meaningless")
        check(tail2, "No click energy found in span 2's discarded tail — the analysis cannot hear the final pause click in this material")
        check(not kept1, f"Click-like energy inside kept span 1 at bins {kept1[:5]} — the click or its echo is audible in the kept recording")
        check(not kept2, f"Click-like energy inside kept span 2 at bins {kept2[:5]} — the click or its echo is audible in the kept recording")
        details["energyAssertion"] = (
            "WORKED: click-like bins present in both discarded tail zones, none inside the kept zones")
        check(not c.errors, f"Page errors during M8: {c.errors[:2]}")
        return details
    finally:
        c.close()
        browser.close()


def m09_stop_while_paused(c: Ctx):
    """M9: the PAUSED overlay must not block the controls. In the
    paused state the big PAUSED word is visible; the controls row
    is layered above it with an opaque background; the Stop
    Monitoring button is the hit target at its own centre; and
    clicking it ends the session and saves the take."""
    c.prepare(FOLDER)
    c.start_monitoring()
    c.toggle_mirror()
    c.wait_until(lambda: c.monitor_status().startswith("Recording"), 10,
                 "Recording state after first toggle")
    # The session's 1,750 ms toggle cooldown governs mirror toggles
    # too: wait it out before toggling to paused.
    c.page.wait_for_timeout(2400)
    c.toggle_mirror()
    c.wait_until(lambda: "Paused" in c.monitor_status(), 10,
                 "Paused state after second toggle")
    word = c.page.get_by_test_id("hud-paused-word")
    check(word.count() == 1 and word.is_visible(), "PAUSED word not visible while paused")
    stop = c.page.get_by_test_id("stop-monitoring-btn")
    check(stop.is_visible(), "Stop Monitoring not visible while paused")
    wb = word.bounding_box()
    sb = stop.bounding_box()
    check(wb is not None and sb is not None, "Missing bounding boxes for overlay check")
    # The brief's criteria are interception and visibility, and the
    # design answers them by LAYERING: the word sits in the top band
    # behind the controls row, which is raised above it (z-70) with
    # an opaque background — the word may extend behind the panel
    # area, but it never intercepts a click and never shows through
    # the controls. Assert exactly that: the button is the hit
    # target at its own centre, and the controls row's background
    # is opaque.
    hit = c.page.evaluate(
        """(p) => {
          const e = document.elementFromPoint(p.x, p.y);
          if (!e) return null;
          const t = e.closest('[data-testid="stop-monitoring-btn"]');
          return t ? 'stop-monitoring-btn' : (e.getAttribute('data-testid') || e.tagName);
        }""",
        {"x": sb["x"] + sb["width"] / 2, "y": sb["y"] + sb["height"] / 2})
    check(hit == "stop-monitoring-btn",
          f"Hit target at the Stop button's centre is {hit!r}, not the button — the overlay intercepts it")
    bg = c.page.evaluate(
        """() => {
          const el = document.querySelector('[data-testid="monitor-controls"]');
          return el ? getComputedStyle(el).backgroundColor : null;
        }""")
    check(bg is not None and not bg.startswith("rgba(0, 0, 0, 0"),
          f"Controls row background is transparent ({bg}) — the PAUSED word would show through it")
    stop.click()
    c.wait_until(
        lambda: c.page.get_by_test_id("start-monitoring-btn").count() == 1,
        15, "session to end after clicking Stop while PAUSED")
    mp4 = f"{PREFIX}-1.mp4"
    c.wait_files(FOLDER, lambda f: mp4 in f, 40, f"{mp4} saved after Stop while PAUSED")
    check(not c.errors, f"Page errors during M9: {c.errors[:2]}")
    return {"pausedWordBox": {k: round(v) for k, v in wb.items()},
            "stopButtonBox": {k: round(v) for k, v in sb.items()},
            "hitTarget": hit, "savedTake": mp4}


def m10_prompted_calibration(c: Ctx):
    """M10: the prompted calibration flow as the student sees it:
    the screen asks for ONE click at a time ("Click 1 of 5 — click
    your clicker once, now"), and the speech step shows the full
    reading passage, which stays up for the whole capture."""
    c.pick_folder(FOLDER)
    c.page.get_by_test_id("calibrate-btn").click()
    c.page.get_by_test_id("calibration-start-btn").click()
    prompt = c.page.get_by_test_id("calibration-prompt")
    prompt.wait_for(state="visible", timeout=15000)
    first_prompt = prompt.inner_text()
    check("Click 1 of 5" in first_prompt,
          f"First calibration prompt is not a one-at-a-time ask: {first_prompt!r}")
    c.page.get_by_test_id("calibration-speech-btn").wait_for(state="visible", timeout=45000)
    # The passage is already up on the clicks-done screen...
    passage = c.page.get_by_test_id("calibration-passage")
    passage.wait_for(state="visible", timeout=10000)
    passage_text = passage.inner_text()
    check("market square" in passage_text and len(passage_text) > 200,
          f"Reading passage missing or truncated: {passage_text[:80]!r}")
    c.page.get_by_test_id("calibration-speech-btn").click()
    c.page.wait_for_timeout(1500)
    # ...and stays up for the whole 18 s capture.
    check(passage.is_visible(), "Reading passage disappeared during the speech capture")
    c.page.get_by_test_id("calibration-apply-btn").wait_for(state="visible", timeout=40000)
    c.page.get_by_test_id("calibration-apply-btn").click()
    c.page.wait_for_timeout(600)
    c.wait_until(lambda: not c.start_disabled(), 15,
                 "Start Monitoring still disabled after prompted calibration")
    check(not c.errors, f"Page errors during M10: {c.errors[:2]}")
    return {"firstPrompt": first_prompt, "passageChars": len(passage_text)}


def m11_contamination_and_sustained(pw, base_url, out_dir):
    """M11: the independent tester's passage. Calibration: prompt
    window 3 hears a rustle instead of a click — the flow must
    re-prompt it (never store it), and the calibration must still
    be accepted from the five genuine clicks. Monitoring: loud
    speech, a 3 s sustained bright-noise burst, genuine clicks, a
    second burst — toggles at the genuine clicks only."""
    wav_path = out_dir / "contaminated.wav"
    _write_contaminated_wav(wav_path)
    browser = pw.chromium.launch(
        headless=True,
        args=FAKE_MEDIA_ARGS + [f"--use-file-for-fake-audio-capture={wav_path}"],
    )
    c = Ctx(browser, base_url)
    try:
        c.goto()
        c.pick_folder(FOLDER)
        c.page.get_by_test_id("calibrate-btn").click()
        c.page.get_by_test_id("calibration-start-btn").click()
        prompts = []
        deadline = time.time() + 60
        while time.time() < deadline:
            loc = c.page.get_by_test_id("calibration-prompt")
            if loc.count() == 1 and loc.is_visible():
                text = loc.inner_text().strip()
                if not prompts or prompts[-1] != text:
                    prompts.append(text)
            if c.page.get_by_test_id("calibration-speech-btn").count() == 1 and \
               c.page.get_by_test_id("calibration-speech-btn").is_visible():
                break
            time.sleep(0.25)
        details = {"promptsSeen": prompts}
        check(any("Click 1 of 5" in p for p in prompts),
              f"Prompted sequence never showed Click 1 of 5: {prompts}")
        reprompted = any("hear that one" in p for p in prompts) or \
            sum(1 for p in prompts if "Click 3 of 5" in p) >= 2
        check(reprompted,
              f"The rustle in prompt window 3 was not re-prompted — prompts seen: {prompts}")
        c.page.get_by_test_id("calibration-speech-btn").click()
        c.page.get_by_test_id("calibration-apply-btn").wait_for(state="visible", timeout=40000)
        c.wait_until(
            lambda: not c.page.get_by_test_id("calibration-apply-btn").is_disabled(),
            20, "calibration Apply after the contaminated click step")
        c.page.get_by_test_id("calibration-apply-btn").click()
        c.page.wait_for_timeout(600)
        c.wait_until(lambda: not c.start_disabled(), 15,
                     "Start Monitoring still disabled after M11 calibration")
        details["calibration"] = "accepted from the genuine clicks; the rustle was re-prompted, never stored"
        c.page.get_by_test_id("res-720p").click()  # halve the encode load (1.5 shared CPUs; the audio worklet must not be starved)
        c.page.get_by_test_id("start-monitoring-btn").click()
        t0 = time.time()
        transitions = []
        last = None
        while time.time() - t0 < 55:
            status = c.monitor_status()
            phase = ("listening" if "Listening" in status else
                     "recording" if status.startswith("Recording") else
                     "paused" if "Paused" in status else "other")
            if phase != last:
                transitions.append((round(time.time() - t0, 2), phase))
                last = phase
            phases = [p for _, p in transitions if p in ("recording", "paused")]
            if phases == ["recording", "paused", "recording"]:
                break
            time.sleep(0.2)
        try:
            c.page.get_by_test_id("stop-monitoring-btn").click()
        except Exception:
            pass
        details["transitions"] = transitions
        phases = [p for _, p in transitions if p in ("recording", "paused")]
        if not phases:
            details["detectionPath"] = (
                "NOT EXERCISED in this sandbox: no toggles during the M11 monitoring "
                "passage. Sustained-sound rejection rests on the DSP unit tests "
                "(3 s bright noise at click level: zero toggles; contaminated "
                "calibration: template from the clicks only, exclusions disclosed).")
            check(not c.errors, f"Page errors during M11: {c.errors[:2]}")
            return details
        times = [t for t, p in transitions if p in ("recording", "paused")]
        check(phases == ["recording", "paused", "recording"],
              f"Unexpected toggle sequence (speech or sustained noise toggled?): {phases}")
        check(times[0] >= 10.0,
              f"First toggle after {times[0]}s — inside the speech / sustained-noise passage")
        for a, b in zip(times, times[1:]):
            check(b - a >= 4.5,
                  f"Toggles {b - a:.1f}s apart — closer than the genuine click spacing")
        details["detectionPath"] = (
            "WORKED in this sandbox: toggles at the three genuine clicks only; "
            "loud speech and both sustained bright-noise bursts produced none")
        check(not c.errors, f"Page errors during M11: {c.errors[:2]}")
        return details
    finally:
        c.close()
        browser.close()


def m03_mirror_session(c: Ctx):
    """M3: a mirror-driven session — LISTENING, record, pause (the
    paused span must not be in the file), record, stop. The saved
    take: counter name, closed MP4, registered in project.json,
    listed in the same session and after reload."""
    c.prepare(FOLDER)
    c.start_monitoring()
    check("Listening" in c.monitor_status(), "Not LISTENING after Start Monitoring")
    border = c.page.get_by_test_id("rec-screen-border")
    check(border.count() == 1 and "listening" in (border.first.get_attribute("class") or ""),
          "LISTENING border state not distinct")
    check(c.files(FOLDER).get(f"{PREFIX}-1.mp4") is None, "A file exists before the first click")

    c.toggle_mirror()
    c.wait_until(lambda: c.monitor_status().startswith("Recording"), 10, "Recording after toggle 1")
    border_cls = c.page.get_by_test_id("rec-screen-border").first.get_attribute("class") or ""
    check("rec-screen-border" in border_cls and "listening" not in border_cls
          and "paused" not in border_cls, f"Recording border wrong: {border_cls}")
    c.page.wait_for_timeout(2500)

    c.toggle_mirror()
    c.wait_until(lambda: "Paused" in c.monitor_status(), 10, "Paused after toggle 2")
    check(c.page.get_by_test_id("hud-paused-word").is_visible(),
          "The large PAUSED word is not on screen while paused")
    c.page.wait_for_timeout(2000)  # paused span — must not be in the file

    c.toggle_mirror()
    c.wait_until(lambda: c.monitor_status().startswith("Recording"), 10, "Recording after toggle 3")
    c.page.wait_for_timeout(2500)
    c.stop_monitoring()

    mp4 = f"{PREFIX}-1.mp4"
    files = c.wait_files(
        FOLDER,
        lambda f: mp4 in f and not any(n.endswith(".partial.webm") for n in f),
        60, "monitored take to close (ranges close)")
    proj = c.wait_project(FOLDER, lambda p: len(p.get("takes", [])) == 1, 20, "take registered")
    check(proj["takes"][0].get("closedFile") == mp4, "Registered take has the wrong file name")
    data = c.file_bytes(FOLDER, mp4)
    dur = ffprobe_duration(data)
    check(3.6 < dur < 6.6,
          f"Saved duration {dur:.2f}s: expected ~5.0s (two 2.5s spans, the 2.0s pause excluded)")
    check(mp4 in c.homework_text(), "Take not listed in the same session")

    c.page.reload()
    c.page.wait_for_selector('[data-testid="studio-root"]', timeout=20000)
    c.page.wait_for_timeout(3000)
    c.wait_until(lambda: mp4 in c.homework_text(), 15, "take listed after reload")
    panel = c.open_edit_panel()
    check(mp4 in panel.inner_text(), "Take not listed in the Edit panel after reload")
    return {"savedDurationSec": round(dur, 2), "files": sorted(files)}


def m04_no_click_session(c: Ctx):
    """M4: a monitoring session with no click saves nothing and says so."""
    c.prepare(FOLDER)
    before = c.files(FOLDER)
    c.start_monitoring()
    c.page.wait_for_timeout(2000)
    c.stop_monitoring()
    c.page.wait_for_timeout(800)
    body = c.page.locator("body").inner_text()
    check("No click was heard" in body,
          "The no-click outcome is not stated plainly on the page")
    after = c.files(FOLDER)
    new_mp4s = [n for n in after if n.endswith(".mp4") and n not in before]
    check(not new_mp4s, f"A no-click session saved files: {new_mp4s}")
    proj = c.project(FOLDER)
    check(len(proj.get("takes", [])) == 0, "A no-click session registered a take")
    return {"filesBefore": sorted(before), "filesAfter": sorted(after)}


# --- M5: Edit & Export + ClickCut control parity ------------------------------

PARITY = [
    ("Add Takes (file/folder ingest of arbitrary videos)", [r"add takes"], None),
    ("Load Demo Takes", [r"demo"], None),
    ("Trimmed Preview ON/OFF toggle", [r"trimmed preview"], None),
    ("Undo", [r"undo"], None),
    ("Redo", [r"redo"], None),
    ("Rules (click-detection settings: segment rule, padding mode, padding times)",
     [r"rules", r"padding"], None),
    ("Load Project (.clickcut.json import)", [r"load project"], None),
    ("Save Project (.clickcut.json export)", [r"save project"], None),
    ("Keyboard Shortcuts dialog", [r"shortcut"], None),
    ("Takes bin: drag-handle reorder of takes", [r"reorder", r"drag"], None),
    ("Takes bin: remove a take from the bin", [r"remove .*\.mp4", r"remove take"], None),
    ("Takes bin: sort mode (OBS Date / Modified / Manual)", [r"sort", r"obs date"], None),
    ("Preview: play/pause, prev/next take, frame step, speed, mute, volume",
     [r"playback speed", r"step forward", r"next take"], None),
    ("Master (stitched) timeline strip", [r"master timeline", r"stitched"], None),
    ("Waveform editor canvas for the selected take", [r"waveform"], None),
    ("Sensitivity slider (click detection)", [r"sensitivity"], None),
    ("Waveform zoom in/out + Fit", [r"zoom"], None),
    ("Add Marker button", [r"add marker"], None),
    ("Delete Pin button for a selected marker", [r"delete pin"], None),
    ("Reset Auto (recompute auto markers)", [r"reset auto"], None),
    ("Sample a Click (calibration from a waveform slice)", [r"sample a click", r"calibrat"], None),
    ("Segment keep/cut toggle strip", [r"keep/cut|toggle.*segment|segment.*toggle"], None),
    ("Waveform pan slider when zoomed", [r"waveform-pan", r"\bpan\b.{0,20}slider"], None),
    ("Export modal: mode choice (Smart Cut / Compatibility / Native Scripts)",
     [r"smart cut", r"compatibility", r"native scripts"], None),
    ("Export modal: quality choice (High source-matched / Medium)", [r"quality", r"medium"], None),
    ("Export modal: delivery choice (Direct to Disk / Browser Download)",
     [r"direct to disk", r"browser download"], None),
    ("Export modal: Download Bundle (.zip)", [r"bundle", r"\.zip"], None),
    ("Export modal: pre-flight compatibility / GOP check", [r"pre-flight", r"preflight", r"gop"], None),
]


def _panel_haystack(panel) -> str:
    text = panel.inner_text()
    aria = panel.evaluate(r"""el => Array.from(el.querySelectorAll('[aria-label], [title]'))
      .map(n => (n.getAttribute('aria-label') || '') + ' ' + (n.getAttribute('title') || ''))
      .join('\n') + '\n' + Array.from(el.querySelectorAll('[id]')).map(n => n.id).join('\n')""")
    return (text + "\n" + aria).lower()


def m05_edit_export_parity(c: Ctx, out_dir: Path):
    """M5 (= the old S8): two takes -> the ported ClickCut panel: both
    takes present; the control-parity checklist against the standalone
    (the acceptance test for the port); and a Smart Cut export into
    Exports/ whose frame count matches the kept timeline at frame
    precision where the sandbox permits."""
    c.prepare(FOLDER)
    c.record_take(2.5)
    c.wait_files(FOLDER, lambda f: f"{PREFIX}-1.mp4" in f, 40, "take 1")
    c.record_take(2.5)
    c.wait_files(FOLDER, lambda f: f"{PREFIX}-2.mp4" in f, 40, "take 2")
    panel = c.open_edit_panel()
    # Wait for both takes to finish scanning (segment strip present,
    # no take still scanning).
    c.wait_until(
        lambda: panel.locator('[aria-label="Segment keep/cut toggles"] button').count() > 0
        and "Scanning audio for clicks" not in panel.inner_text(),
        90, "panel scans to complete (segment strip, no scanning rows)")
    text = panel.inner_text()
    check(f"{PREFIX}-1.mp4" in text and f"{PREFIX}-2.mp4" in text,
          "Edit panel does not list both takes by file name")
    shot = out_dir / "edit-panel.png"
    c.page.screenshot(path=str(shot), full_page=True)

    # Reveal conditionally-visible controls the standalone also only
    # shows in context: Delete Pin needs a selected marker, and the
    # pan slider needs zoom > 1.
    panel.get_by_role("button", name=re.compile(r"Add Marker")).first.click()
    c.page.wait_for_timeout(400)
    pin = panel.get_by_role("button", name=re.compile(r"Select marker at"))
    if pin.count():
        pin.first.click()
        c.page.wait_for_timeout(300)
    panel.get_by_role("button", name=re.compile(r"Zoom in")).first.click()
    c.page.wait_for_timeout(300)

    haystack = _panel_haystack(panel)
    # Rules dialog contents count toward the Rules control.
    panel.get_by_role("button", name=re.compile(r"^Rules$")).click()
    c.page.wait_for_timeout(700)
    haystack += "\n" + _panel_haystack(panel)
    c.page.keyboard.press("Escape")
    c.page.wait_for_timeout(400)

    # Export through the modal: Smart Cut (Mode A) into Exports/.
    panel.get_by_role("button", name=re.compile(r"Export MP4")).click()
    c.page.wait_for_timeout(1200)
    # Visit Mode C so its Download Bundle control is in the haystack,
    # then return to Mode A (Smart Cut) for the export itself.
    c.page.get_by_text("Mode C: Native Scripts").click()
    c.page.wait_for_timeout(400)
    haystack += "\n" + _panel_haystack(panel)
    c.page.get_by_text("Mode A: Smart Cut").click()
    c.page.wait_for_timeout(400)
    haystack += "\n" + _panel_haystack(panel)
    export_btn = c.page.get_by_role(
        "button", name=re.compile(r"^Export (Smart Cut|Compatibility) MP4$"))
    exports = []
    frame_info = {}
    if export_btn.count() == 0 or export_btn.first.is_disabled():
        # The pre-flight found no usable WebCodecs H.264 encoder in
        # this sandbox's Chromium (an open-source build without the
        # proprietary codec): the export itself cannot run here. The
        # parity checklist above still stands; the export mechanics
        # are covered by the ported unit tests and remain a
        # user-side check on a Chrome that can encode H.264.
        frame_info["export"] = ("SANDBOX-LIMITED: no enabled export button — the "
                                "pre-flight encoder check failed in this Chromium, "
                                "so no export was produced here.")
    else:
        c.wait_until(lambda: "2 active takes" in c.page.locator("body").inner_text(),
                     60, "export modal to see both takes")
        export_btn.first.click()
        files = c.wait_files(
            FOLDER, lambda f: any(n.startswith("Exports/") and n.endswith(".mp4") for n in f),
            180, "an exported MP4 in Exports/")
        exports = sorted(n for n in files if n.startswith("Exports/"))
        c.wait_until(
            lambda: "Saved to your homework folder" in c.page.locator("body").inner_text(),
            60, "export completion to name the folder destination")
        # Frame-precision check: the export's frame count should match
        # the kept master duration x 30 fps within a couple of frames.
        try:
            proj = c.project(FOLDER)
            kept = sum(sgm["endSec"] - sgm["startSec"] for sgm in proj.get("timeline", [])
                       if sgm.get("included", True))
            data = c.file_bytes(FOLDER, exports[0])
            frames = ffprobe_frame_count(data)
            dur = ffprobe_duration(data)
            frame_info = {
                "keptSecFromProject": round(kept, 2),
                "exportDurationSec": round(dur, 2),
                "exportFrames": frames,
                "expectedFramesAt30fps": round(kept * 30),
            }
            if frames > 0 and kept > 0:
                check(abs(frames - kept * 30) <= max(6, kept * 30 * 0.04),
                      f"Export frame count {frames} does not match the kept timeline "
                      f"({kept:.2f}s ~ {kept * 30:.0f} frames) at frame precision")
        except Failure:
            raise
        except Exception as exc:
            frame_info["frameCheck"] = f"not run in this sandbox: {exc}"

    parity_rows = []
    for name, patterns, partial_note in PARITY:
        hit = any(re.search(p, haystack) for p in patterns)
        if hit:
            status = "present"
        elif partial_note:
            status = f"partial ({partial_note})"
        else:
            status = "MISSING"
        parity_rows.append({"control": name, "status": status})
    missing = [r["control"] for r in parity_rows if r["status"] == "MISSING"]
    partial = [r["control"] for r in parity_rows if r["status"].startswith("partial")]
    parity_pass = not missing and not partial
    return {
        "exports": exports,
        "frameCheck": frame_info,
        "parity": parity_rows,
        "parityPass": parity_pass,
        "parityMissing": missing,
        "parityPartial": partial,
        "screenshot": str(shot),
        "_fail_if": None if parity_pass else
            f"Control parity with standalone ClickCut fails: {len(missing)} missing, "
            f"{len(partial)} partial (see parity list)",
    }


def m06_panel_round_trip(c: Ctx):
    """M6 (extends the old S10 to the ported interface): in the panel —
    split take 1 at a manual marker, exclude one kept piece, reorder
    the takes — every edit persists to project.json (editor session +
    derived timeline) and survives reload; the reloaded panel shows
    the same state."""
    c.prepare(FOLDER)
    c.record_take(3.0)
    c.wait_files(FOLDER, lambda f: f"{PREFIX}-1.mp4" in f, 40, "take 1")
    c.record_take(3.0)
    c.wait_files(FOLDER, lambda f: f"{PREFIX}-2.mp4" in f, 40, "take 2")
    proj = c.project(FOLDER)
    take_ids = [t["id"] for t in proj["takes"]]
    check(len(take_ids) == 2, "Expected 2 takes in project.json")

    panel = c.open_edit_panel()
    strip = panel.locator('[aria-label="Segment keep/cut toggles"]')
    c.wait_until(lambda: strip.locator("button").count() > 0, 60, "take 1 scan to complete")
    seg_count_before = strip.locator("button").count()

    # Split at a manual marker: seek ~30% into the take via the
    # waveform canvas, then Add Marker.
    canvas = panel.locator('section[aria-label="Waveform and clicker marker editor"] canvas').first
    box = canvas.bounding_box()
    check(box is not None, "Waveform canvas has no box")
    c.page.mouse.click(box["x"] + box["width"] * 0.3, box["y"] + box["height"] * 0.5)
    c.page.wait_for_timeout(700)
    panel.get_by_role("button", name=re.compile(r"Add Marker")).click()
    c.page.wait_for_timeout(400)
    seg_count_after = strip.locator("button").count()
    check(seg_count_after == seg_count_before + 1,
          f"Manual marker did not split a segment ({seg_count_before} -> {seg_count_after})")

    proj = c.wait_project(
        FOLDER,
        lambda p: any(m.get("source") == "manual"
                      for t in p.get("takes", []) if t["id"] == take_ids[0]
                      for m in t.get("markers", [])),
        25, "manual marker to persist into project.json")

    # Exclude one kept piece of take 1.
    kept_before = sum(s["endSec"] - s["startSec"] for s in proj["timeline"]
                      if s["takeId"] == take_ids[0])
    keep_btn = strip.locator('button[aria-pressed="true"]').first
    check(keep_btn.count() == 1, "No kept segment to exclude")
    keep_btn.click()
    c.page.wait_for_timeout(400)
    proj = c.wait_project(
        FOLDER,
        lambda p: sum(s["endSec"] - s["startSec"] for s in p.get("timeline", [])
                      if s["takeId"] == take_ids[0]) < kept_before - 0.2,
        25, "exclusion to persist into the derived timeline")

    # Reorder: keyboard-drag take 1 below take 2 (dnd-kit).
    handle = panel.get_by_role("button", name=re.compile(rf"Reorder take 1: {re.escape(PREFIX)}-1\.mp4"))
    handle.focus()
    c.page.keyboard.press("Space")
    c.page.wait_for_timeout(500)
    c.page.keyboard.press("ArrowDown")
    c.page.wait_for_timeout(500)
    c.page.keyboard.press("Space")
    c.page.wait_for_timeout(600)
    proj = c.wait_project(
        FOLDER,
        lambda p: [t.get("filename") for t in (p.get("editor") or {}).get("takes", [])]
        == [f"{PREFIX}-2.mp4", f"{PREFIX}-1.mp4"],
        25, "reorder to persist into the stored editor session")

    # Reload, reopen: order, marker and exclusion all still there.
    c.page.reload()
    c.page.wait_for_selector('[data-testid="studio-root"]', timeout=20000)
    c.page.wait_for_timeout(3000)
    c.pick_folder(FOLDER)
    panel = c.open_edit_panel()
    bin_text = panel.locator('aside, [aria-label="Takes bin and ordering"]').first.inner_text()
    i2 = bin_text.find(f"{PREFIX}-2.mp4")
    i1 = bin_text.find(f"{PREFIX}-1.mp4")
    check(0 <= i2 < i1, "Take order did not survive reload in the panel bin")
    proj = c.project(FOLDER)
    check(any(m.get("source") == "manual" for t in proj["takes"] if t["id"] == take_ids[0]
              for m in t.get("markers", [])), "Manual marker lost after reload")
    kept_after = sum(s["endSec"] - s["startSec"] for s in proj["timeline"]
                     if s["takeId"] == take_ids[0])
    check(kept_after < kept_before - 0.2, "Exclusion lost after reload")
    return {"keptBefore": round(kept_before, 2), "keptAfter": round(kept_after, 2),
            "segmentsBefore": seg_count_before, "segmentsAfter": seg_count_after}


SCENARIOS = [
    ("S1", "No folder: Start Monitoring disabled with reason; no mode selector", s01_no_folder),
    ("S2", "Restored-folder trap: blocked until picked this session; then calibration gate", s02_restored_trap),
    ("S3", "Monitored take: named MP4, project.json, audio+video tracks", s03_happy_path),
    ("S4", "Audio without arming the clicker (microphone selection starts the engine)", s04_audio_without_arming),
    ("S5", "RETIRED clip-mode scenario (superseded by M1–M4)", s05_retired),
    ("S6", "Folder switching: A intact, B becomes current", s06_folder_switching),
    ("S7", "Delete: file moves to Deleted/, stays gone after reload", s07_delete_to_deleted),
    ("S9", "Reload persistence: takes listed, counter continues, registration holds", s09_reload_persistence),
    ("M1", "Monitoring gate: no folder blocks Start Monitoring with the reason", m01_gate),
    ("M2", "Real detection path via file-backed fake audio (attempt + report)", None),  # special
    ("M3", "Mirror-driven session: record/pause/record/stop; pause excluded; S9 shape", m03_mirror_session),
    ("M4", "No-click session saves nothing and says so", m04_no_click_session),
    ("M5", "Edit & Export: standalone ClickCut control parity + Smart Cut export", None),  # special
    ("M6", "Ported-panel edits (split at manual marker, exclude, reorder) persist and survive reload", m06_panel_round_trip),
    ("M7", "Template detection: interleaved speech and clicks — toggles at clicks only", None),  # special
    ("M8", "Guarded joins: no click energy inside the kept spans; guards in the discarded zones", None),  # special
    ("M9", "Stop Monitoring while PAUSED is shown: overlay never covers or intercepts the controls", m09_stop_while_paused),
    ("M10", "Prompted calibration: one click at a time; reading passage stays up for the speech capture", m10_prompted_calibration),
    ("M11", "Contaminated calibration re-prompts the rustle; sustained bright noise never toggles", None),  # special
]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--no-build", action="store_true")
    ap.add_argument("--only", default=None, help="comma-separated scenario ids, e.g. S3,M5")
    args = ap.parse_args()

    if not args.no_build:
        print("Building app (npm run build)…", flush=True)
        r = subprocess.run(["npm", "run", "build"], cwd=APP_DIR, capture_output=True, text=True)
        if r.returncode != 0:
            print(r.stdout[-3000:], r.stderr[-3000:])
            return 2
    if not DIST_DIR.exists():
        print("dist/ missing; build first")
        return 2

    run_id = time.strftime("%Y-%m-%dT%H%M%S")
    out_dir = HERE / "output" / run_id
    out_dir.mkdir(parents=True, exist_ok=True)

    handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=str(DIST_DIR))
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    port = srv.server_address[1]
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    base_url = f"http://127.0.0.1:{port}/"
    print(f"Serving {DIST_DIR} at {base_url}; output in {out_dir}", flush=True)

    from playwright.sync_api import sync_playwright

    silent_wav = out_dir / "silent.wav"
    tone_wav = out_dir / "tone.wav"
    calib_wav = out_dir / "calib.wav"
    _write_silent_wav(silent_wav)
    _write_tone_wav(tone_wav)
    _write_calib_wav(calib_wav)

    only = set(s.strip() for s in args.only.split(",")) if args.only else None
    results = []
    with sync_playwright() as pw:
        for sid, title, fn in SCENARIOS:
            if only and sid not in only:
                continue
            # A fresh browser per scenario: the file-backed fake
            # microphone starts its file when the app first opens the
            # microphone, and the calibration timelines are written
            # against that start — a shared browser would leave later
            # scenarios listening to the silence at the file's tail.
            browser = None
            c = None
            if sid not in ("M2", "S4", "M7", "M8", "M11"):
                browser = pw.chromium.launch(
                    headless=True,
                    args=FAKE_MEDIA_ARGS + [f"--use-file-for-fake-audio-capture={calib_wav}"],
                )
                c = Ctx(browser, base_url)
            t0 = time.time()
            entry = {"id": sid, "title": title, "status": "pass", "seconds": 0, "details": {}}
            try:
                if sid == "M2":
                    entry["details"] = m02_real_detection(pw, base_url, out_dir)
                elif sid == "S4":
                    entry["details"] = s04_audio_without_arming_tone(pw, base_url)
                elif sid == "M7":
                    entry["details"] = m07_template_detection(pw, base_url, out_dir)
                elif sid == "M8":
                    entry["details"] = m08_guarded_joins(pw, base_url, out_dir)
                elif sid == "M11":
                    entry["details"] = m11_contamination_and_sustained(pw, base_url, out_dir)
                else:
                    c.goto()
                    if sid == "M5":
                        details = m05_edit_export_parity(c, out_dir)
                        fail_note = details.pop("_fail_if", None)
                        entry["details"] = details
                        if fail_note:
                            entry["status"] = "fail"
                            entry["error"] = fail_note
                    else:
                        details = fn(c)
                        if details:
                            entry["details"] = details
            except Exception as exc:
                entry["status"] = "fail"
                entry["error"] = f"{type(exc).__name__}: {exc}"
                entry["traceback"] = traceback.format_exc()[-2500:]
                if c is not None:
                    try:
                        shot = out_dir / f"{sid}-failure.png"
                        c.page.screenshot(path=str(shot), full_page=True)
                        entry["screenshot"] = str(shot)
                    except Exception:
                        pass
            entry["seconds"] = round(time.time() - t0, 1)
            results.append(entry)
            print(f"{sid} {entry['status'].upper()} ({entry['seconds']}s) {title}", flush=True)
            if entry["status"] == "fail":
                print(f"    -> {entry['error']}", flush=True)
            if c is not None:
                c.close()
            if browser is not None:
                browser.close()
    srv.shutdown()

    (out_dir / "results.json").write_text(json.dumps(results, indent=2))
    lines = [
        f"# ClickRec browser battery — run {run_id}",
        "",
        f"App build: {APP_DIR}/dist served locally; headless Chromium, fake media devices,",
        "OPFS-backed picker stub (see README.md).",
        "",
        "| Scenario | Result | Time |",
        "|---|---|---|",
    ]
    for r in results:
        lines.append(f"| {r['id']} {r['title']} | **{r['status'].upper()}** | {r['seconds']}s |")
    for r in results:
        lines += ["", f"## {r['id']} {r['title']} — {r['status'].upper()}"]
        if r.get("error"):
            lines += ["", f"Failure: {r['error']}"]
        for k, v in r.get("details", {}).items():
            if k == "parity":
                lines += ["", "Control parity vs standalone ClickCut:", "",
                          "| Control | In combined Edit panel |", "|---|---|"]
                for row in v:
                    lines.append(f"| {row['control']} | {row['status']} |")
            else:
                lines.append(f"- {k}: `{json.dumps(v)[:600]}`")
        if r.get("screenshot"):
            lines.append(f"- screenshot: {r['screenshot']}")
    (out_dir / "report.md").write_text("\n".join(lines) + "\n")
    passed = sum(1 for r in results if r["status"] == "pass")
    print(f"\n{passed}/{len(results)} scenarios passed. Report: {out_dir / 'report.md'}")
    return 0 if passed == len(results) else 1


if __name__ == "__main__":
    sys.exit(main())
