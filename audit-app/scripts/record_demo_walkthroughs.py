#!/usr/bin/env python3
"""Record silent 1080p demo walkthroughs of Best Take (student + teacher).

Reusable Playwright "demo director": an injected DOM cursor with click
ripples and fading plain-English callout bubbles, deterministic DOM clicks
and timer polling (polling=100), desktop viewport 1440x900, transcoded
with ffmpeg to 1920x1080 H.264 MP4 (yuv420p, faststart, silent).

Everything runs against local demo data only:
  * Teacher: a local mock Canvas HTTP server serving the bundled demo
    submissions (audit-app/demo-zips) into a Sandbox course, plus the
    local Teacher Audit server. No real Canvas, no real student data.
  * Student: the local webapp/ static page with a generated demo clip.
    BestTake Record is served from clickrec/dist when a local build
    exists; otherwise the public Record page is opened with Chromium
    fake camera/microphone devices and nothing is submitted anywhere.

Run (nvidia4060):
    ~/.cache/besttake-pw-e2e/venv/bin/python \
        audit-app/scripts/record_demo_walkthroughs.py \
        --out /tmp/besttake-p9-20261222

ffmpeg/ffprobe are resolved from $FFMPEG/$FFPROBE, PATH, a Windows
WinGet install under /mnt/c (WSL interop, paths converted with wslpath),
or Playwright's bundled ffmpeg, in that order.
"""
from __future__ import annotations

import argparse
import functools
import glob
import http.server
import json
import os
import shutil
import socketserver
import subprocess
import sys
import tempfile
import threading
from pathlib import Path
from urllib.parse import urlparse

APP_DIR = Path(__file__).resolve().parent.parent          # audit-app/
REPO_DIR = APP_DIR.parent                                  # repo root
VIEWPORT = {"width": 1440, "height": 900}
GAPS: list[str] = []


def gap(msg: str) -> None:
    GAPS.append(msg)
    print(f"GAP: {msg}", flush=True)


# ---------------------------------------------------------------- ffmpeg --
def _find_tool(name: str) -> str | None:
    env = os.environ.get(name.upper())
    if env and Path(env).exists():
        return env
    found = shutil.which(name)
    if found:
        return found
    winget = glob.glob(
        "/mnt/c/Users/*/AppData/Local/Microsoft/WinGet/Packages/"
        f"Gyan.FFmpeg*/**/bin/{name}.exe", recursive=True)
    if winget:
        return sorted(winget)[-1]
    bundled = glob.glob(str(Path.home() / ".cache/ms-playwright/ffmpeg-*/ffmpeg-linux"))
    if name == "ffmpeg" and bundled:
        return sorted(bundled)[-1]
    return None


FFMPEG = _find_tool("ffmpeg")
FFPROBE = _find_tool("ffprobe")


def _path_arg(tool: str, p: str | Path) -> str:
    """Convert a WSL path for a Windows .exe tool."""
    p = str(p)
    if tool.endswith(".exe") and p.startswith("/"):
        out = subprocess.run(["wslpath", "-w", p], capture_output=True,
                             text=True, timeout=15)
        if out.returncode == 0:
            return out.stdout.strip()
    return p


def run_ff(tool: str, args: list[str], timeout: int = 300) -> subprocess.CompletedProcess:
    conv = [_path_arg(tool, a) if a.startswith("/") else a for a in args]
    return subprocess.run([tool, *conv], capture_output=True, text=True,
                          timeout=timeout)


def transcode_1080p(webm: Path, mp4: Path) -> None:
    vf = ("scale=1920:1080:force_original_aspect_ratio=decrease,"
          "pad=1920:1080:(ow-iw)/2:(oh-ih)/2:color=0x111111,fps=30")
    r = run_ff(FFMPEG, ["-y", "-hide_banner", "-loglevel", "error",
                        "-i", str(webm), "-vf", vf, "-an",
                        "-c:v", "libx264", "-preset", "medium", "-crf", "20",
                        "-pix_fmt", "yuv420p", "-movflags", "+faststart",
                        str(mp4)])
    if r.returncode != 0:
        raise RuntimeError(f"ffmpeg transcode failed: {r.stderr[-800:]}")


def probe(mp4: Path) -> dict:
    if not FFPROBE:
        return {"error": "ffprobe not found"}
    r = run_ff(FFPROBE, ["-v", "error", "-select_streams", "v:0",
                         "-show_entries", "stream=codec_name,width,height",
                         "-show_entries", "format=duration,size",
                         "-of", "json", str(mp4)], timeout=60)
    return json.loads(r.stdout)


def frame_check(mp4: Path, out_dir: Path, tag: str) -> list[dict]:
    """Extract 3 frames; report size and mean luma (YAVG) to catch blanks."""
    info = probe(mp4)
    dur = float(info.get("format", {}).get("duration", 0) or 0)
    frames = []
    for i, frac in enumerate((0.2, 0.5, 0.85)):
        png = out_dir / f"{tag}_frame{i}.png"
        run_ff(FFMPEG, ["-y", "-hide_banner", "-loglevel", "error",
                        "-ss", f"{dur * frac:.2f}", "-i", str(mp4),
                        "-frames:v", "1", str(png)], timeout=60)
        yavg = None
        if png.exists():
            r = run_ff(FFMPEG, ["-hide_banner", "-i", str(png), "-vf",
                                "signalstats,metadata=print:"
                                "key=lavfi.signalstats.YAVG",
                                "-f", "null", "-"], timeout=60)
            for line in r.stderr.splitlines():
                if "YAVG=" in line:
                    try:
                        yavg = round(float(line.rsplit("YAVG=", 1)[1]), 1)
                    except ValueError:
                        pass
                    break
        frames.append({"file": str(png),
                       "bytes": png.stat().st_size if png.exists() else 0,
                       "yavg": yavg})
    return frames


# ---------------------------------------------------------------- overlay --
OVERLAY_JS = r"""
(() => {
  if (window.__demoOverlay) return;
  window.__demoOverlay = true;
  const css = document.createElement('style');
  css.textContent = `
    #demo-cursor{position:fixed;left:0;top:0;width:26px;height:26px;z-index:2147483647;
      pointer-events:none;transform:translate(-4px,-2px);transition:none;
      filter:drop-shadow(0 1px 3px rgba(0,0,0,.55))}
    .demo-ripple{position:fixed;width:14px;height:14px;border:3px solid #ffb020;
      border-radius:50%;z-index:2147483646;pointer-events:none;
      transform:translate(-50%,-50%);animation:demo-rip .65s ease-out forwards}
    @keyframes demo-rip{from{width:14px;height:14px;opacity:1}
      to{width:64px;height:64px;opacity:0}}
    #demo-callout{position:fixed;left:50%;bottom:44px;transform:translateX(-50%) translateY(12px);
      max-width:78%;background:rgba(12,18,28,.93);color:#fff;font:600 25px/1.35 system-ui,sans-serif;
      padding:15px 26px;border-radius:14px;border:1px solid rgba(255,255,255,.25);
      z-index:2147483647;pointer-events:none;opacity:0;transition:opacity .45s ease,transform .45s ease;
      text-align:center;box-shadow:0 10px 34px rgba(0,0,0,.45)}`;
  document.documentElement.appendChild(css);
  const cur = document.createElement('div');
  cur.id = 'demo-cursor';
  cur.innerHTML = '<svg width="26" height="26" viewBox="0 0 26 26">' +
    '<path d="M5 2 L21 13 L13.5 14.5 L17 22 L13.5 23.5 L10 16 L5.5 20 Z" ' +
    'fill="#fff" stroke="#111" stroke-width="1.6" stroke-linejoin="round"/></svg>';
  document.documentElement.appendChild(cur);
  const box = document.createElement('div');
  box.id = 'demo-callout';
  document.documentElement.appendChild(box);
  window.__demoCursor = (x, y) => { cur.style.left = x + 'px'; cur.style.top = y + 'px'; };
  window.__demoRipple = (x, y) => {
    const r = document.createElement('div');
    r.className = 'demo-ripple'; r.style.left = x + 'px'; r.style.top = y + 'px';
    document.documentElement.appendChild(r);
    setTimeout(() => r.remove(), 750);
  };
  window.__demoCallout = (text) => {
    if (!text) { box.style.opacity = '0'; return; }
    box.textContent = text;
    box.style.opacity = '1';
    box.style.transform = 'translateX(-50%) translateY(0)';
  };
})();
"""


class Director:
    """Animated cursor + callouts over deterministic DOM interactions."""

    def __init__(self, page):
        self.page = page
        self.x, self.y = 720, 450

    def ensure_overlay(self):
        self.page.evaluate(OVERLAY_JS)
        self.page.evaluate(f"window.__demoCursor({self.x},{self.y})")

    def callout(self, text: str, hold_ms: int = 2600):
        self.ensure_overlay()
        self.page.evaluate(f"window.__demoCallout({json.dumps(text)})")
        self.page.wait_for_timeout(hold_ms)

    def hide_callout(self):
        self.page.evaluate("window.__demoCallout('')")

    def move_to(self, x: float, y: float, steps: int = 22):
        self.ensure_overlay()
        for i in range(1, steps + 1):
            t = i / steps
            ease = t * t * (3 - 2 * t)
            cx = self.x + (x - self.x) * ease
            cy = self.y + (y - self.y) * ease
            self.page.evaluate(f"window.__demoCursor({cx:.0f},{cy:.0f})")
            self.page.mouse.move(cx, cy)
            self.page.wait_for_timeout(28)
        self.x, self.y = x, y

    def _center(self, locator):
        locator.evaluate("el => el.scrollIntoView({block:'center'})")
        self.page.wait_for_timeout(350)
        b = locator.bounding_box()
        if not b:
            raise RuntimeError("element has no bounding box")
        return b["x"] + b["width"] / 2, b["y"] + b["height"] / 2

    def hover(self, locator, hold_ms: int = 700):
        x, y = self._center(locator)
        self.move_to(x, y)
        self.page.wait_for_timeout(hold_ms)

    def click(self, locator, hold_ms: int = 800):
        """Move the visible cursor there, ripple, then a DOM click."""
        x, y = self._center(locator)
        self.move_to(x, y)
        self.page.evaluate(f"window.__demoRipple({x:.0f},{y:.0f})")
        self.page.wait_for_timeout(220)
        locator.evaluate("el => el.click()")   # deterministic DOM click
        self.page.wait_for_timeout(hold_ms)

    def wait(self, expr: str, timeout: int = 15000):
        self.page.wait_for_function(expr, polling=100, timeout=timeout)

    def scroll_to(self, locator, hold_ms: int = 900):
        locator.evaluate("el => el.scrollIntoView({block:'center',behavior:'smooth'})")
        self.page.wait_for_timeout(hold_ms)


# ------------------------------------------------------------- mock canvas --
class _MockCanvasState:
    """Sandbox course with the bundled demo submissions (demo data only)."""

    def __init__(self, demo_zips_dir: Path):
        self.demo_zips_dir = demo_zips_dir
        self.courses = [{"id": 9001, "name": "Demo Sandbox 001",
                         "course_code": "SANDBOX-001",
                         "workflow_state": "unpublished",
                         "enrollments": [{"type": "teacher"}]}]
        demo_files = [
            (5001, "Demo MEB HW1: Adiabatic Mixing Chamber",
             "01-MEB-HW1-Maya-A-Classroom.zip"),
            (5002, "Demo MEB HW2: Feed Heater Energy Balance",
             "02-MEB-HW2-Devon-Bplus-DormErase.zip"),
            (5003, "Demo MEB HW3: Recycle Splitter Balance",
             "04-MEB-HW3-Priya-Take2-A-StudyRoom.zip"),
            (5004, "Demo Thermo HW1: First Law Open System",
             "05-Thermo-HW1-Maya-A-Classroom.zip"),
            (5005, "Demo Thermo HW2: Isothermal Compression",
             "07-Thermo-HW2-Alex-Trimmed-BestTake.zip"),
            (5006, "Demo Thermo HW3: Carnot Heat Engine",
             "08-Thermo-HW3-Devon-Bplus-Dorm.zip"),
        ]
        self.assignments = {9001: []}
        self.submissions = {}
        for aid, aname, fname in demo_files:
            self.assignments[9001].append(
                {"id": aid, "name": aname, "published": True,
                 "points_possible": 10,
                 "description": "<p>[Best Take Demo v1]</p>"})
            self.submissions[(9001, aid)] = [{
                "user_id": 4642940,
                "user": {"id": 4642940, "name": "Test Student"},
                "workflow_state": "submitted", "attempt": 1,
                "submitted_at": "2026-12-21T12:52:00Z",
                "attachments": [{"id": aid * 10, "filename": fname,
                                 "url": f"__BASE__/files/{fname}",
                                 "size": (demo_zips_dir / fname).stat().st_size}]}]


def _start_mock_canvas(state: _MockCanvasState):
    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def _json(self, code, obj):
            raw = json.dumps(obj).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self):
            p = urlparse(self.path).path
            base = f"http://127.0.0.1:{self.server.server_address[1]}"
            if p == "/api/v1/users/self":
                return self._json(200, {"id": 101, "name": "Demo Teacher"})
            if p == "/api/v1/courses":
                return self._json(200, state.courses)
            if p.startswith("/api/v1/courses/") and p.endswith("/assignments"):
                return self._json(200, state.assignments.get(int(p.split("/")[4]), []))
            if "/assignments/" in p and p.endswith("/submissions"):
                parts = p.split("/")
                subs = json.loads(json.dumps(
                    state.submissions.get((int(parts[4]), int(parts[6])), [])
                ).replace("__BASE__", base))
                return self._json(200, subs)
            if p.startswith("/api/v1/courses/") and p.endswith("/users"):
                return self._json(200, [{"id": 4642940, "name": "Test Student",
                                         "email": "test@demo.example"}])
            if p.startswith("/files/"):
                fp = state.demo_zips_dir / p.split("/files/", 1)[1]
                if not fp.exists():
                    return self._json(404, {"error": "not found"})
                data = fp.read_bytes()
                self.send_response(200)
                self.send_header("Content-Type", "application/zip")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
                return
            self._json(404, {"error": f"unhandled {p}"})

    srv = socketserver.ThreadingTCPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv, f"http://127.0.0.1:{srv.server_address[1]}"


def _static_server(root: Path):
    class Quiet(http.server.SimpleHTTPRequestHandler):
        def log_message(self, *args):
            pass

    srv = socketserver.ThreadingTCPServer(
        ("127.0.0.1", 0),
        functools.partial(Quiet, directory=str(root)))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv, f"http://127.0.0.1:{srv.server_address[1]}"


def _demo_clip(path: Path, seconds: int = 10, size: str = "640x360") -> Path:
    """Generated moving test-pattern clip (no real recording)."""
    r = run_ff(FFMPEG, ["-y", "-hide_banner", "-loglevel", "error",
                        "-f", "lavfi",
                        "-i", f"testsrc2=size={size}:rate=25:duration={seconds}",
                        "-f", "lavfi", "-i",
                        f"sine=frequency=440:duration={seconds}",
                        "-c:v", "libx264", "-preset", "ultrafast",
                        "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest",
                        str(path)])
    if r.returncode != 0:
        raise RuntimeError(f"demo clip failed: {r.stderr[-500:]}")
    return path


# ----------------------------------------------------------------- scenes --
def record_teacher(pw, out_dir: Path, raw_dir: Path) -> Path:
    sys.path.insert(0, str(APP_DIR))
    import web  # noqa: E402  (web before server: circular-import order)
    import server as audit_server  # noqa: E402

    tmp = Path(tempfile.mkdtemp(prefix="bt_demo_teacher_"))
    canvas_srv, canvas_url = _start_mock_canvas(
        _MockCanvasState(APP_DIR / "demo-zips"))
    cfg = {"canvas_base_url": canvas_url,
           "canvas_token": "demo-mock-not-a-real-token",
           "worker_base_url": "https://hw-grading.example.invalid",
           "data_dir": str(tmp / "data"), "courses_auto": True,
           "course_ids": [9001]}
    (tmp / "data").mkdir(parents=True)
    cfg_path = tmp / "config.json"          # temp only; never committed
    cfg_path.write_text(json.dumps(cfg), encoding="utf-8")
    orig_cfg = web.CONFIG_PATH
    web.CONFIG_PATH = cfg_path
    web.invalidate_scan_cache()
    web.add_mark_entry(cfg, "9001_5001_4642940", name="Maya Patel (Demo)",
                       email="test@demo.example", t=12.5,
                       note="Clear mass balance setup")

    def _video_fn(cfg_, unit_id, _yt_url):
        dst = web.youtube_video_path(cfg_, unit_id)
        dst.parent.mkdir(parents=True, exist_ok=True)
        return _demo_clip(dst, seconds=12)

    web.auto_pipeline(cfg, video_fn=_video_fn)
    app_srv = audit_server.QuietServer(("127.0.0.1", 0), audit_server.Handler)
    threading.Thread(target=app_srv.serve_forever, daemon=True).start()
    app_url = f"http://127.0.0.1:{app_srv.server_address[1]}"

    browser = pw.chromium.launch(headless=True, args=["--no-sandbox"])
    ctx = browser.new_context(
        viewport=VIEWPORT, record_video_dir=str(raw_dir),
        record_video_size=VIEWPORT,
        permissions=["clipboard-read", "clipboard-write"])
    page = ctx.new_page()
    d = Director(page)
    try:
        # Dashboard: Sandbox Demo Mode submissions.
        page.goto(f"{app_url}/", wait_until="networkidle")
        d.wait("() => document.querySelector('#subs tr')")
        d.callout("Teacher Audit: demo submissions from the Canvas Sandbox course")
        d.hover(page.locator("#subs tr").first, 900)
        d.callout("Each row is one student submission, with checks, grade and time marks")

        # Marks pill -> Video Wall zoom: Time marks / Critique / Transcript.
        pill = page.locator("#subs td:nth-child(7) a.mark-pill").first
        if pill.count():
            d.callout("Open the time marks for this submission")
            d.click(pill)
            d.wait("() => { const z = document.getElementById('zoom');"
                   " return z && !z.hidden; }")
            page.wait_for_timeout(1200)
            d.callout("Time marks: notes pinned to moments in the recording")
            d.scroll_to(page.locator('#zoominfo .panel[data-panel="marks"]'))
            d.callout("The critique explains what was right, and asks a follow-up question")
            d.scroll_to(page.locator('#zoominfo .panel[data-panel="critique"]'), 1600)
            d.callout("The full transcript sits beside the critique")
            d.scroll_to(page.locator('#zoominfo .panel[data-panel="transcript"]'), 1400)
            for kind, label in (("z-transcript", "transcript"),
                                ("z-critique", "critique"),
                                ("z-marks", "time marks")):
                btn = page.locator(f'button[data-copy="{kind}"]')
                if btn.count():
                    d.callout(f"One click copies the {label}")
                    d.click(btn, 900)
                else:
                    gap(f"copy button {kind} not found on wall zoom")
        else:
            gap("no marks pill on dashboard; zoom panels not shown")

        # Video Wall grid + master filmstrip scrub.
        page.goto(f"{app_url}/wall", wait_until="networkidle")
        d.wait("() => document.querySelector('#grid .tile')")
        d.callout("The Video Wall shows every submission at once")
        page.wait_for_timeout(1000)
        scrub = page.locator("#scrub")
        if scrub.count():
            d.callout("Drag the master scrub bar to move every video together")
            box = scrub.bounding_box()
            d.move_to(box["x"] + box["width"] * 0.08, box["y"] + box["height"] / 2)
            for frac in (0.2, 0.4, 0.6, 0.8):
                page.evaluate(
                    f"() => {{ const s = document.getElementById('scrub');"
                    f" s.value = {int(frac * 1000)};"
                    f" s.dispatchEvent(new Event('input')); }}")
                b = scrub.bounding_box()
                d.move_to(b["x"] + b["width"] * frac, b["y"] + b["height"] / 2,
                          steps=10)
                page.wait_for_timeout(650)
            page.evaluate("() => document.getElementById('scrub')"
                          ".dispatchEvent(new Event('change'))")
            page.wait_for_timeout(700)
        else:
            gap("master scrub #scrub not found on Video Wall")

        # Homework Packages.
        page.goto(f"{app_url}/packages", wait_until="networkidle")
        d.callout("Homework Packages: build the grading package for an assignment")
        drawer = page.locator("#authorDrawer > summary")
        if drawer.count():
            d.click(drawer, 1200)
            d.wait("() => document.getElementById('pkgWorkflowGuide')", 5000)
            d.scroll_to(page.locator("#pkgWorkflowGuide"), 1800)
        else:
            gap("packages author drawer not found")
        d.callout("That is the teacher side: wall, marks, critique, transcript, packages",
                  3000)
        d.hide_callout()
        page.wait_for_timeout(500)
    finally:
        video = page.video
        ctx.close()
        browser.close()
        app_srv.shutdown()
        canvas_srv.shutdown()
        web.CONFIG_PATH = orig_cfg
        web.invalidate_scan_cache()
        shutil.rmtree(tmp, ignore_errors=True)
    webm = Path(video.path())
    mp4 = out_dir / "teacher_audit_walkthrough.mp4"
    transcode_1080p(webm, mp4)
    return mp4


def record_student(pw, out_dir: Path, raw_dir: Path, work: Path) -> Path:
    clip = _demo_clip(work / "demo_clip.mp4", seconds=10)
    # Fake camera feed file (y4m) + fake microphone tone for Chromium.
    y4m = work / "fake_camera.y4m"
    run_ff(FFMPEG, ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi",
                    "-i", "testsrc2=size=640x480:rate=15:duration=30",
                    "-pix_fmt", "yuv420p", str(y4m)])
    args = ["--no-sandbox", "--use-fake-device-for-media-stream",
            "--use-fake-ui-for-media-stream",
            "--autoplay-policy=no-user-gesture-required"]
    if y4m.exists() and y4m.stat().st_size > 0:
        args.append(f"--use-file-for-fake-video-capture={y4m}")
    else:
        gap("fake camera y4m not generated; using Chromium default fake device")

    web_srv, web_url = _static_server(REPO_DIR / "webapp")
    dist = REPO_DIR / "clickrec" / "dist"
    if (dist / "index.html").exists():
        rec_srv, rec_base = _static_server(dist)
        record_url = rec_base + "/"
        print("Record source: local clickrec/dist")
    else:
        rec_srv = None
        record_url = "https://best-take.pages.dev/record/"
        gap("clickrec/dist not built locally (offline npm cache incomplete); "
            "Record shown from the public page with fake devices, "
            "nothing submitted")

    browser = pw.chromium.launch(headless=True, args=args)
    ctx = browser.new_context(viewport=VIEWPORT,
                              record_video_dir=str(raw_dir),
                              record_video_size=VIEWPORT,
                              permissions=["camera", "microphone"])
    page = ctx.new_page()
    d = Director(page)
    try:
        link = (f"{web_url}/?w=https://hw-grading.example.invalid"
                f"&pkg=demo%20v1&ph={'0' * 64}"
                "&course=Demo%20Sandbox&asg=Demo%20HW1")
        page.goto(link, wait_until="networkidle")
        page.wait_for_timeout(1200)
        d.callout("Student page: send your practice recording for grading feedback")
        d.scroll_to(page.locator("#mediaChooseBtn"))
        d.callout("Step 1: choose the recording file from your computer")
        page.locator("#mediaFile").set_input_files(str(clip))
        try:
            d.wait("() => { const s = document.getElementById('mediaStatus');"
                   " return s && s.textContent.trim().length > 0; }", 8000)
        except Exception:
            gap("mediaStatus did not update after choosing demo clip")
        page.wait_for_timeout(1600)
        d.callout("Step 2: list names or words to remove from the transcript")
        scrub = page.locator("#scrubField")
        d.click(scrub, 400)
        scrub.press_sequentially("my name, my school", delay=55)
        page.wait_for_timeout(900)
        d.callout("Step 3: transcribe on this computer, then send for grading")
        d.scroll_to(page.locator("#runBtn"), 1500)
        d.scroll_to(page.locator("#submitJobBtn"), 1500)
        d.callout("No recording yet? Open BestTake Record to make one")
        d.scroll_to(page.locator(".recordbanner a"), 1200)

        # BestTake Record with the fake webcam/microphone feed.
        page.goto(record_url, wait_until="networkidle")
        page.wait_for_timeout(2500)
        d.callout("BestTake Record: record with your camera and microphone")
        clicked = False
        for label in ("Enable camera", "Start camera", "Turn on camera",
                      "Allow camera", "Start", "Record"):
            btn = page.get_by_role("button", name=label, exact=False)
            if btn.count() and btn.first.is_visible():
                try:
                    d.click(btn.first, 2500)
                    clicked = True
                    print(f"Record: clicked '{label}'")
                    break
                except Exception as exc:
                    gap(f"Record button '{label}' click failed: {exc}")
        if not clicked:
            gap("no camera/record start button found on Record page; "
                "showing its opening screen only")
        try:
            d.wait("() => [...document.querySelectorAll('video')]"
                   ".some(v => v.videoWidth > 0)", 8000)
            d.callout("The camera preview is live — this demo uses a test pattern feed",
                      3200)
        except Exception:
            gap("no live video preview detected on Record page")
            page.wait_for_timeout(2000)
        d.callout("Record your explanation, review it, then send it from the student page",
                  3200)
        d.hide_callout()
        page.wait_for_timeout(500)
    finally:
        video = page.video
        ctx.close()
        browser.close()
        web_srv.shutdown()
        if rec_srv:
            rec_srv.shutdown()
    webm = Path(video.path())
    mp4 = out_dir / "student_submission_record.mp4"
    transcode_1080p(webm, mp4)
    return mp4


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--out", default="/tmp/besttake-p9-20261222")
    ap.add_argument("--only", choices=("student", "teacher"), default=None)
    a = ap.parse_args()
    if not FFMPEG:
        print("ERROR: ffmpeg not found (PATH, WinGet, or Playwright bundle)")
        return 2
    print(f"ffmpeg: {FFMPEG}\nffprobe: {FFPROBE}")
    out_dir = Path(a.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    raw_dir = out_dir / "raw-webm"
    raw_dir.mkdir(exist_ok=True)
    work = Path(tempfile.mkdtemp(prefix="bt_demo_work_"))

    from playwright.sync_api import sync_playwright
    results = {}
    with sync_playwright() as pw:
        if a.only != "teacher":
            mp4 = record_student(pw, out_dir, raw_dir, work)
            results[mp4.name] = {"probe": probe(mp4),
                                 "frames": frame_check(mp4, out_dir, "student")}
        if a.only != "student":
            mp4 = record_teacher(pw, out_dir, raw_dir)
            results[mp4.name] = {"probe": probe(mp4),
                                 "frames": frame_check(mp4, out_dir, "teacher")}
    print(json.dumps({"videos": results, "gaps": GAPS}, indent=2))
    ok = True
    for name, r in results.items():
        fmt, stream = r["probe"].get("format", {}), \
            (r["probe"].get("streams") or [{}])[0]
        good = (float(fmt.get("duration", 0)) > 10
                and stream.get("width") == 1920
                and stream.get("height") == 1080
                and int(fmt.get("size", 0)) > 0)
        print(f"{'OK ' if good else 'FAIL'} {name}: "
              f"{fmt.get('duration')}s {stream.get('width')}x"
              f"{stream.get('height')} {stream.get('codec_name')} "
              f"{fmt.get('size')} bytes")
        ok = ok and good
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
