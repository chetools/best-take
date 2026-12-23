#!/usr/bin/env python3
"""HTTP server for the teacher audit app (BT-5 Phase C split).

Extracted from web.py (2026-12-13): QuietServer and the request
Handler with all routes unchanged. Names are re-exported by
web.py, so web.Handler / web.QuietServer keep working. Route
handlers resolve application helpers through the web module at
call time (module __getattr__ forwards to web), so tests that
monkeypatch web.<helper> are honoured exactly as before.
Python 3 standard library only.
"""

import json
import re
import sys
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import audit
import student_sandbox as _sandbox
import web as _web


def __getattr__(name):
    return getattr(_web, name)


CLIENT_GONE = (BrokenPipeError, ConnectionResetError,
               ConnectionAbortedError)


class QuietServer(_web.ThreadingHTTPServer):
    """A client that disconnects mid-response (closing the page,
    scrubbing a video) is routine; socketserver's default
    handle_error prints a full traceback for it in the console
    window. Keep those quiet and report everything else."""

    daemon_threads = True
    # The default listen backlog (5) drops connection bursts
    # — a wall of tiles fetching at once, a scrub's range
    # requests — and a dropped media connection leaves the
    # video waiting on a retry (v43).
    request_queue_size = 128

    def handle_error(self, request, client_address):
        if isinstance(sys.exc_info()[1], CLIENT_GONE):
            return
        super().handle_error(request, client_address)


class Handler(_web.BaseHTTPRequestHandler):
    server_version = "TeacherAuditWeb/1.0"
    # Keep-alive (v43): every response this handler sends
    # carries a content-length, so connections can be reused
    # instead of one TCP connection per range fetch — a
    # scrubbing session issues hundreds of media requests,
    # and connection churn under a burst left videos waiting
    # on fresh connections while earlier ones were torn down.
    protocol_version = "HTTP/1.1"

    def log_message(self, *a):
        pass

    def _send(self, code, body, ctype="application/json",
              cache="no-store"):
        data = body if isinstance(body, bytes) else \
            (json.dumps(body) if ctype == "application/json"
             else body).encode("utf-8")
        try:
            self.send_response(code)
            self.send_header("content-type", ctype)
            self.send_header("cache-control", cache)
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError,
                ConnectionAbortedError):
            pass  # the browser went away mid-reply; nothing to fix

    def _serve_file(self, path):
        """Serve a media file with HTTP Range support — video seeking
        (the wall's scrubbing) does not work without it."""
        if not path.exists() or not path.is_file():
            self._send(404, {"error": "file not found"})
            return
        size = path.stat().st_size
        start, end, status = 0, size - 1, 200
        range_hdr = self.headers.get("Range") or ""
        m = re.match(r"bytes=(\d*)-(\d*)$", range_hdr.strip())
        if m:
            if m.group(1):
                start = int(m.group(1))
            if m.group(2):
                end = min(int(m.group(2)), size - 1)
            if not m.group(1) and m.group(2):
                start = max(0, size - int(m.group(2)))
            status = 206
        length = max(0, end - start + 1)
        # Open BEFORE the headers go out (v43 review): with
        # keep-alive, a failure after the headers are sent
        # leaves the declared body undelivered and corrupts
        # the connection for its next request; a failure
        # before them lets the caller's error reply stand.
        stream = open(path, "rb")
        self.send_response(status)
        suf = path.suffix.lower()
        ctype = ("image/jpeg" if suf in (".jpg", ".jpeg")
                 else "image/png" if suf == ".png"
                 else "video/mp4")
        self.send_header("content-type", ctype)
        self.send_header("accept-ranges", "bytes")
        self.send_header("content-length", str(length))
        if status == 206:
            self.send_header("content-range",
                             f"bytes {start}-{end}/{size}")
        try:
            self.end_headers()
        except (BrokenPipeError, ConnectionResetError,
                ConnectionAbortedError):
            stream.close()
            self.close_connection = True
            return
        with stream as f:
            f.seek(start)
            remaining = length
            while remaining > 0:
                chunk = f.read(min(1 << 20, remaining))
                if not chunk:
                    # The file shrank mid-serve (a re-download
                    # replaced it): the promised body cannot be
                    # delivered, so this connection must not be
                    # reused for another request.
                    self.close_connection = True
                    break
                try:
                    self.wfile.write(chunk)
                except (BrokenPipeError, ConnectionResetError,
                        ConnectionAbortedError):
                    # The browser closed or re-sought the video
                    # mid-stream (scrubbing does this routinely).
                    # That is normal, not an error: stop quietly
                    # instead of printing a traceback in the console
                    # window (the teacher's report, 2026-11-08).
                    self.close_connection = True
                    return
                remaining -= len(chunk)

    @staticmethod
    def _authority_parts(value):
        # (hostname, port) of a Host or Origin authority, or
        # (None, None) when it does not parse. Parsing with a "//"
        # prefix makes urlparse treat the value as an authority:
        # userinfo is separated (127.0.0.1@evil.com names
        # evil.com), IPv6 brackets are handled, and the hostname
        # comes back lowercased.
        if not value:
            return None, None
        try:
            u = urllib.parse.urlparse("//" + value)
            return u.hostname, u.port
        except ValueError:
            return None, None

    def _guard_local(self):
        # v55: loopback binding alone does not stop a web page the
        # teacher visits from POSTing to this app (a cross-origin
        # "simple request" needs no preflight), nor a DNS-rebinding
        # host from reading it. Refuse any request whose Host is
        # not a loopback name, and any POST whose Origin (sent by
        # every browser POST) is not this app's own origin.
        # v56: the v55 test prefix-matched the raw Host header, so
        # 127.0.0.1.evil.com, localhost.evil.com, [::1]evil.com,
        # 127.0.0.1@evil.com and 127.0.0.100 all passed, and a
        # matching rebinding-shaped Host+Origin pair could POST
        # settings — the first half of a chain that points the app
        # at a forged Worker. The authority is now parsed and its
        # hostname compared exactly against the loopback names.
        # The Origin check applies on every method when an Origin
        # is sent (some GETs write files — the gradebook CSV is
        # saved before it is served), and it accepts any loopback
        # spelling: localhost and 127.0.0.1 are the same service,
        # and the v55 exact-string comparison refused the app's
        # own pages when the two spellings differed.
        host = self.headers.get("host") or ""
        hostname, host_port = self._authority_parts(host)
        if hostname not in ("127.0.0.1", "localhost", "::1"):
            self._send(403, {"error": "forbidden host"})
            return False
        origin = self.headers.get("origin")
        if origin:
            ou = urllib.parse.urlparse(origin)
            o_host, o_port = self._authority_parts(ou.netloc)
            if ou.scheme not in ("http", "https") \
                    or o_host not in ("127.0.0.1", "localhost", "::1") \
                    or (o_port is not None and host_port is not None
                        and o_port != host_port):
                self._send(403, {"error": "forbidden origin"})
                return False
        return True

    def _body(self):
        n = int(self.headers.get("content-length") or 0)
        return json.loads(self.rfile.read(n) or b"{}")

    def _cfg(self):
        return _web.load_web_config()

    # Routes that act on the signed-in grading account. A tab sends
    # the account it loaded (X-Profile-Id); when another tab has
    # since switched accounts, the stale tab is refused with 409
    # instead of acting as the wrong teacher. Signing in, creating
    # an account, switching, and reconnecting change or check the
    # account itself, so they are exempt from the mismatch guard.
    _ACCOUNT_GUARDED_PREFIXES = ("/api/hw-packages", "/api/admin-teachers")
    _ACCOUNT_GUARD_EXEMPT = (
        "/api/hw-packages/login",
        "/api/hw-packages/reset-password",
        "/api/hw-packages/register-teacher",
        "/api/hw-packages/switch-account",
        "/api/hw-packages/reconnect",
    )
    # Changes refused while the active account is view-only.
    _VIEW_ONLY_BLOCKED = (
        "/api/settings",
        "/api/hw-packages/token",
        "/api/hw-packages/openrouter-key",
        "/api/hw-packages/model",
        "/api/hw-packages/close",
        "/api/hw-packages/trial-run",
        "/api/hw-packages/publish",
        "/api/hw-packages/post-canvas",
        "/api/admin-teachers/revoke",
        "/api/admin-teachers/reset-password",
    )

    def _guard_account(self, path, cfg, mutating):
        """True when the request may proceed; sends the refusal and
        returns False otherwise."""
        if not path.startswith(self._ACCOUNT_GUARDED_PREFIXES) \
                and path not in self._VIEW_ONLY_BLOCKED:
            return True
        if path not in self._ACCOUNT_GUARD_EXEMPT:
            sent = (self.headers.get("x-profile-id") or "").strip()
            active = cfg.get("active_grading_profile_id") or ""
            if not active:
                profile = _web.active_grading_profile(cfg)
                active = profile["id"] if profile else ""
            if sent and active and sent != active:
                self._send(409, {
                    "error": "This tab is using a different grading "
                             "account from the account now selected. "
                             "Refresh this tab before making changes.",
                    "code": "account_changed",
                    "active_profile_id": active,
                })
                return False
        if mutating and path in self._VIEW_ONLY_BLOCKED \
                and _web.grading_profile_is_read_only(cfg):
            self._send(403, {
                "error": "This account is view-only on this computer, "
                         "so changes are turned off. Switch accounts "
                         "or turn off view-only to make changes.",
                "code": "view_only",
            })
            return False
        return True

    def _send_error(self, e):
        status = getattr(e, "status", None)
        if isinstance(status, int) and 400 <= status <= 599:
            self._send(status, {"error": str(e)})
        else:
            self._send(400, {"error": str(e) if isinstance(e, ValueError)
                             else f"{type(e).__name__}: {e}"})

    def do_GET(self):
        if not self._guard_local():
            return
        try:
            self._get()
        except Exception as e:  # noqa: BLE001 - surface to the page
            self._send_error(e)

    def _serve_sandbox_file(self, rel_path: str):
        if not _sandbox.sandbox_available():
            self._send(404, {"error": "student sandbox webapp not present in this install"})
            return
        root = _sandbox.webapp_dir().resolve()
        clean = urllib.parse.unquote(rel_path or "").lstrip("/")
        if not clean or clean.endswith("/"):
            clean = (clean + "index.html")
        target = (root / clean).resolve()
        try:
            target.relative_to(root)
        except ValueError:
            self._send(403, {"error": "forbidden path"})
            return
        if not target.is_file():
            self._send(404, {"error": "file not found"})
            return
        ctype = _sandbox.SANDBOX_MIME_TYPES.get(
            target.suffix.lower(), "application/octet-stream")
        raw = target.read_bytes()
        try:
            self.send_response(200)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Cross-Origin-Opener-Policy", "same-origin")
            self.send_header("Cross-Origin-Embedder-Policy", "credentialless")
            self.send_header("Cross-Origin-Resource-Policy", "same-origin")
            self.end_headers()
            self.wfile.write(raw)
        except CLIENT_GONE:
            pass

    def _get(self):
        u = urllib.parse.urlparse(self.path)
        q = urllib.parse.parse_qs(u.query)
        cfg = self._cfg()
        if not self._guard_account(u.path, cfg, mutating=False):
            return
        if u.path == "/":
            self._send(200, _web.PAGE, "text/html; charset=utf-8",
                       cache="no-cache")
        elif u.path == "/wall":
            self._send(200, _web.WALL_PAGE, "text/html; charset=utf-8",
                       cache="no-cache")
        elif u.path == "/cleanup":
            self._send(200, _web.CLEANUP_PAGE, "text/html; charset=utf-8",
                       cache="no-cache")
        elif u.path == "/packages":
            self._send(200, _web.PACKAGES_PAGE, "text/html; charset=utf-8",
                       cache="no-cache")
        elif u.path == "/admin/teachers":
            self._send(200, _web.TEACHERS_PAGE, "text/html; charset=utf-8",
                       cache="no-cache")
        elif u.path == "/setup":
            self._send(200, _web.SETUP_PAGE, "text/html; charset=utf-8",
                       cache="no-cache")
        elif u.path == "/api/setup/status":
            self._send(200, _web.setup_status(cfg))
        elif u.path == "/api/badge-help":
            self._send(200, _web.badge_help_payload((q.get("key") or [""])[0]))
        elif u.path == "/api/dashboard-actions":
            self._send(200, _web.dashboard_actions())
        elif u.path == "/api/update/status":
            self._send(200, _web.update_status(cfg))
        elif u.path == "/api/update/check":
            self._send(200, _web.run_update_check(cfg))
        elif u.path == "/api/hw-packages":
            self._send(200, _web.hw_packages_list(cfg))
        elif u.path == "/api/hw-packages/model":
            self._send(200, _web.hw_packages_model_get(cfg))
        elif u.path == "/api/hw-packages/show":
            self._send(200, _web.hw_package_show(cfg, q["pkg"][0]))
        elif u.path == "/api/admin-teachers":
            self._send(200, _web.hw_admin_teachers(cfg))
        elif u.path == "/api/cleanup/inventory":
            self._send(200, _web.cleanup_inventory(cfg))
        elif u.path == "/api/disk-usage":
            self._send(200, _web.local_videos_disk_usage(cfg))
        elif u.path == "/api/assignments/archived":
            self._send(200, _web.archived_assignments_store(cfg))
        elif u.path == "/api/wall":
            self._send(200, {"students": _web.wall_students(
                cfg, local_only=q.get("local") == ["1"])})
        elif u.path == "/api/wall/attempts":
            self._send(200, {"attempts": _web.wall_attempts(
                cfg, (q.get("key") or [""])[0])})
        elif u.path == "/api/redownload/status":
            self._send(200, _web.redownload_status())
        elif u.path == "/api/demo-mode/status":
            cid = (q.get("course_id") or [None])[0]
            self._send(200, _web.demo_mode_status(cfg, course_id=cid))
        elif u.path == "/api/demo-mode/job":
            self._send(200, _web.demo_job_status())
        elif u.path == "/api/courses/auto-sync":
            self._send(200, _web.course_auto_sync_store(cfg))
        elif u.path == "/api/video/failed":
            self._send(200, _web.failed_videos_store(cfg))
        elif u.path == "/api/student-sandbox/status":
            self._send(200, _sandbox.sandbox_status(cfg))
        elif u.path == "/api/student-sandbox/seed.json":
            _web.record_heartbeat()
            self._send(200, _sandbox.get_seed_payload(cfg))
        elif u.path in ("/api/student-sandbox/worker",
                        "/api/student-sandbox/worker/",
                        "/api/student-sandbox/worker/info"):
            _web.record_heartbeat()
            self._send(200, _sandbox.worker_info())
        elif u.path == "/student-sandbox" or u.path.startswith("/student-sandbox/"):
            _web.record_heartbeat()
            rel = u.path[len("/student-sandbox"):].lstrip("/")
            self._serve_sandbox_file(rel)
        elif u.path == "/api/marks":
            self._send(200, _web.marks_store(cfg))
        elif u.path == "/api/marks.txt":
            data = _web.marks_text(cfg).encode("utf-8")
            try:
                self.send_response(200)
                self.send_header("content-type",
                                 "text/plain; charset=utf-8")
                self.send_header("cache-control", "no-store")
                self.send_header("content-disposition",
                                 'attachment; filename="video-marks.txt"')
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
            except CLIENT_GONE:
                pass
        elif u.path.startswith("/media/demo/"):
            name = _web.Path(urllib.parse.unquote(u.path)).name
            self._serve_file(_web.demo_dir(cfg) / name)
        elif u.path.startswith("/media/local/"):
            name = _web.Path(urllib.parse.unquote(u.path)).name
            self._serve_file(audit.data_dir(cfg) / "videos" / name)
        elif u.path == "/api/status":
            self._send(200, _web.public_status(cfg))
        elif u.path == "/api/activity":
            try:
                since = int((q.get("since") or ["0"])[0])
            except ValueError:
                since = 0
            self._send(200, {"entries": _web.activity_entries(since),
                             "running": _web.AUTO_STATE["running"],
                             "auto": _web.AUTO_STATE["summary"]})
        elif u.path == "/api/test-connection":
            self._send(200, _web.test_connection(cfg))
        elif u.path == "/api/courses":
            if not cfg.get("canvas_token"):
                raise ValueError("no Canvas token saved yet (Setup step 1)")
            wanted = cfg.get("course_ids")
            explicit = {int(x) for x in wanted} \
                if isinstance(wanted, list) else None
            self._send(200, [
                {"id": c["id"], "name": c["name"],
                 "course_code": c.get("course_code"),
                 "workflow_state": c.get("workflow_state"),
                 "role": _web.course_role(c),
                 "sandbox": _web.course_sandbox(c),
                 "auto": _web.course_auto(c),
                 "checked": (c["id"] in explicit)
                 if explicit is not None else _web.course_auto(c)}
                for c in _web.fetch_courses(cfg)])
        elif u.path == "/api/assignments":
            if not cfg.get("canvas_token"):
                raise ValueError("no Canvas token saved yet (Setup step 1)")
            self._send(200, _web.fetch_assignments(
                cfg, int(q["course_id"][0])))
        elif u.path == "/api/submissions":
            self._send(200, _web.submissions_view(
                cfg, local_only=q.get("local") == ["1"],
                attempts=q.get("attempts") == ["1"]))
        elif u.path == "/api/targets":
            if not cfg.get("canvas_token"):
                raise ValueError("no Canvas token saved yet (Setup step 1)")
            targets = _web.scan_targets(cfg)
            counts = {}
            local_keys = {p["key"] for p in _web.downloaded_packages(cfg)}
            for r in _web.canvas_submission_index(cfg):
                if not r.get("complete"):
                    continue
                slot = counts.setdefault(
                    (r["course_id"], r["assignment_id"]),
                    {"submissions": 0, "pending": 0})
                slot["submissions"] += 1
                if r["key"] not in local_keys:
                    slot["pending"] += 1
            expected = _web.expected_packages(cfg)
            rows = []
            for t in targets:
                slot = counts.get((t["course_id"], t["assignment_id"]))
                if not slot:
                    continue
                eff, src = _web.effective_expected_package(
                    cfg, t["course_id"], t["assignment_id"])
                rows.append({
                    **t, **slot,
                    "stored_pkg": expected.get(
                        f"{t['course_id']}_{t['assignment_id']}"),
                    "expected_pkg": eff,
                    "expected_source": src})
            self._send(200, rows)
        elif u.path == "/api/package":
            self._send(200, _web.package_detail(cfg, q["user_id"][0]))
        elif u.path == "/api/gradebook/preview":
            self._send(200, _web.build_gradebook_rows(
                cfg, int(q["course_id"][0]), int(q["assignment_id"][0])))
        elif u.path == "/api/gradebook.csv":
            built = _web.build_gradebook_rows(
                cfg, int(q["course_id"][0]), int(q["assignment_id"][0]))
            text = _web.gradebook_csv_text(built)
            out_dir = audit.data_dir(cfg) / "gradebook"
            out_dir.mkdir(exist_ok=True)
            fname = (f"Grades-{q['course_id'][0]}"
                     f"-{q['assignment_id'][0]}.csv")
            (out_dir / fname).write_text(text, encoding="utf-8")
            data = text.encode("utf-8")
            try:
                self.send_response(200)
                self.send_header("content-type", "text/csv; charset=utf-8")
                self.send_header("content-disposition",
                                 f'attachment; filename="{fname}"')
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
            except CLIENT_GONE:
                pass
        elif u.path == "/api/gradebook-course.zip":
            data, fname, _n = _web.gradebook_course_zip(
                cfg, int(q["course_id"][0]))
            try:
                self.send_response(200)
                self.send_header("content-type", "application/zip")
                self.send_header("content-disposition",
                                 f'attachment; filename="{fname}"')
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
            except CLIENT_GONE:
                pass
        else:
            self._send(404, {"error": "not found"})

    def do_POST(self):
        if not self._guard_local():
            return
        try:
            self._post()
        except Exception as e:  # noqa: BLE001
            self._send_error(e)

    def _post(self):
        u = urllib.parse.urlparse(self.path)
        body = self._body()
        cfg = self._cfg()
        if not self._guard_account(u.path, cfg, mutating=True):
            return
        if u.path == "/api/update/check":
            self._send(200, _web.run_update_check(cfg))
        elif u.path == "/api/update/apply":
            self._send(200, _web.apply_update(
                cfg, schedule_restart=body.get("restart") is not False))
        elif u.path == "/api/setup/step1":
            self._send(200, _web.setup_step1(cfg, body))
        elif u.path == "/api/setup/step2":
            self._send(200, _web.setup_step2(cfg))
        elif u.path == "/api/setup/step3":
            self._send(200, _web.setup_step3(cfg, body))
        elif u.path == "/api/heartbeat":
            _web.record_heartbeat()
            self._send(200, {"ok": True})
        elif u.path == "/api/browser-note":
            # v69: the wall page reports the browser it is
            # running in, once per load, so the Activity log
            # names the browser behind any wall report — the
            # teacher should not have to say it.
            ua = str(body.get("ua") or "")[:200]
            if ua:
                _web.log_activity("system", "video wall opened in "
                                       + ua)
            self._send(200, {"noted": bool(ua)})
        elif u.path == "/api/settings":
            old_token = cfg.get("canvas_token") or ""
            for k in ("canvas_base_url", "worker_base_url"):
                if body.get(k):
                    cfg[k] = _web._setting_url(body[k], k)
            if body.get("canvas_token"):
                if not isinstance(body["canvas_token"], str):
                    raise ValueError("the Canvas token must be text")
                cfg["canvas_token"] = body["canvas_token"]
            for k in ("course_id", "assignment_id"):
                if body.get(k) is not None:
                    cfg[k] = _web._whole_number(body[k], k, 0, 999999999999)
            if body.get("appeal_period_passed") is not None:
                cfg["appeal_period_passed"] = _web._setting_bool(
                    body["appeal_period_passed"], "appeal_period_passed")
            courses_changed = False
            if body.get("courses_auto") is not None and _web._setting_bool(
                    body["courses_auto"], "courses_auto"):
                if isinstance(cfg.get("course_ids"), list):
                    courses_changed = True
                cfg.pop("course_ids", None)
            elif isinstance(body.get("course_ids"), list):
                new_ids = sorted({_web._whole_number(x, "course_ids",
                                                0, 999999999999)
                                  for x in body["course_ids"]})
                if cfg.get("course_ids") != new_ids:
                    courses_changed = True
                cfg["course_ids"] = new_ids
            cfg.setdefault("worker_base_url", _web.DEFAULTS["worker_base_url"])
            _web.save_web_config(cfg)
            # The automated work starts as soon as a Canvas token is
            # available: a newly saved (or changed) token kicks a
            # pass immediately instead of waiting up to 10 minutes
            # for the periodic one. There is no course/assignment
            # selection to wait for — the pass scans them all.
            if cfg.get("canvas_token") \
                    and cfg["canvas_token"] != old_token:
                _web.kick_auto("Canvas token saved")
            elif courses_changed and cfg.get("canvas_token"):
                # A newly checked course may hold packages the last
                # pass never looked for; scan again now. The scan
                # cache is dropped so the new selection takes effect.
                with _web._SCAN_LOCK:
                    _web._SCAN["targets"] = []
                    _web._SCAN["at"] = 0.0
                    _web._SCAN["subs"] = {}
                _web.kick_auto("course selection changed")
            self._send(200, _web.public_status(cfg))
        elif u.path == "/api/hw-packages/token":
            if body.get("clear"):
                cfg["grading_admin_token"] = ""
                cfg["teacher_id"] = ""
                profile = _web.active_grading_profile(cfg)
                if profile is not None:
                    profile["grading_admin_token"] = ""
                    profile["teacher_id"] = ""
            elif body.get("grading_admin_token"):
                if not isinstance(body["grading_admin_token"], str):
                    raise ValueError("the admin token must be text")
                cfg["grading_admin_token"] = body["grading_admin_token"]
                # A pasted access code is its own account: it must
                # not inherit the previous teacher's identity.
                cfg["teacher_id"] = ""
                _web._upsert_grading_profile(
                    cfg, name="Saved access code",
                    grading_admin_token=body["grading_admin_token"])
                cfg["teacher_id"] = ""
                profile = _web.active_grading_profile(cfg)
                if profile is not None:
                    profile["teacher_id"] = ""
            else:
                raise ValueError(
                    "a blank field keeps the saved token — enter the "
                    "admin token to save it, or Remove to clear it")
            _web.save_web_config(cfg)
            _web.log_activity("system", "grading admin token "
                                   + ("removed" if body.get("clear")
                                      else "saved")
                                   + " (Packages page)")
            self._send(200, _web.public_status(cfg))
        elif u.path == "/api/hw-packages/register-teacher":
            self._send(200, _web.hw_teacher_register(
                cfg,
                body.get("invite_code"),
                body.get("openrouter_api_key"),
                body.get("label") or "",
                email=body.get("email") or "",
                password=body.get("password") or "",
            ))
        elif u.path == "/api/hw-packages/login":
            self._send(200, _web.hw_teacher_login(
                cfg, body.get("email"), body.get("password")))
        elif u.path == "/api/hw-packages/reset-password":
            self._send(200, _web.hw_teacher_reset_password(
                cfg, body.get("email"), body.get("reset_code"),
                body.get("new_password")))
        elif u.path == "/api/hw-packages/logout":
            self._send(200, _web.hw_teacher_logout(cfg))
        elif u.path == "/api/hw-packages/switch-account":
            self._send(200, _web.hw_grading_profile_switch(
                cfg, body.get("profile_id"),
                read_only=body.get("read_only")))
        elif u.path == "/api/hw-packages/reconnect":
            self._send(200, _web.hw_grading_reconnect(
                cfg, body.get("profile_id")))
        elif u.path == "/api/admin-teachers/revoke":
            self._send(200, _web.hw_admin_teacher_revoke(
                cfg, body.get("teacher_id")))
        elif u.path == "/api/admin-teachers/reset-password":
            self._send(200, _web.hw_admin_teacher_reset_code(
                cfg, body.get("teacher_id")))
        elif u.path == "/api/hw-packages/openrouter-key":
            self._send(200, _web.hw_teacher_update_key(
                cfg,
                body.get("openrouter_api_key"),
                clear=bool(body.get("clear")),
            ))
        elif u.path == "/api/hw-packages/model":
            self._send(200, _web.hw_packages_model_set(
                cfg, body.get("model")))
        elif u.path == "/api/hw-packages/close":
            self._send(200, _web.hw_package_close(
                cfg, body.get("pkg")))
        elif u.path == "/api/hw-packages/trial-run":
            self._send(200, _web.hw_package_trial_openrouter(
                cfg,
                body.get("text"),
                model=body.get("model"),
            ))
        elif u.path == "/api/hw-packages/publish":
            self._send(200, _web.hw_package_create_and_open(
                cfg,
                body.get("pkg_name"),
                body.get("text"),
                body.get("trial_completeness", 5),
                body.get("trial_accuracy", 5),
                override_reason=body.get("override_reason"),
                trial_text_sha256=body.get("trial_text_sha256"),
                open_now=bool(body.get("open_now", True)),
            ))
        elif u.path == "/api/hw-packages/link":
            self._send(200, _web.hw_package_link(
                cfg, body.get("pkg"), body.get("course"),
                body.get("asg"), page_base=body.get("page_base")))
        elif u.path == "/api/hw-packages/post-canvas":
            res = _web.post_package_to_canvas(
                cfg,
                pkg=body.get("pkg"),
                course_id=body.get("course_id"),
                course_label=body.get("course_label"),
                assignment_id=body.get("assignment_id"),
                assignment_name=body.get("assignment_name"),
                due_at=body.get("due_at"),
                lock_at=body.get("lock_at"),
                points_possible=body.get("points_possible"),
                published=body.get("published", False),
                page_base=body.get("page_base"),
            )
            _web.log_activity(
                "system",
                f"Canvas assignment {'created' if res.get('created') else 'updated'}: "
                f"{res.get('name')} ({'published' if res.get('published') else 'draft'})")
            self._send(200, res)
        elif u.path == "/api/test-connection":
            self._send(200, _web.test_connection(cfg))
        elif u.path == "/api/download":
            _web.require_canvas(cfg)
            _web.log_activity("download", "Check Canvas started — all "
                                     "scanned courses (manual)")
            records = []
            counts = {"new": 0, "changed": 0,
                      "unchanged": 0, "errors": 0}
            known_keys = _web._download_state_keys(cfg)
            for t in _web.scan_targets(cfg, force=True):
                target_records = _web.download_target(
                    cfg, t, force=bool(body.get("force")))
                records.extend(target_records)
                target_counts = _web._classify_download_records(
                    target_records, known_keys,
                    f"{t['course_id']}:{t['assignment_id']}")
                for kind in counts:
                    counts[kind] += target_counts[kind]
            outcome_line = _web._check_canvas_line(counts)
            _web.log_activity("download", outcome_line)
            self._send(200, {
                "downloaded": counts["new"] + counts["changed"],
                "new": counts["new"],
                "changed": counts["changed"],
                "unchanged": counts["unchanged"],
                "outcome": outcome_line,
                "skipped": sum(1 for r in records if r.get("skipped")),
                "errors": counts["errors"],
                "total": len(records)})
        elif u.path == "/api/check-all":
            _web.require_canvas(cfg)
            # v36: the manual button forces a full re-check (its
            # established meaning); {"force": false} asks for the
            # incremental pass the automatic work uses.
            force = bool(body.get("force", True))
            _web.log_activity("check", "manual integrity checks started"
                                  + ("" if force else " (incremental)"))
            if force:
                store = _web.run_checks(cfg, force=True)
                # Canonical totals count submissions only; previous
                # attempts (v35, "<unit>::a<n>" keys) are reported
                # separately so the headline never mixes the two.
                canon = [e for k, e in store.items() if "::a" not in k]
                atts = [e for k, e in store.items() if "::a" in k]
                self._send(200, {
                    "checked": sum(1 for e in canon
                                   if "error" not in e),
                    "errors": sum(1 for e in canon if "error" in e),
                    "total": len(canon),
                    "attempt_checked": sum(1 for e in atts
                                           if "error" not in e),
                    "attempt_errors": sum(1 for e in atts
                                          if "error" in e),
                    "attempt_total": len(atts)})
            else:
                # v36: an incremental run reports what the call
                # itself did — skipped packages are not counted
                # as checked.
                stats = {}
                _web.run_checks(cfg, force=False, stats=stats)
                self._send(200, stats)
        elif u.path == "/api/export":
            _web.require_canvas(cfg)
            state = _web.read_json_file(
                _web._state_file(cfg, "download-state.json"), {})
            pkgs = []
            names = {r["key"]: r.get("user_name")
                     for r in _web.canvas_submission_index(cfg)}
            for p in _web.downloaded_packages(cfg):
                skey = (f"{p['course_id']}:{p['assignment_id']}"
                        f":{p['user_id']}") if p["course_id"] \
                    else p["user_id"]
                pkgs.append({**p, "user_name": names.get(p["key"]),
                             "submitted_at": (state.get(skey) or {})
                             .get("submitted_at")})
            out = audit.export_coded(pkgs, cfg)
            self._send(200, {"count": len(out["exports"]),
                             "export_dir": out["export_dir"]})
        elif u.path == "/api/youtube-check":
            _web.require_canvas(cfg)
            want = str(body.get("id") or body.get("user_id") or "")
            pkg = next(p for p in _web.downloaded_packages(cfg)
                       if p["key"] == want or p["user_id"] == want)
            parsed = audit.parse_package(
                _web.Path(pkg["html_path"]).read_text(encoding="utf-8"))
            res = audit.youtube_cross_check(
                pkg["audio_path"],
                _web.youtube_video_file(cfg, pkg["key"], pkg["user_id"]), parsed, cfg)
            store = _web.results_store(cfg)
            entry = _web.store_get(store, pkg["key"], pkg["user_id"]) or {}
            entry["youtube"] = res
            if entry.get("check_inputs") and not entry.get("error"):
                # v36: this entry was fully checked before, and its
                # acoustic part has just been recomputed against the
                # current inputs — refresh its fingerprint so the
                # next incremental pass does not redo the acoustic
                # part it just did. Two guards: an entry with no
                # fingerprint (a YouTube-only shell for an unchecked
                # package) is never stamped here — it is still owed
                # a full check; and the refresh applies only when
                # the inputs that moved since the full check are
                # the acoustic ones (video, and — since
                # v37 — the acoustic tooling) — if the
                # package itself or the Worker changed, the stored
                # integrity results belong to the old inputs and
                # the package is still owed its full check.
                # v38: the difference is judged as _web._check_mode
                # judges it — a pre-v38 fingerprint's missing
                # schema entry is not a moved input, and media
                # signatures that moved only in form (the stored
                # ZIP hash and HTML hash still pin the same
                # package content) are acoustic-side moves.
                # v75: a current-form media signature that
                # moved is a content move, not a form move —
                # an audio or ZIP change is not acoustic-side,
                # so this refresh never stamps the stale
                # integrity verdict as current across one.
                dl_state = _web.read_json_file(
                    _web._state_file(cfg, "download-state.json"), {})
                current = _web._package_check_inputs(cfg, pkg, dl_state)
                stored = entry["check_inputs"]
                _diff, _media_only, acoustic_side = \
                    _web._classify_check_diff(stored, current)
                if acoustic_side:
                    entry["check_inputs"] = current
            store[pkg["key"]] = entry
            _web.write_json_atomic(_web._state_file(cfg, "audit-results.json"),
                              store)
            self._send(200, res)
        elif u.path == "/api/examined":
            uid = str(body.get("id") or body.get("user_id") or "")
            if not uid:
                raise ValueError("a student id is required")
            store = _web.set_examined(cfg, uid, bool(body.get("examined")),
                                 via=str(body.get("via") or "manual"))
            self._send(200, {"examined": uid in store})
        elif u.path == "/api/expected-package":
            cid = str(body.get("course_id") or "")
            aid = str(body.get("assignment_id") or "")
            if not cid or not aid:
                raise ValueError("a course and assignment are required")
            # The selector sends a "name vN" choice; an empty
            # value (or the retired "__auto__") clears back to
            # the majority default (v53).
            raw = str(body.get("pkg") or "").strip()
            pkg = raw if raw and raw != "__auto__" else None
            _web.save_expected_package(cfg, cid, aid, pkg)
            eff, src = _web.effective_expected_package(cfg, cid, aid)
            self._send(200, {"stored_pkg": pkg,
                             "expected_pkg": eff,
                             "expected_source": src})
        elif u.path == "/api/final-grade":
            uid = str(body["user_id"])
            _split = _web._split_unit_key(uid)
            if _split:
                _exp = _web.effective_expected_package(
                    cfg, _split[0], _split[1])[0]
                if _exp:
                    _pkg = _web.submission_pkg(
                        cfg, uid, _split[2],
                        _web.store_get(_web.results_store(cfg), uid, _split[2]))
                    if _web.pkg_mismatch(_exp, _pkg):
                        raise ValueError(
                            f"package mismatch — this submission was "
                            f"graded under {_pkg}; this assignment "
                            f"expects {_exp}, so no final grade is "
                            "accepted for it here")
            if body.get("score") is not None:
                score = _web._whole_number(body["score"], "the final grade",
                                      0, 10)
            else:  # earlier pair shape, kept for compatibility
                score = _web._whole_number(body["completeness"],
                                      "completeness", 0, 5) \
                    + _web._whole_number(body["accuracy"], "accuracy", 0, 5)
            finals = _web.finals_store(cfg)
            finals[uid] = {"score": score, "source": "teacher",
                           "updated": _web.datetime.now(_web.timezone.utc).isoformat()}
            _web._state_file(cfg, "final-grades.json").write_text(
                json.dumps(finals, indent=2), encoding="utf-8")
            self._send(200, {"saved": uid})
        elif u.path == "/api/student-sandbox/status":
            self._send(200, _sandbox.sandbox_status(cfg))
        elif u.path == "/api/student-sandbox/seed.json":
            _web.record_heartbeat()
            self._send(200, _sandbox.get_seed_payload(cfg))
        elif u.path in ("/api/student-sandbox/worker",
                        "/api/student-sandbox/worker/",
                        "/api/student-sandbox/worker/info"):
            _web.record_heartbeat()
            self._send(200, _sandbox.worker_info())
        elif u.path == "/student-sandbox" or u.path.startswith("/student-sandbox/"):
            _web.record_heartbeat()
            rel = u.path[len("/student-sandbox"):].lstrip("/")
            self._serve_sandbox_file(rel)
        elif u.path == "/api/marks":
            sid = str(body.get("id") or "")
            if not sid:
                raise ValueError("a student id is required")
            store = _web.add_mark_entry(
                cfg, sid,
                name=body.get("name") or sid,
                email=body.get("email") or "",
                t=float(body["t"]),
                note=str(body.get("note") or ""),
                duration_s=float(body.get("duration_s") or 0),
            )
            self._send(200, store)
        elif u.path == "/api/marks/note":
            sid = str(body.get("id") or "")
            store = _web.update_mark_note(
                cfg, sid,
                note=str(body.get("note") or ""),
                mark_id=body.get("mark_id"),
                t=body.get("t"),
            )
            self._send(200, store)
        elif u.path == "/api/marks/delete":
            sid = str(body.get("id") or "")
            store = _web.delete_mark_entry(
                cfg, sid,
                mark_id=body.get("mark_id"),
                t=body.get("t"),
            )
            self._send(200, store)
        elif u.path == "/api/marks/export":
            keys = body.get("keys")
            self._send(200, _web.export_marks_selective(cfg, keys=keys))
        elif u.path == "/api/courses/auto-sync":
            cid = body.get("course_id")
            if cid is None:
                raise ValueError("course_id is required")
            self._send(200, _web.set_course_auto_sync(
                cfg, cid, bool(body.get("enabled", True))))
        elif u.path == "/api/video/retry-failed":
            vid = body.get("video_id")
            self._send(200, _web.clear_video_failure(cfg, video_id=vid))
        elif u.path == "/api/redownload-estimate":
            _web.require_canvas(cfg)
            self._send(200, _web.redownload_estimate(cfg, body))
        elif u.path == "/api/redownload":
            _web.require_canvas(cfg)
            self._send(200, _web.start_redownload(cfg, body))
        elif u.path == "/api/wall/attempts/fetch":
            _web.require_canvas(cfg)
            self._send(200, {"attempts": _web.fetch_unit_attempts(
                cfg, str(body.get("key") or ""))})
        elif u.path == "/api/videos/download":
            sid = str(body.get("id") or "")
            if "::a" in sid:
                # A previous attempt's tile (v32): its video file is
                # named for the attempt, and its YouTube link comes
                # from that attempt's own package.
                ukey, _, anum = sid.partition("::a")
                student = next((s for s in _web.wall_attempts(cfg, ukey)
                                if s["id"] == sid), None)
                if not student:
                    raise ValueError("unknown attempt id")
                if student.get("downloaded"):
                    self._send(200, {"already": True})
                elif not student.get("youtube"):
                    raise ValueError(
                        "that attempt has no YouTube link")
                else:
                    _web.log_activity("video", "video download started — "
                                          f"{student['name']} "
                                          f"(attempt {anum})")
                    res = _web.download_youtube_medium(
                        cfg, f"{ukey}-attempt-{anum}",
                        student["youtube"])
                    _web.log_activity("video", "video downloaded — "
                                          f"{student['name']} "
                                          f"(attempt {anum})")
                    self._send(200, res)
                return
            student = next((s for s in _web.wall_students(cfg)
                            if s["id"] == sid), None)
            if not student:
                raise ValueError("unknown student id")
            if student["source"] == "demo" or student.get("downloaded"):
                self._send(200, {"already": True})
            elif not student.get("youtube"):
                raise ValueError("that submission has no YouTube link")
            else:
                _web.log_activity("video", "video download started — "
                                      f"{student['name']}")
                res = _web.download_youtube_medium(cfg, sid, student["youtube"])
                _web.log_activity("video", "video downloaded — "
                                      f"{student['name']}")
                self._send(200, res)
        elif u.path == "/api/demos/generate":
            started = _web.start_demo_generation(cfg)
            self._send(200, {"started": started,
                             "already_running": not started})
        elif u.path == "/api/demo-mode/setup":
            cid = body.get("course_id")
            if not cid:
                return self._send(400, {"error": "course_id is required"})
            if body.get("async"):
                return self._send(200, _web.start_demo_job(cfg, "setup", cid))
            self._send(200, _web.demo_mode_setup(cfg, cid))
        elif u.path == "/api/demo-mode/remove":
            cid = body.get("course_id")
            if not cid:
                return self._send(400, {"error": "course_id is required"})
            if body.get("async"):
                return self._send(200, _web.start_demo_job(cfg, "remove", cid))
            self._send(200, _web.demo_mode_remove(cfg, cid))
        elif u.path == "/api/demo-mode/wipe-sandbox":
            cid = body.get("course_id")
            if not cid:
                return self._send(400, {"error": "course_id is required"})
            if body.get("async"):
                return self._send(200, _web.start_demo_job(cfg, "wipe", cid))
            self._send(200, _web.demo_mode_wipe_sandbox(cfg, cid))
        elif u.path == "/api/demos/remove":
            self._send(200, {"removed": _web.remove_demo_examples(cfg)})
        elif u.path == "/api/student-sandbox/start":
            host_hdr = self.headers.get("host") or f"127.0.0.1:{self.server.server_port}"
            base_url = f"http://{host_hdr}"
            self._send(200, _sandbox.start_sandbox(cfg, base_url))
        elif u.path == "/api/student-sandbox/reset":
            self._send(200, _sandbox.reset_sandbox(cfg))
        elif u.path == "/api/student-sandbox/worker/package/homework":
            code, payload = _sandbox.worker_package_homework(cfg, body)
            self._send(code, payload)
        elif u.path == "/api/student-sandbox/worker/jobs":
            code, payload = _sandbox.worker_submit_job(cfg, body)
            self._send(code, payload)
        elif u.path == "/api/student-sandbox/worker/jobs/status":
            _web.record_heartbeat()
            code, payload = _sandbox.worker_job_status(cfg, body)
            self._send(code, payload)
        elif u.path == "/api/student-sandbox/worker/jobs/finalize":
            code, payload = _sandbox.worker_job_finalize(cfg, body)
            self._send(code, payload)
        elif u.path == "/api/student-sandbox/worker/youtube-check":
            code, payload = _sandbox.worker_youtube_check(body)
            self._send(code, payload)
        elif u.path == "/api/cleanup/delete":
            self._send(200, _web.selective_cleanup(
                cfg, [str(k) for k in body.get("keys") or []],
                include_exports=bool(body.get("exports")),
                include_watermark=bool(body.get("watermark")),
                loose_videos=[str(n)
                              for n in body.get("loose_videos") or []]))
        elif u.path == "/api/cleanup/videos-only":
            self._send(200, _web.cleanup_videos_only(
                cfg, [str(k) for k in body.get("keys") or []]))
        elif u.path == "/api/assignments/archive":
            self._send(200, _web.set_assignment_archived(
                cfg, body.get("course_id"), body.get("assignment_id"),
                bool(body.get("archived"))))
        elif u.path == "/api/cleanup":
            try:
                removed = audit.cleanup(cfg, confirm=bool(body.get("confirm")))
            except SystemExit as e:  # audit.cleanup refuses via SystemExit
                raise ValueError(str(e)) from e
            self._send(200, {"removed": len(removed), "count": len(removed)})
        else:
            self._send(404, {"error": "not found"})


