"""Deterministic Playwright + HTTP server harness for ClickRec E2E tests.

Provides:
- SubpathStaticServer: in-process ThreadingHTTPServer serving clickrec/dist/ at
  both '/' and '/antigravity/clickrec/' (and site/ at '/antigravity/' if present),
  with accurate MIME types and Cache-Control: no-store.
- VitePreviewServer: optional context manager launching `npx vite preview`.
- launch_chromium(): launches headless Chromium with deterministic fake-media flags.
- ClickRecTestCase(unittest.TestCase): shared server/browser, isolated context/page/
  temp_dir per test, automatic pageerror & console.error capture.
- Reusable init_script factories for permission denial, missing devices, two fake
  cameras, getDisplayMedia mock, audio constraint spy, wake lock spy, and
  showDirectoryPicker AbortError.
- generate_clicker_wav(): synthetic 5.5 kHz dog-clicker RIFF WAVE generator.
"""

from __future__ import annotations

import functools
import http.server
import json
import math
import os
import posixpath
import signal
import socket
import struct
import subprocess
import tempfile
import threading
import time
import unittest
import urllib.parse
import urllib.request
import wave
from pathlib import Path
from typing import Any, Sequence

from playwright.sync_api import Browser, BrowserContext, Locator, Page, Playwright, sync_playwright

REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_DIST_DIR = REPO_ROOT / "clickrec" / "dist"
DEFAULT_SITE_DIR = REPO_ROOT / "site"
SUBPATH_PREFIX = "/antigravity/clickrec"

EXPLICIT_MIME_TYPES: dict[str, str] = {
    ".html": "text/html; charset=utf-8",
    ".htm": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml",
    ".webmanifest": "application/manifest+json",
    ".json": "application/json",
    ".wasm": "application/wasm",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".ico": "image/x-icon",
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".wav": "audio/wav",
}

CHROMIUM_FAKE_MEDIA_ARGS: tuple[str, ...] = (
    "--use-fake-ui-for-media-stream",
    "--use-fake-device-for-media-stream",
    "--autoplay-policy=no-user-gesture-required",
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    "--no-sandbox",
)


# ---------------------------------------------------------------------------
# Static Subpath HTTP Server
# ---------------------------------------------------------------------------


class _SubpathRequestHandler(http.server.SimpleHTTPRequestHandler):
    """Serves clickrec/dist at '/' and '/antigravity/clickrec/', and site/ at '/antigravity/'."""

    def __init__(
        self,
        *args: Any,
        dist_dir: Path,
        site_dir: Path | None = None,
        verbose: bool = False,
        **kwargs: Any,
    ) -> None:
        self._dist_dir = dist_dir.resolve()
        self._site_dir = site_dir.resolve() if site_dir and site_dir.is_dir() else None
        self._verbose = verbose
        super().__init__(*args, directory=str(self._dist_dir), **kwargs)

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        if self._verbose:
            super().log_message(format, *args)

    def end_headers(self) -> None:
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def guess_type(self, path: str | os.PathLike[str]) -> str:
        ext = Path(str(path)).suffix.lower()
        if ext in EXPLICIT_MIME_TYPES:
            return EXPLICIT_MIME_TYPES[ext]
        return super().guess_type(path)

    def do_GET(self) -> None:
        parsed = urllib.parse.urlsplit(self.path)
        if parsed.path == SUBPATH_PREFIX:
            target = SUBPATH_PREFIX + "/"
            if parsed.query:
                target += "?" + parsed.query
            self.send_response(301)
            self.send_header("Location", target)
            self.end_headers()
            return
        if parsed.path == "/antigravity" and self._site_dir is not None:
            self.send_response(301)
            self.send_header("Location", "/antigravity/")
            self.end_headers()
            return
        super().do_GET()

    def translate_path(self, path: str) -> str:
        parsed = urllib.parse.urlsplit(path)
        url_path = urllib.parse.unquote(parsed.path)

        base_dir = self._dist_dir
        rel_path = url_path

        if url_path == SUBPATH_PREFIX or url_path.startswith(SUBPATH_PREFIX + "/"):
            rel_path = url_path[len(SUBPATH_PREFIX) :] or "/"
            base_dir = self._dist_dir
        elif (
            self._site_dir is not None
            and (url_path == "/antigravity" or url_path.startswith("/antigravity/"))
        ):
            rel_path = url_path[len("/antigravity") :] or "/"
            base_dir = self._site_dir

        # Normalize and prevent directory traversal
        norm = posixpath.normpath(rel_path)
        parts = [p for p in norm.split("/") if p and p not in (".", "..")]
        target = base_dir.joinpath(*parts) if parts else base_dir
        try:
            resolved = target.resolve()
            if not resolved.is_relative_to(base_dir):
                return str(base_dir / "__forbidden__")
        except OSError:
            return str(base_dir / "__invalid__")
        return str(resolved)


class SubpathStaticServer:
    """In-process ThreadingHTTPServer mounting clickrec/dist at '/' and '/antigravity/clickrec/'."""

    def __init__(
        self,
        dist_dir: Path | str,
        *,
        site_dir: Path | str | None = DEFAULT_SITE_DIR,
        host: str = "127.0.0.1",
        port: int = 0,
        verbose: bool = False,
    ) -> None:
        self.dist_dir = Path(dist_dir).resolve()
        self.site_dir = Path(site_dir).resolve() if site_dir is not None else None
        self.host = host
        self.requested_port = port
        self.verbose = verbose or os.environ.get("CLICKREC_E2E_VERBOSE") == "1"
        self._server: http.server.ThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None

    @property
    def port(self) -> int:
        if self._server is None:
            raise RuntimeError("SubpathStaticServer is not started")
        return int(self._server.server_address[1])

    @property
    def base_url(self) -> str:
        return f"http://{self.host}:{self.port}"

    @property
    def subpath_url(self) -> str:
        return f"http://{self.host}:{self.port}{SUBPATH_PREFIX}/"

    def start(self) -> "SubpathStaticServer":
        if not self.dist_dir.is_dir():
            raise FileNotFoundError(f"dist_dir does not exist: {self.dist_dir}")
        handler = functools.partial(
            _SubpathRequestHandler,
            dist_dir=self.dist_dir,
            site_dir=self.site_dir,
            verbose=self.verbose,
        )
        self._server = http.server.ThreadingHTTPServer((self.host, self.requested_port), handler)
        self._server.daemon_threads = True
        self._thread = threading.Thread(
            target=self._server.serve_forever,
            name="clickrec-e2e-static-server",
            daemon=True,
        )
        self._thread.start()
        return self

    def stop(self) -> None:
        if self._server is not None:
            self._server.shutdown()
            self._server.server_close()
            self._server = None
        if self._thread is not None:
            self._thread.join(timeout=3.0)
            self._thread = None

    def __enter__(self) -> "SubpathStaticServer":
        return self.start()

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.stop()


# ---------------------------------------------------------------------------
# Optional Vite Preview Server
# ---------------------------------------------------------------------------


def _find_free_port(host: str = "127.0.0.1") -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind((host, 0))
        return int(sock.getsockname()[1])


class VitePreviewServer:
    """Context manager launching `npx vite preview` with readiness polling and clean teardown."""

    def __init__(
        self,
        app_dir: Path | str = REPO_ROOT / "clickrec",
        *,
        host: str = "127.0.0.1",
        port: int | None = None,
        ready_timeout_sec: float = 15.0,
    ) -> None:
        self.app_dir = Path(app_dir).resolve()
        self.host = host
        self.port = port or _find_free_port(host)
        self.ready_timeout_sec = ready_timeout_sec
        self._proc: subprocess.Popen[bytes] | None = None

    @property
    def base_url(self) -> str:
        return f"http://{self.host}:{self.port}"

    @property
    def subpath_url(self) -> str:
        return f"http://{self.host}:{self.port}{SUBPATH_PREFIX}/"

    def start(self) -> "VitePreviewServer":
        cmd = [
            "npx",
            "vite",
            "preview",
            "--host",
            self.host,
            "--port",
            str(self.port),
            "--strictPort",
        ]
        self._proc = subprocess.Popen(
            cmd,
            cwd=str(self.app_dir),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            start_new_session=True,
        )
        deadline = time.monotonic() + self.ready_timeout_sec
        last_err: Exception | None = None
        while time.monotonic() < deadline:
            if self._proc.poll() is not None:
                rc = self._proc.returncode
                stderr_out = (self._proc.stderr.read() if self._proc.stderr else b"").decode(
                    "utf-8", errors="replace"
                )
                self.stop()
                raise RuntimeError(
                    f"vite preview exited prematurely (code {rc}): {stderr_out}"
                )
            try:
                with urllib.request.urlopen(self.base_url, timeout=1.0) as resp:
                    if resp.status < 500:
                        return self
            except Exception as exc:
                last_err = exc
            time.sleep(0.2)
        self.stop()
        raise TimeoutError(
            f"vite preview did not become ready at {self.base_url} within "
            f"{self.ready_timeout_sec}s (last error: {last_err})"
        )

    def stop(self) -> None:
        proc = self._proc
        if proc is None:
            return
        try:
            if proc.poll() is None:
                try:
                    os.killpg(os.getpgid(proc.pid), signal.SIGTERM)
                except ProcessLookupError:
                    pass
                try:
                    proc.wait(timeout=5.0)
                except subprocess.TimeoutExpired:
                    try:
                        os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                    proc.wait(timeout=2.0)
            else:
                proc.wait(timeout=1.0)
        finally:
            for stream in (proc.stdout, proc.stderr):
                if stream is not None:
                    try:
                        stream.close()
                    except OSError:
                        pass
            self._proc = None

    def __enter__(self) -> "VitePreviewServer":
        return self.start()

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.stop()


# ---------------------------------------------------------------------------
# Chromium Launcher
# ---------------------------------------------------------------------------


def launch_chromium(
    playwright: Playwright,
    *,
    fake_media: bool = True,
    headed: bool = False,
    extra_args: Sequence[str] | None = None,
) -> Browser:
    """Launch Chromium with deterministic fake-media and timer flags."""
    args: list[str] = []
    if fake_media:
        args.extend(CHROMIUM_FAKE_MEDIA_ARGS)
    else:
        args.extend(
            [
                "--autoplay-policy=no-user-gesture-required",
                "--disable-background-timer-throttling",
                "--disable-renderer-backgrounding",
                "--no-sandbox",
            ]
        )
    if extra_args:
        args.extend(extra_args)
    return playwright.chromium.launch(headless=not headed, args=args)


# ---------------------------------------------------------------------------
# Synthetic 5.5 kHz Dog-Clicker WAV Generator
# ---------------------------------------------------------------------------


def generate_clicker_wav(
    path: Path | str,
    *,
    duration_sec: float = 3.0,
    click_times_sec: Sequence[float] = (0.8, 2.0),
    sample_rate: int = 48000,
    freq_hz: float = 5500.0,
) -> Path:
    """Write a 16-bit mono PCM RIFF WAVE file containing sharp 5.5 kHz clicker bursts."""
    out_path = Path(path)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    n_samples = max(1, int(round(duration_sec * sample_rate)))
    burst_len = int(0.012 * sample_rate)  # 12 ms sharp click burst
    decay_tau = 0.003 * sample_rate  # 3 ms exponential decay

    pcm = [0] * n_samples
    # Tiny deterministic ambient noise floor (~-60 dBFS)
    for i in range(n_samples):
        pcm[i] = int(round(20.0 * math.sin(2.0 * math.pi * 180.0 * i / sample_rate)))

    for t_click in click_times_sec:
        start_idx = int(round(t_click * sample_rate))
        for j in range(burst_len):
            idx = start_idx + j
            if 0 <= idx < n_samples:
                env = math.exp(-j / decay_tau)
                val = 29000.0 * env * math.sin(2.0 * math.pi * freq_hz * j / sample_rate)
                mixed = pcm[idx] + int(round(val))
                pcm[idx] = max(-32767, min(32767, mixed))

    with wave.open(str(out_path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(struct.pack(f"<{n_samples}h", *pcm))

    return out_path


# ---------------------------------------------------------------------------
# Reusable Init-Script Factories (Opaque-Box Browser API Hooks Only)
# ---------------------------------------------------------------------------


def script_deny_media_permission(error_name: str = "NotAllowedError") -> str:
    """Force navigator.mediaDevices.getUserMedia to reject with a DOMException."""
    safe_name = json.dumps(error_name)
    return f"""
    (() => {{
      const errName = {safe_name};
      if (navigator.mediaDevices) {{
        Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {{
          configurable: true,
          value: () => Promise.reject(new DOMException('Permission denied by E2E harness', errName)),
        }});
      }}
    }})();
    """


def script_empty_media_devices() -> str:
    """Simulate a machine with zero cameras and microphones."""
    return """
    (() => {
      if (navigator.mediaDevices) {
        Object.defineProperty(navigator.mediaDevices, 'enumerateDevices', {
          configurable: true,
          value: () => Promise.resolve([]),
        });
        Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
          configurable: true,
          value: () => Promise.reject(new DOMException('Requested device not found', 'NotFoundError')),
        });
      }
    })();
    """


def script_two_fake_cameras() -> str:
    """Augment enumerateDevices with two distinct videoinput devices for 2nd-camera tests."""
    return """
    (() => {
      if (!navigator.mediaDevices) return;
      const origEnum = navigator.mediaDevices.enumerateDevices.bind(navigator.mediaDevices);
      const origGum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      Object.defineProperty(navigator.mediaDevices, 'enumerateDevices', {
        configurable: true,
        value: async () => {
          const base = await origEnum();
          const audioDevs = base.filter((d) => d.kind === 'audioinput' || d.kind === 'audiooutput');
          const fakeCams = [
            { deviceId: 'e2e-cam-1', groupId: 'g1', kind: 'videoinput', label: 'Laptop Built-in Camera', toJSON() { return this; } },
            { deviceId: 'e2e-cam-2', groupId: 'g2', kind: 'videoinput', label: 'Wide Room USB Camera', toJSON() { return this; } },
          ];
          return [...fakeCams, ...audioDevs];
        },
      });
      Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
        configurable: true,
        value: (constraints) => {
          const cleaned = constraints ? JSON.parse(JSON.stringify(constraints)) : { video: true };
          if (cleaned.video && typeof cleaned.video === 'object') {
            delete cleaned.video.deviceId;
          }
          return origGum(cleaned);
        },
      });
    })();
    """


def script_mock_display_media(reject: bool = False) -> str:
    """Mock getDisplayMedia with a live synthetic canvas stream or user-cancel NotAllowedError."""
    if reject:
        return """
        (() => {
          if (!navigator.mediaDevices) return;
          Object.defineProperty(navigator.mediaDevices, 'getDisplayMedia', {
            configurable: true,
            value: () => Promise.reject(new DOMException('User cancelled tab share', 'NotAllowedError')),
          });
        })();
        """
    return """
    (() => {
      if (!navigator.mediaDevices) return;
      Object.defineProperty(navigator.mediaDevices, 'getDisplayMedia', {
        configurable: true,
        value: async () => {
          const c = document.createElement('canvas');
          c.width = 640;
          c.height = 360;
          const ctx = c.getContext('2d');
          let hue = 0;
          const draw = () => {
            if (!ctx) return;
            hue = (hue + 5) % 360;
            ctx.fillStyle = `hsl(${hue}, 65%, 42%)`;
            ctx.fillRect(0, 0, c.width, c.height);
            ctx.fillStyle = '#ffffff';
            ctx.font = 'bold 28px sans-serif';
            ctx.fillText('VDO.Ninja Mock Tab', 40, 180);
          };
          draw();
          const timer = setInterval(draw, 100);
          const stream = c.captureStream(15);
          const track = stream.getVideoTracks()[0];
          let stopped = false;
          window.__e2eDisplayTrackActive = true;
          window.__e2eStopDisplayTrack = () => {
            clearInterval(timer);
            window.__e2eDisplayTrackActive = false;
            if (stopped || track.readyState === 'ended') {
              return;
            }
            stopped = true;
            track.stop();
            // Native EventTarget dispatch invokes both track.onended and addEventListener('ended') once.
            track.dispatchEvent(new Event('ended'));
          };
          return stream;
        },
      });
    })();
    """


def script_spy_audio_constraints() -> str:
    """Record audio constraints passed to getUserMedia in window.__e2eAudioConstraints."""
    return """
    (() => {
      window.__e2eAudioConstraints = [];
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return;
      const origGum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
        configurable: true,
        value: (constraints) => {
          if (constraints && constraints.audio !== undefined && constraints.audio !== false) {
            try {
              window.__e2eAudioConstraints.push(JSON.parse(JSON.stringify(constraints.audio)));
            } catch {
              window.__e2eAudioConstraints.push(constraints.audio);
            }
          }
          return origGum(constraints);
        },
      });
    })();
    """


def script_spy_wake_lock() -> str:
    """Wrap or polyfill navigator.wakeLock.request to record acquire/release calls."""
    return """
    (() => {
      window.__e2eWakeLockLog = [];
      const origWakeLock = navigator.wakeLock;
      const fakeSentinel = () => {
        const listeners = {};
        let released = false;
        return {
          get released() { return released; },
          type: 'screen',
          addEventListener(type, fn) {
            listeners[type] = listeners[type] || [];
            listeners[type].push(fn);
          },
          removeEventListener(type, fn) {
            if (!listeners[type]) return;
            listeners[type] = listeners[type].filter((f) => f !== fn);
          },
          async release() {
            if (!released) {
              released = true;
              window.__e2eWakeLockLog.push({ event: 'release', ts: Date.now() });
              for (const fn of (listeners['release'] || [])) {
                try { fn(new Event('release')); } catch {}
              }
            }
          },
        };
      };
      const wrapped = {
        async request(type) {
          window.__e2eWakeLockLog.push({ event: 'request', type: type || 'screen', ts: Date.now() });
          if (origWakeLock && typeof origWakeLock.request === 'function') {
            try {
              const real = await origWakeLock.request(type);
              const origRelease = real.release.bind(real);
              real.release = async () => {
                window.__e2eWakeLockLog.push({ event: 'release', ts: Date.now() });
                return origRelease();
              };
              return real;
            } catch {
              return fakeSentinel();
            }
          }
          return fakeSentinel();
        },
      };
      Object.defineProperty(navigator, 'wakeLock', {
        configurable: true,
        value: wrapped,
      });
    })();
    """


def script_abort_directory_picker() -> str:
    """Mock window.showDirectoryPicker to reject with AbortError (user cancelled)."""
    return """
    (() => {
      window.__e2eDirectoryPickerCalls = 0;
      Object.defineProperty(window, 'showDirectoryPicker', {
        configurable: true,
        value: async () => {
          window.__e2eDirectoryPickerCalls += 1;
          throw new DOMException('The user aborted a request.', 'AbortError');
        },
      });
    })();
    """


# ---------------------------------------------------------------------------
# Base Unittest TestCase
# ---------------------------------------------------------------------------


class ClickRecTestCase(unittest.TestCase):
    """Base TestCase managing shared server + Chromium browser and per-test isolation."""

    _server: SubpathStaticServer | None = None
    _playwright: Playwright | None = None
    _browser: Browser | None = None
    _base_url: str = ""
    _subpath_url: str = ""

    @classmethod
    def _close_browser(cls) -> None:
        if cls._browser is not None:
            browser = cls._browser
            cls._browser = None
            browser.close()

    @classmethod
    def _stop_playwright(cls) -> None:
        if cls._playwright is not None:
            pw = cls._playwright
            cls._playwright = None
            pw.stop()

    @classmethod
    def _stop_server(cls) -> None:
        if cls._server is not None:
            server = cls._server
            cls._server = None
            server.stop()

    @classmethod
    def setUpClass(cls) -> None:
        super().setUpClass()
        env_base = os.environ.get("CLICKREC_E2E_BASE_URL", "").strip()
        env_subpath = os.environ.get("CLICKREC_E2E_SUBPATH_URL", "").strip()
        dist_dir = Path(os.environ.get("CLICKREC_E2E_DIST_DIR", str(DEFAULT_DIST_DIR)))
        headed = os.environ.get("CLICKREC_E2E_HEADED") == "1"

        if env_base:
            cls._base_url = env_base.rstrip("/")
            cls._subpath_url = (
                env_subpath
                if env_subpath
                else f"{cls._base_url}{SUBPATH_PREFIX}/"
            )
        else:
            cls._server = SubpathStaticServer(dist_dir).start()
            cls.addClassCleanup(cls._stop_server)
            cls._base_url = cls._server.base_url
            cls._subpath_url = cls._server.subpath_url

        cls._playwright = sync_playwright().start()
        cls.addClassCleanup(cls._stop_playwright)
        cls._browser = launch_chromium(cls._playwright, fake_media=True, headed=headed)
        cls.addClassCleanup(cls._close_browser)

    @classmethod
    def tearDownClass(cls) -> None:
        try:
            cls._close_browser()
        finally:
            try:
                cls._stop_playwright()
            finally:
                try:
                    cls._stop_server()
                finally:
                    super().tearDownClass()

    def setUp(self) -> None:
        super().setUp()
        assert self._browser is not None
        self.temp_dir = tempfile.TemporaryDirectory(prefix="clickrec-e2e-")
        self.context: BrowserContext = self._browser.new_context(
            accept_downloads=True,
            viewport={"width": 1280, "height": 800},
        )
        self.page_errors: list[str] = []
        self.console_errors: list[str] = []
        self.page: Page = self._attach_listeners(self.context.new_page())

    def tearDown(self) -> None:
        try:
            self.context.close()
        finally:
            self.temp_dir.cleanup()
        super().tearDown()

    def _attach_listeners(self, page: Page) -> Page:
        page.on("pageerror", lambda err: self.page_errors.append(str(err)))
        page.on(
            "console",
            lambda msg: self.console_errors.append(msg.text)
            if msg.type == "error"
            else None,
        )
        return page

    def new_page(self, *, init_scripts: Sequence[str] | None = None) -> Page:
        """Create an additional page (tab) in the same isolated BrowserContext."""
        page = self._attach_listeners(self.context.new_page())
        if init_scripts:
            for script in init_scripts:
                page.add_init_script(script)
        return page

    def build_url(self, query: str = "", *, subpath: bool = False) -> str:
        root = self._subpath_url if subpath else f"{self._base_url}/"
        if not query:
            return root
        cleaned = query.lstrip("?")
        return f"{root}?{cleaned}"

    def open_studio(
        self,
        query: str = "",
        *,
        subpath: bool = False,
        init_scripts: Sequence[str] | None = None,
        page: Page | None = None,
    ) -> Page:
        target = page or self.page
        if init_scripts:
            for script in init_scripts:
                target.add_init_script(script)
        url = self.build_url(query, subpath=subpath)
        target.goto(url, wait_until="domcontentloaded")
        return target

    def open_phone(
        self,
        query: str = "mode=phone",
        *,
        subpath: bool = False,
        init_scripts: Sequence[str] | None = None,
        page: Page | None = None,
    ) -> Page:
        return self.open_studio(query, subpath=subpath, init_scripts=init_scripts, page=page)

    def assertNoUncaughtPageErrors(self) -> None:
        self.assertEqual(
            self.page_errors,
            [],
            f"Expected zero uncaught pageerror exceptions, got: {self.page_errors}",
        )

    def wait_for_canvas_non_blank(
        self,
        canvas: Locator | None = None,
        *,
        timeout_ms: int = 8000,
        page: Page | None = None,
    ) -> dict[str, int]:
        """Verify the compositor <canvas> has positive dimensions and non-blank pixels."""
        target_page = page or self.page
        loc = canvas or target_page.locator("canvas").first
        loc.wait_for(state="visible", timeout=timeout_ms)

        deadline = time.monotonic() + (timeout_ms / 1000.0)
        last_stats: dict[str, Any] = {}
        while time.monotonic() < deadline:
            stats = loc.evaluate(
                """(el) => {
                  const w = el.width || 0;
                  const h = el.height || 0;
                  if (w === 0 || h === 0) return { width: w, height: h, nonZero: 0, variance: 0 };
                  const ctx = el.getContext('2d');
                  if (!ctx) return { width: w, height: h, nonZero: 0, variance: 0 };
                  const sw = Math.min(w, 64);
                  const sh = Math.min(h, 36);
                  const sx = Math.max(0, Math.floor((w - sw) / 2));
                  const sy = Math.max(0, Math.floor((h - sh) / 2));
                  const data = ctx.getImageData(sx, sy, sw, sh).data;
                  let nonZero = 0;
                  let minLuma = 255;
                  let maxLuma = 0;
                  for (let i = 0; i < data.length; i += 4) {
                    const r = data[i], g = data[i + 1], b = data[i + 2], a = data[i + 3];
                    if (a > 0 && (r > 5 || g > 5 || b > 5)) nonZero++;
                    const luma = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
                    if (luma < minLuma) minLuma = luma;
                    if (luma > maxLuma) maxLuma = luma;
                  }
                  return { width: w, height: h, nonZero, variance: maxLuma - minLuma };
                }"""
            )
            last_stats = stats
            if stats["width"] > 0 and stats["height"] > 0 and stats["nonZero"] > 20:
                return {"width": int(stats["width"]), "height": int(stats["height"])}
            time.sleep(0.15)

        raise AssertionError(
            f"Canvas remained blank or zero-sized after {timeout_ms}ms: {last_stats}"
        )

    def wait_for_canvas_dimensions(
        self,
        expected_width: int,
        expected_height: int,
        *,
        canvas: Locator | None = None,
        timeout_ms: int = 5000,
        page: Page | None = None,
    ) -> None:
        """Wait until the compositor <canvas> (or any <canvas> on page) matches expected backing dimensions."""
        target_page = page or self.page
        deadline = time.monotonic() + (timeout_ms / 1000.0)
        last_dims: list[dict[str, int]] = []
        while time.monotonic() < deadline:
            if canvas is not None:
                try:
                    dims = canvas.evaluate(
                        "(el) => ({ width: el.width || 0, height: el.height || 0 })"
                    )
                    if dims["width"] == expected_width and dims["height"] == expected_height:
                        return
                except Exception:
                    pass
            all_dims = target_page.evaluate(
                """() => Array.from(document.querySelectorAll('canvas')).map((c) => ({
                  width: c.width || 0,
                  height: c.height || 0,
                }))"""
            )
            last_dims = all_dims
            if any(
                d["width"] == expected_width and d["height"] == expected_height
                for d in all_dims
            ):
                return
            time.sleep(0.1)

        raise AssertionError(
            f"Timed out after {timeout_ms}ms waiting for a <canvas> with dimensions "
            f"{expected_width}x{expected_height}; observed canvases: {last_dims}"
        )

    def wait_for_select_options(
        self,
        select_loc: Locator,
        *,
        min_options: int = 2,
        require_non_empty_value: bool = False,
        timeout_ms: int = 5000,
    ) -> list[str]:
        """Bounded poll waiting for a <select> element to populate non-empty <option> values."""
        deadline = time.monotonic() + (timeout_ms / 1000.0)
        last_values: list[str] = []
        last_selected = ""
        while time.monotonic() < deadline:
            try:
                state = select_loc.evaluate(
                    """(el) => ({
                      values: Array.from(el.options || []).map((o) => o.value),
                      selected: el.value || '',
                    })"""
                )
                values = [str(v) for v in state["values"]]
                non_empty = [v for v in values if v]
                selected = str(state["selected"])
                last_values = values
                last_selected = selected
                if len(non_empty) >= min_options and (
                    not require_non_empty_value or bool(selected)
                ):
                    return non_empty
            except Exception:
                pass
            time.sleep(0.1)

        raise AssertionError(
            f"Timed out after {timeout_ms}ms waiting for <select> to populate >= {min_options} "
            f"non-empty options (require_non_empty_value={require_non_empty_value}); "
            f"observed options={last_values!r}, selected={last_selected!r}"
        )

    def seed_sibling_cache_before_clickrec_sw(
        self,
        cache_name: str = "clickcut-v1",
        sentinel_path: str = "/antigravity/clickcut/sentinel.txt",
        sentinel_body: str = "clickcut-sentinel-ok",
        *,
        page: Page | None = None,
    ) -> None:
        """Seed a sibling app CacheStorage entry on the same origin before ClickRec SW activates."""
        target = page or self.page
        target.goto(f"{self._base_url}/antigravity/", wait_until="domcontentloaded")
        reg_count = target.evaluate(
            """async ([name, path, body]) => {
              const cache = await caches.open(name);
              await cache.put(
                new Request(path),
                new Response(body, { headers: { 'Content-Type': 'text/plain' } }),
              );
              const regs = await navigator.serviceWorker.getRegistrations();
              return regs.length;
            }""",
            [cache_name, sentinel_path, sentinel_body],
        )
        self.assertEqual(
            reg_count,
            0,
            f"Expected zero SW registrations before navigating to {SUBPATH_PREFIX}/, got {reg_count}",
        )

    def read_local_storage(self, key: str, *, page: Page | None = None) -> str | None:
        target = page or self.page
        return target.evaluate("(k) => window.localStorage.getItem(k)", key)

    def seed_local_storage(self, key: str, value: str, *, page: Page | None = None) -> None:
        target = page or self.page
        target.add_init_script(
            f"window.localStorage.setItem({json.dumps(key)}, {json.dumps(value)});"
        )
