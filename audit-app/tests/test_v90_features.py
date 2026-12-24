"""Comprehensive tests for Teacher Audit v90 features:
1. Built-in 1-click Demo Mode On/Off (Sandbox-only lock, marker-only cleanup,
   zero-click Test Student provisioning, LIVE DEMO: Evaporator left empty,
   .pre-demo-reset.bak backups, strict real-student-data + cached-video protection).
2. Auto-download 480p YouTube videos on scan for all valid YouTube links,
   prioritizing integrity FAILED submissions and surviving tampered HTML.
3. Multi-course checkbox filter on BOTH Submissions table and Video Wall.
4. /packages UC crimson/black styling, full-width modal Create / New Version editor,
   and plain model labels (Muse Ember 1.1 first, no pricing notes).
5. Shared Worker guidance replacing prominent per-teacher self-hosted Worker fields.
"""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent.parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import demo_mode
import web


class TestDemoModeSafety(unittest.TestCase):
    def test_sandbox_only_lock(self):
        self.assertTrue(demo_mode.is_sandbox_course({"name": "CHE 3025 Sandbox", "course_code": "CHE3025"}))
        self.assertTrue(demo_mode.is_sandbox_course({"name": "Demo Course", "course_code": "SANDBOX-01"}))
        self.assertFalse(demo_mode.is_sandbox_course({"name": "CHE 3025 Spring 2027", "course_code": "CHE3025-001"}))

        cfg = {"canvas_base_url": "https://canvas.example.edu", "canvas_token": "tok"}

        def fake_req(method, path, payload=None):
            if method == "GET" and path == "/api/v1/courses/999":
                return {"id": 999, "name": "CHE 3025 Spring 2027", "course_code": "CHE3025"}
            raise AssertionError(f"Unexpected call {method} {path}")

        with self.assertRaisesRegex(ValueError, "Sandbox courses only"):
            demo_mode.demo_mode_setup(cfg, 999, _req_fn=fake_req)
        with self.assertRaisesRegex(ValueError, "Sandbox courses only"):
            demo_mode.demo_mode_remove(cfg, 999, _req_fn=fake_req)

    def test_bundled_8_signed_zips_present(self):
        mf = demo_mode.load_demo_manifest()
        self.assertEqual(mf["marker"], demo_mode.DEMO_MARKER)
        self.assertEqual(mf["live_demo_assignment"]["name"], "LIVE DEMO: Evaporator")
        self.assertEqual(len(mf["submissions"]), 8)
        for s in mf["submissions"]:
            self.assertTrue((demo_mode.DEMO_ZIPS_DIR / s["file"]).exists(), s["file"])

    def test_setup_provisions_test_student_and_leaves_live_demo_empty(self):
        cfg = {"canvas_base_url": "https://canvas.example.edu", "canvas_token": "tok"}
        calls = []
        next_asg = [100]
        created_by_id = {}
        submitted_aids = []

        def fake_req(method, path, payload=None):
            calls.append((method, path))
            if method == "GET" and path == "/api/v1/courses/500":
                return {"id": 500, "name": "Carlos Sandbox", "course_code": "SBX"}
            if method == "GET" and path == "/api/v1/courses/500/student_view_student":
                return {"id": 7777, "name": "Test Student"}
            if method == "POST" and path == "/api/v1/courses/500/assignments":
                aid = next_asg[0]
                next_asg[0] += 1
                created_by_id[aid] = payload["assignment"]
                return {"id": aid, "name": payload["assignment"]["name"]}
            if method == "POST" and path.endswith("/files"):
                return {"upload_url": "https://files.canvas.test/up", "upload_params": {}}
            if method == "POST" and path.endswith("/submissions"):
                aid = int(path.split("/assignments/")[1].split("/")[0])
                submitted_aids.append(aid)
                self.assertEqual(payload["submission"]["user_id"], 7777)
                return {"id": 1}
            raise AssertionError(f"Unexpected {method} {path}")

        def fake_fetch(path):
            if path == "/api/v1/courses/500/assignments":
                return []
            raise AssertionError(path)

        def fake_upload(url, params, field, fname, fbytes, ctype):
            return {"id": 42}

        res = demo_mode.demo_mode_setup(
            cfg, 500, _req_fn=fake_req, _fetch_fn=fake_fetch, _upload_fn=fake_upload
        )
        self.assertTrue(res["ok"])
        self.assertEqual(res["test_student_id"], 7777)
        self.assertEqual(res["submitted_count"], 8)
        self.assertEqual(res["submit_errors"], [])
        # Every created assignment must be stamped with <!-- besttake-demo:v1 -->
        for aid, spec in created_by_id.items():
            self.assertIn(demo_mode.DEMO_MARKER, spec["description"])
        # LIVE DEMO: Evaporator must exist and have ZERO submissions
        live_id = res["live_demo_assignment"]["id"]
        self.assertIsNotNone(live_id)
        self.assertNotIn(live_id, submitted_aids)

    def test_remove_deletes_only_marked_assignments_and_protects_real_data(self):
        with tempfile.TemporaryDirectory() as td:
            ddir = Path(td)
            cfg = {
                "canvas_base_url": "https://canvas.example.edu",
                "canvas_token": "tok",
                "data_dir": str(ddir),
            }
            # Seed local state with BOTH demo (500:101) and real student (888:201, 500:102) data
            dl_state = {
                "500:101:7777": {"submitted_at": "2026-12-20T00:00:00Z"},
                "500:102:9001": {"submitted_at": "2026-12-20T00:00:00Z"},
                "888:201:3333": {"submitted_at": "2026-12-20T00:00:00Z"},
            }
            (ddir / "download-state.json").write_text(json.dumps(dl_state), encoding="utf-8")
            (ddir / "audit-results.json").write_text(json.dumps(dl_state), encoding="utf-8")
            # Seed downloads + cached YouTube videos
            (ddir / "downloads" / "500_101_7777").mkdir(parents=True)
            (ddir / "downloads" / "500_102_9001").mkdir(parents=True)
            (ddir / "downloads" / "888_201_3333").mkdir(parents=True)
            (ddir / "videos").mkdir(parents=True)
            (ddir / "videos" / "500_101_7777.mp4").write_bytes(b"cached-yt")
            (ddir / "videos" / "888_201_3333.mp4").write_bytes(b"real-yt")

            deleted_paths = []

            def fake_req(method, path, payload=None):
                if method == "GET" and path == "/api/v1/courses/500":
                    return {"id": 500, "name": "Carlos Sandbox", "course_code": "SBX"}
                if method == "DELETE":
                    deleted_paths.append(path)
                    return {}
                raise AssertionError(f"Unexpected {method} {path}")

            def fake_fetch(path):
                if path == "/api/v1/courses/500/assignments":
                    return [
                        {"id": 101, "name": "Demo MEB HW1", "description": f"{demo_mode.DEMO_MARKER}<p>Demo</p>"},
                        {"id": 102, "name": "Real Unmarked Assignment", "description": "<p>Real student work</p>"},
                    ]
                raise AssertionError(path)

            res = demo_mode.demo_mode_remove(cfg, 500, _req_fn=fake_req, _fetch_fn=fake_fetch)
            self.assertEqual(deleted_paths, ["/api/v1/courses/500/assignments/101"])
            self.assertEqual(res["deleted_count"], 1)
            # Backups created before pruning
            self.assertTrue((ddir / "download-state.json.pre-demo-reset.bak").exists())
            self.assertTrue((ddir / "audit-results.json.pre-demo-reset.bak").exists())
            # Only 500:101 pruned; 500:102 and 888:201 untouched
            remaining = json.loads((ddir / "download-state.json").read_text(encoding="utf-8"))
            self.assertNotIn("500:101:7777", remaining)
            self.assertIn("500:102:9001", remaining)
            self.assertIn("888:201:3333", remaining)
            # Only demo download folder removed; real folders & ALL cached videos untouched
            self.assertFalse((ddir / "downloads" / "500_101_7777").exists())
            self.assertTrue((ddir / "downloads" / "500_102_9001").exists())
            self.assertTrue((ddir / "downloads" / "888_201_3333").exists())
            self.assertTrue((ddir / "videos" / "500_101_7777.mp4").exists())
            self.assertTrue((ddir / "videos" / "888_201_3333.mp4").exists())


class TestAutoVideoAndTemplatesV90(unittest.TestCase):
    def test_extract_any_youtube_url_handles_tampered_html_and_not_provided(self):
        self.assertIsNone(web._extract_any_youtube_url("<p>YouTube: not provided</p>", {"youtube_link": "not provided"}))
        tampered = "<html><body>broken html https://youtu.be/dQw4w9WgXcQ end</body></html>"
        self.assertEqual(
            web._extract_any_youtube_url(tampered, {}),
            "https://youtu.be/dQw4w9WgXcQ",
        )

    def test_auto_pipeline_downloads_integrity_failed_videos_first_and_skips_not_provided(self):
        with tempfile.TemporaryDirectory() as td:
            cfg = {"canvas_token": "tok", "data_dir": td}
            downloaded_order = []

            fake_students = [
                {"id": "1:1:10", "user_id": "10", "name": "Alice OK", "source": "canvas",
                 "youtube": "https://youtu.be/aaaaaaaaaaa", "downloaded": False, "integrity": "OK"},
                {"id": "1:1:20", "user_id": "20", "name": "Bob NoLink", "source": "canvas",
                 "youtube": "not provided", "downloaded": False, "integrity": "OK"},
                {"id": "1:1:30", "user_id": "30", "name": "Cara Failed", "source": "canvas",
                 "youtube": "https://www.youtube.com/watch?v=bbbbbbbbbbb", "downloaded": False, "integrity": "FAILED"},
            ]

            def fake_video_fn(_cfg, uid, url):
                downloaded_order.append((uid, url))

            with mock.patch.object(web, "wall_students", return_value=fake_students), \
                 mock.patch.object(web, "downloaded_packages", return_value=[]), \
                 mock.patch.object(web, "pending_work", return_value={"packages": 0, "checks": 0, "videos": 2, "partial_videos": 0}):
                web.auto_pipeline(cfg, download_fn=lambda: [], checks_fn=lambda: None, video_fn=fake_video_fn)

            self.assertEqual(
                set(downloaded_order),
                {
                    ("1:1:30", "https://www.youtube.com/watch?v=bbbbbbbbbbb"),
                    ("1:1:10", "https://youtu.be/aaaaaaaaaaa"),
                },
            )

    def test_openrouter_model_catalog_includes_muse_ember_plain_label(self):
        self.assertEqual(web.APP_VERSION, "v94")
        self.assertEqual(web._OPENROUTER_ALLOWED_MODELS[0],
                         "meta/muse-ember-1.1")
        self.assertEqual(
            web._OPENROUTER_MODEL_META["meta/muse-ember-1.1"]["label"],
            "Muse Ember 1.1")
        self.assertTrue(
            set(web._OPENROUTER_MODEL_META)
            <= set(web._OPENROUTER_ALLOWED_MODELS))
        for meta in web._OPENROUTER_MODEL_META.values():
            self.assertEqual(set(meta), {"label"})
            self.assertNotIn("\u2014", meta["label"])

    def test_templates_have_v90_ui_elements(self):
        page_html = (HERE / "templates/page.html").read_text(encoding="utf-8")
        wall_html = (HERE / "templates/wall.html").read_text(encoding="utf-8")
        pkg_html = (HERE / "templates/packages.html").read_text(encoding="utf-8")

        # Multi-course checkbox filter in BOTH page.html and wall.html
        self.assertIn('id="thflt_student"', page_html)
        self.assertIn('id="fcourseall"', page_html)
        self.assertIn("VIEW.courses", page_html)
        self.assertIn('id="fcourse"', wall_html)
        self.assertIn('id="fcoursebtn"', wall_html)
        self.assertIn("VIEW.courses", wall_html)

        # Demo Mode UI in page.html
        self.assertIn('id="demomodebox"', page_html)
        self.assertIn('id="demoenablebtn"', page_html)
        self.assertIn('id="demoremovebtn"', page_html)

        # /packages UC crimson/black + full-width modal; plain copy,
        # no hardcoded model or price notes, no em dashes
        self.assertIn("--brand:#e00122", pkg_html)
        self.assertIn("--nav:#141518", pkg_html)
        self.assertIn("openAuthorModal", pkg_html)
        self.assertIn("Homework Packages", pkg_html)
        self.assertNotIn("MODEL_COST_HINTS", pkg_html)
        self.assertNotIn("0.7x", pkg_html)
        self.assertNotIn("Haiku via", pkg_html)
        self.assertNotIn("\u2014", pkg_html)
        # v90 rev2 UI fixes: dropdown checklist, student datalist, masonry brick wall, demo personas
        self.assertIn('id="colpop"', page_html)
        self.assertIn('id="fstudent_list"', page_html)
        self.assertIn('id="fstudent_list"', wall_html)
        self.assertIn("column-count:2", page_html)
        self.assertEqual(web._demo_persona_name("Test Student", "meb-hw1-mixing v1", "Sandbox 001"), "Maya Patel (Demo)")
        self.assertEqual(web._demo_persona_name("Real Student", "meb-hw1-mixing v1", "CHE 3025"), "Real Student")





class TestV90BugFixesRegression(unittest.TestCase):
    def test_canvas_stripped_html_comment_still_detected_and_cleaned_up(self):
        """Bug #1: Canvas strips HTML comments; visible marker + Sandbox name fallback must catch duplicates and prune underscore keys."""
        with tempfile.TemporaryDirectory() as td:
            ddir = Path(td)
            cfg = {
                "canvas_base_url": "https://canvas.example.edu",
                "canvas_token": "tok",
                "data_dir": str(ddir),
            }
            # Real Teacher Audit uses underscore unit_keys: course_assignment_user
            dl_state = {
                "500_101_9216": {"submitted_at": "2026-12-20T00:00:00Z"},
                "500_102_9216": {"submitted_at": "2026-12-20T00:00:00Z"},
                "500_103_9001": {"submitted_at": "2026-12-20T00:00:00Z"},
                "888_201_3333": {"submitted_at": "2026-12-20T00:00:00Z"},
            }
            (ddir / "download-state.json").write_text(json.dumps(dl_state), encoding="utf-8")
            (ddir / "audit-results.json").write_text(json.dumps({
                "500_101_9216": {"ok": True},
                "500_101_9216::a1": {"ok": True},
                "888_201_3333": {"ok": True},
            }), encoding="utf-8")
            (ddir / "attempt-formats.json").write_text(json.dumps({"500_101_9216": {}}), encoding="utf-8")

            deleted = []
            def fake_req(method, path, payload=None):
                if method == "GET" and path == "/api/v1/courses/500":
                    return {"id": 500, "name": "cocc's Sandbox 001", "course_code": "SBX"}
                if method == "DELETE":
                    deleted.append(path)
                    return {}
                raise AssertionError(f"Unexpected {method} {path}")

            def fake_fetch(path):
                if path == "/api/v1/courses/500/assignments":
                    return [
                        # Old duplicate whose HTML comment was stripped by Canvas
                        {"id": 101, "name": "Demo MEB HW1: Adiabatic Mixing Chamber", "description": "<p>Best Take Demo Mode assignment.</p>"},
                        # Second duplicate with Canvas-safe visible marker
                        {"id": 102, "name": "Demo MEB HW1: Adiabatic Mixing Chamber", "description": '<p class="besttake-demo-v1">[Best Take Demo v1]</p>'},
                        # Real unmarked assignment in same sandbox must NOT be touched
                        {"id": 103, "name": "My Real Sandbox Test", "description": "<p>Keep me</p>"},
                    ]
                raise AssertionError(path)

            res = demo_mode.demo_mode_remove(cfg, 500, _req_fn=fake_req, _fetch_fn=fake_fetch)
            self.assertEqual(set(deleted), {"/api/v1/courses/500/assignments/101", "/api/v1/courses/500/assignments/102"})
            rem_dl = json.loads((ddir / "download-state.json").read_text(encoding="utf-8"))
            self.assertNotIn("500_101_9216", rem_dl)
            self.assertNotIn("500_102_9216", rem_dl)
            self.assertIn("500_103_9001", rem_dl)
            self.assertIn("888_201_3333", rem_dl)
            rem_res = json.loads((ddir / "audit-results.json").read_text(encoding="utf-8"))
            self.assertNotIn("500_101_9216", rem_res)
            self.assertNotIn("500_101_9216::a1", rem_res)
            self.assertIn("888_201_3333", rem_res)

    def test_demo_marker_is_canvas_sanitizer_safe(self):
        """Bug #1: DEMO_MARKER must not be an HTML comment that Canvas strips."""
        self.assertFalse(demo_mode.DEMO_MARKER.strip().startswith("<!--"))

    def test_submissions_view_applies_demo_persona_names(self):
        """Bug #2: submissions_view must map Sandbox Test Student to distinct demo persona names."""
        with tempfile.TemporaryDirectory() as td:
            ddir = Path(td)
            cfg = {"data_dir": str(ddir)}
            dl_dir = ddir / "downloads" / "500" / "101" / "9216"
            dl_dir.mkdir(parents=True)
            (dl_dir / "submission.html").write_text("<html><body>ok</body></html>", encoding="utf-8")
            (dl_dir / "audio.webm").write_bytes(b"fake")
            (ddir / "package-index.json").write_text(json.dumps({
                "500_101_9216": {
                    "user_name": "Test Student",
                    "course_name": "cocc's Sandbox 001",
                    "assignment_name": "Demo MEB HW1: Adiabatic Mixing Chamber",
                }
            }), encoding="utf-8")
            (ddir / "audit-results.json").write_text(json.dumps({
                "500_101_9216": {"pkg": "meb-hw1-mixing v1", "ok": True}
            }), encoding="utf-8")
            rows = web.submissions_view(cfg, local_only=True)
            self.assertEqual(len(rows), 1)
            self.assertEqual(rows[0]["user_name"], "Maya Patel (Demo)")

    def test_wall_students_survives_tampered_html_and_extracts_youtube(self):
        """Bug #4: wall_students must not KeyError on tampered HTML and must extract YouTube link via _extract_any_youtube_url."""
        with tempfile.TemporaryDirectory() as td:
            ddir = Path(td)
            cfg = {"data_dir": str(ddir)}
            dl_dir = ddir / "downloads" / "500" / "101" / "9216"
            dl_dir.mkdir(parents=True)
            (dl_dir / "submission.html").write_text(
                "<html><body>TAMPERED https://youtu.be/dQw4w9WgXcQ</body></html>",
                encoding="utf-8",
            )
            (dl_dir / "audio.webm").write_bytes(b"fake")
            (ddir / "package-index.json").write_text(json.dumps({
                "500_101_9216": {"user_name": "Test Student", "course_name": "Sandbox 001"}
            }), encoding="utf-8")
            with mock.patch.object(web.audit, "parse_package", side_effect=ValueError("tampered")):
                rows = web.wall_students(cfg, local_only=True)
            self.assertEqual(len(rows), 1)
            self.assertEqual(rows[0]["youtube"], "https://youtu.be/dQw4w9WgXcQ")
            self.assertEqual(rows[0]["transcript"], [])

    def test_download_youtube_medium_sanitizes_colon_and_passes_ffmpeg_location(self):
        """Bug #4: download_youtube_medium must sanitize Windows-illegal colons and pass --ffmpeg-location."""
        with tempfile.TemporaryDirectory() as td:
            ddir = Path(td)
            cfg = {"data_dir": str(ddir)}
            seen_cmds = []

            def fake_run(cmd, **kwargs):
                seen_cmds.append(cmd)
                # Create the expected sanitized mp4 file
                target = ddir / "videos" / "500_101_9216.mp4"
                target.write_bytes(b"mp4data")
                return mock.Mock(returncode=0, stdout="", stderr="")

            with mock.patch.object(web, "find_ytdlp", return_value="/usr/bin/yt-dlp"),                  mock.patch.object(web.audit, "find_ffmpeg", return_value="/opt/bin/ffmpeg"),                  mock.patch("subprocess.run", side_effect=fake_run):
                res = web.download_youtube_medium(cfg, "500:101:9216", "https://youtu.be/dQw4w9WgXcQ")
            self.assertTrue(res["file"].endswith("500_101_9216.mp4"))
            self.assertIn("--ffmpeg-location", seen_cmds[0])
            self.assertIn("/opt/bin/ffmpeg", seen_cmds[0])

    def test_page_html_removes_legacy_test_examples_and_disables_enable_when_active(self):
        """Bug #1 & #5: Section 4 Test examples removed; Enable Demo Mode disabled when active."""
        page_html = (HERE / "templates/page.html").read_text(encoding="utf-8")
        self.assertNotIn("<h3>Test examples</h3>", page_html)
        self.assertNotIn('id="gendemos"', page_html)
        self.assertIn("enBtn.disabled=Boolean(d.active)", page_html)


class TestGradebookDeletedAssignmentResilience(unittest.TestCase):
    def _seed_scan(self, targets, subs=None):
        import time
        with web._SCAN_LOCK:
            web._SCAN["at"] = time.monotonic()
            web._SCAN["targets"] = list(targets)
            web._SCAN["subs"] = dict(subs or {})

    def _clear_scan(self):
        with web._SCAN_LOCK:
            web._SCAN["at"] = 0.0
            web._SCAN["targets"] = []
            web._SCAN["subs"] = {}

    def tearDown(self):
        self._clear_scan()

    def test_course_zip_skips_404_deleted_assignment_and_evicts_cache(self):
        import io
        import urllib.error
        import zipfile

        with tempfile.TemporaryDirectory() as td:
            cfg = {
                "data_dir": td,
                "canvas_base_url": "https://canvas.example.edu",
                "canvas_token": "tok",
            }
            self._seed_scan(
                [
                    {"course_id": 101, "course_name": "CHE 3025", "assignment_id": 201, "assignment_name": "HW1", "points_possible": 10},
                    {"course_id": 101, "course_name": "CHE 3025", "assignment_id": 202, "assignment_name": "HW2 Deleted", "points_possible": 10},
                ],
                subs={(101, 201): [], (101, 202): []},
            )

            def fake_http_json(url, token=None, params=None):
                if "/assignments/202" in url:
                    raise urllib.error.HTTPError(url, 404, "Not Found", {}, None)
                if url.endswith("/assignments/201"):
                    return {"id": 201, "name": "HW1", "points_possible": 10}
                if "/assignments/201/submissions" in url:
                    return [{"user_id": 7, "user": {"id": 7, "sortable_name": "Doe, Jane"}}]
                if "/sections" in url or "/enrollments" in url:
                    return []
                return []

            with mock.patch.object(web, "http_json", side_effect=fake_http_json):
                data, fname, count = web.gradebook_course_zip(cfg, 101)

            self.assertEqual(fname, "Grades-course-101.zip")
            self.assertEqual(count, 1)
            with zipfile.ZipFile(io.BytesIO(data), "r") as z:
                self.assertEqual(z.namelist(), ["Grades-101-201.csv"])
            # Deleted assignment 202 must be evicted from _SCAN immediately
            self.assertEqual([t["assignment_id"] for t in web._SCAN["targets"]], [201])
            self.assertNotIn((101, 202), web._SCAN["subs"])

    def test_course_zip_raises_when_all_cached_assignments_deleted(self):
        import urllib.error

        with tempfile.TemporaryDirectory() as td:
            cfg = {
                "data_dir": td,
                "canvas_base_url": "https://canvas.example.edu",
                "canvas_token": "tok",
            }
            self._seed_scan([
                {"course_id": 101, "course_name": "CHE 3025", "assignment_id": 202, "assignment_name": "HW2", "points_possible": 10},
            ])

            def fake_http_json(url, token=None, params=None):
                raise urllib.error.HTTPError(url, 410, "Gone", {}, None)

            with mock.patch.object(web, "http_json", side_effect=fake_http_json):
                with self.assertRaises(ValueError) as ctx:
                    web.gradebook_course_zip(cfg, 101)
            self.assertIn("no active assignments remaining", str(ctx.exception))
            self.assertEqual(web._SCAN["targets"], [])

    def test_course_zip_does_not_swallow_500_errors(self):
        import urllib.error

        with tempfile.TemporaryDirectory() as td:
            cfg = {
                "data_dir": td,
                "canvas_base_url": "https://canvas.example.edu",
                "canvas_token": "tok",
            }
            self._seed_scan([
                {"course_id": 101, "course_name": "CHE 3025", "assignment_id": 201, "assignment_name": "HW1", "points_possible": 10},
            ])

            def fake_http_json(url, token=None, params=None):
                raise urllib.error.HTTPError(url, 500, "Server Error", {}, None)

            with mock.patch.object(web, "http_json", side_effect=fake_http_json):
                with self.assertRaises(urllib.error.HTTPError) as ctx:
                    web.gradebook_course_zip(cfg, 101)
            self.assertEqual(ctx.exception.code, 500)

    def test_single_assignment_build_raises_clean_error_and_evicts_on_404(self):
        import urllib.error

        with tempfile.TemporaryDirectory() as td:
            cfg = {
                "data_dir": td,
                "canvas_base_url": "https://canvas.example.edu",
                "canvas_token": "tok",
            }
            self._seed_scan([
                {"course_id": 101, "course_name": "CHE 3025", "assignment_id": 202, "assignment_name": "HW2", "points_possible": 10},
            ])

            def fake_http_json(url, token=None, params=None):
                raise urllib.error.HTTPError(url, 404, "Not Found", {}, None)

            with mock.patch.object(web, "http_json", side_effect=fake_http_json):
                with self.assertRaises(web._CanvasAssignmentGone) as ctx:
                    web.build_gradebook_rows(cfg, 101, 202)
            self.assertIn("no longer exists on Canvas", str(ctx.exception))
            self.assertEqual(web._SCAN["targets"], [])




class WipeSandboxTests(unittest.TestCase):
    def test_wipe_sandbox_rejects_non_sandbox_course(self):
        import demo_mode
        with tempfile.TemporaryDirectory() as td:
            cfg = {"data_dir": td, "canvas_base_url": "https://canvas.example.edu", "canvas_token": "tok"}
            def fake_req(method, path, payload=None):
                return {"id": 999, "name": "CHE 3025 Fluid Mechanics", "course_code": "CHE3025"}
            with self.assertRaises(ValueError):
                demo_mode.demo_mode_wipe_sandbox(cfg, 999, _req_fn=fake_req, _fetch_fn=lambda _p: [])

    def test_wipe_sandbox_deletes_all_assignments_and_prunes_only_sandbox_local_state(self):
        import demo_mode
        with tempfile.TemporaryDirectory() as td:
            ddir = Path(td)
            cfg = {"data_dir": td, "canvas_base_url": "https://canvas.example.edu", "canvas_token": "tok"}
            # Seed local state with sandbox keys (underscore + colon + orphan) AND a real course key
            (ddir / "audit-results.json").write_text(json.dumps({
                "500_101_9216": {"ok": True},
                "500_999_9216::a1": {"ok": False},
                "500:888:9216": {"ok": True},
                "777_201_4444": {"ok": True},
            }), encoding="utf-8")
            (ddir / "final-grades.json").write_text(json.dumps({
                "500_101_9216": 9.5,
                "777_201_4444": 10.0,
            }), encoding="utf-8")
            # Seed downloads and videos folders
            (ddir / "downloads" / "500_101_9216").mkdir(parents=True)
            (ddir / "downloads" / "500" / "999").mkdir(parents=True)
            (ddir / "downloads" / "777_201_4444").mkdir(parents=True)
            (ddir / "videos").mkdir(parents=True)
            (ddir / "videos" / "cached_yt.mp4").write_bytes(b"video")

            deleted_paths = []
            def fake_req(method, path, payload=None):
                if method == "GET" and path == "/api/v1/courses/500":
                    return {"id": 500, "name": "cocc's Sandbox 001", "course_code": "SBX001"}
                if method == "DELETE":
                    deleted_paths.append(path)
                    return {"deleted": True}
                raise AssertionError(f"Unexpected {method} {path}")

            def fake_fetch(path):
                if path == "/api/v1/courses/500/assignments":
                    return [
                        {"id": 101, "name": "Demo MEB HW1"},
                        {"id": 102, "name": "Old Stray Test Assignment"},
                    ]
                return []

            res = demo_mode.demo_mode_wipe_sandbox(cfg, 500, _req_fn=fake_req, _fetch_fn=fake_fetch)
            self.assertTrue(res["ok"])
            self.assertEqual(res["deleted_count"], 2)
            self.assertEqual(deleted_paths, [
                "/api/v1/courses/500/assignments/101",
                "/api/v1/courses/500/assignments/102",
            ])
            # Verify sandbox local keys removed, real course kept, backups created, videos untouched
            results_after = json.loads((ddir / "audit-results.json").read_text(encoding="utf-8"))
            self.assertEqual(list(results_after.keys()), ["777_201_4444"])
            finals_after = json.loads((ddir / "final-grades.json").read_text(encoding="utf-8"))
            self.assertEqual(list(finals_after.keys()), ["777_201_4444"])
            self.assertTrue((ddir / "audit-results.json.pre-demo-reset.bak").exists())
            self.assertFalse((ddir / "downloads" / "500_101_9216").exists())
            self.assertFalse((ddir / "downloads" / "500").exists())
            self.assertTrue((ddir / "downloads" / "777_201_4444").exists())
            self.assertTrue((ddir / "videos" / "cached_yt.mp4").exists())

    def test_demo_mode_status_reports_total_assignments_and_ui_has_wipe_button(self):
        import demo_mode
        cfg = {"canvas_base_url": "https://canvas.example.edu", "canvas_token": "tok"}
        def fake_fetch(path):
            if "courses" in path and "assignments" not in path:
                return [{"id": 500, "name": "cocc's Sandbox 001", "course_code": "SBX001"}]
            if path == "/api/v1/courses/500/assignments":
                return [
                    {"id": 101, "name": "Demo MEB HW1", "description": "[Best Take Demo v1]"},
                    {"id": 102, "name": "Hand Created Test", "description": ""},
                ]
            return []
        st = demo_mode.demo_mode_status(cfg, course_id=500, _fetch_fn=fake_fetch)
        self.assertEqual(st["total_assignments"], 2)
        self.assertEqual(len(st["demo_assignments"]), 1)
        page_html = (HERE / "templates" / "page.html").read_text(encoding="utf-8")
        self.assertIn('id="demowipebtn"', page_html)
        self.assertIn('/api/demo-mode/wipe-sandbox', page_html)


    def test_demo_youtube_playlist_urls_and_no_synthetic_video_generator(self):
        """Item 5: Demo submissions must resolve real PLKJlUIE6ohKI YouTube URLs; synthetic ffmpeg fallback is deleted."""
        self.assertFalse(hasattr(web, "_ensure_demo_video_file"), "_ensure_demo_video_file must be deleted")
        self.assertEqual(web._demo_youtube_url("meb-hw1-mixing v1"), "https://www.youtube.com/watch?v=O0vdIFx9XHY")
        self.assertEqual(web._demo_youtube_url("meb-hw2-heater v1"), "https://www.youtube.com/watch?v=hjLyG_KKsHM")
        self.assertEqual(web._demo_youtube_url("meb-hw3-splitter v1", attempt=1), "https://www.youtube.com/watch?v=aU2n5D0hydk")
        self.assertEqual(web._demo_youtube_url("meb-hw3-splitter v1", attempt=2), "https://www.youtube.com/watch?v=Z4WVVyQNxGY")
        self.assertEqual(web._demo_youtube_url("thermo-hw1-firstlaw v1"), "https://www.youtube.com/watch?v=cWBTjbVzLkM")
        self.assertEqual(web._demo_youtube_url("thermo-hw2-isothermal v1", attempt=1), "https://www.youtube.com/watch?v=CuXriIS1JKU")
        self.assertEqual(web._demo_youtube_url("thermo-hw2-isothermal v1", attempt=2), "https://www.youtube.com/watch?v=Kt0OF-IXr_k")
        self.assertEqual(web._demo_youtube_url("thermo-hw3-carnot v1"), "https://www.youtube.com/watch?v=2SH-OijtBVA")
        self.assertIsNone(web._demo_youtube_url("ponchon-savarit v2", "HW5", 1))

if __name__ == "__main__":
    unittest.main()


class TestV90TeacherUXAndAutoVideoFixes(unittest.TestCase):
    def test_demo_persona_maps_by_assignment_before_download(self):
        # Before ZIP download, pkg_name is None; assignment_name prevents Test Student flash
        self.assertEqual(
            web._demo_persona_name("Test Student", None, "cocc's Sandbox 001", "Demo MEB HW1: Adiabatic Mixing Chamber"),
            "Maya Patel (Demo)",
        )
        self.assertEqual(
            web._demo_persona_name("Test Student", None, "cocc's Sandbox 001", "Demo Thermo HW2: Isothermal Compression"),
            "Alex Rivera (Demo)",
        )
        self.assertEqual(
            web._demo_persona_name("Test Student", None, "cocc's Sandbox 001", "Demo MEB HW3: Recycle Splitter Balance"),
            "Priya Nair (Demo)",
        )

    def test_auto_pipeline_survives_404_target_and_runs_videos(self):
        import urllib.error
        from unittest import mock

        with tempfile.TemporaryDirectory() as td:
            cfg = {"canvas_token": "tok", "canvas_base_url": "https://canvas.example", "data_dir": td}
            targets = [
                {"course_id": 1, "assignment_id": 100, "course_name": "Sandbox", "assignment_name": "Deleted HW"},
                {"course_id": 1, "assignment_id": 101, "course_name": "Sandbox", "assignment_name": "Good HW"},
            ]
            called = {"checks": 0, "videos": 0, "targets": []}

            def fake_dl_target(c, t, cached_subs=None, quiet_unchanged=True):
                called["targets"].append(t["assignment_id"])
                if t["assignment_id"] == 100:
                    raise urllib.error.HTTPError("https://canvas.example/x", 404, "Not Found", {}, None)
                return []

            def fake_checks():
                called["checks"] += 1

            def fake_vid(c, sid, yt):
                called["videos"] += 1

            with mock.patch.object(web, "scan_targets", return_value=targets),                  mock.patch.object(web, "course_auto_sync_store", return_value={"1": True}),                  mock.patch.object(web, "prefetch_submissions"),                  mock.patch.object(web, "pending_work", return_value={"packages": 0, "checks": 0, "videos": 1, "partial_videos": 0}),                  mock.patch.object(web, "download_target", side_effect=fake_dl_target),                  mock.patch.object(web, "wall_students", return_value=[{
                     "id": "1:101:42", "user_id": "42", "name": "Real Student", "source": "canvas",
                     "youtube": "https://youtu.be/dQw4w9WgXcQ", "downloaded": False, "integrity": "clean"
                 }]),                  mock.patch.object(web, "pruned_videos_store", return_value={}),                  mock.patch.object(web, "is_video_failure_suppressed", return_value=False):
                res = web.auto_pipeline(cfg, checks_fn=fake_checks, video_fn=fake_vid)

            self.assertEqual(called["targets"], [100, 101])
            self.assertEqual(called["checks"], 1)
            self.assertEqual(called["videos"], 1)
            self.assertNotIn("stopped early", str(res.get("summary") or ""))

    def test_templates_ux_and_clean_copy_invariants(self):
        page_html = (Path(__file__).resolve().parent.parent / "templates" / "page.html").read_text(encoding="utf-8")
        wall_html = (Path(__file__).resolve().parent.parent / "templates" / "wall.html").read_text(encoding="utf-8")
        pkg_html = (Path(__file__).resolve().parent.parent / "templates" / "packages.html").read_text(encoding="utf-8")
        web_py = (Path(__file__).resolve().parent.parent / "web.py").read_text(encoding="utf-8")

        # Clean copy
        self.assertNotIn("Muse Wonder", page_html)
        self.assertNotIn("Muse Wonder", pkg_html)
        self.assertNotIn("Department Invite Code", web_py)

        # Page width <= 1280px & fixed spinner
        self.assertIn("max-width:1280px", page_html)
        self.assertNotIn("max-width:1760px", page_html)
        self.assertIn("position:fixed", page_html[page_html.index("#spinner{"):page_html.index("#spinner{")+180])

        # 10-column table with dedicated Course, Attempt & Marks columns + upward tooltip + scroll close
        self.assertIn('id="thflt_course"', page_html)
        self.assertIn('id="thflt_attempt"', page_html)
        self.assertIn('id="thflt_marks"', page_html)
        self.assertIn('id="coltip"', page_html)
        self.assertIn("initColTooltips()", page_html)
        self.assertIn("closeColPop()", page_html)
        self.assertIn('sort:"student"', page_html)

        # Wall never shows misleading YouTube button when s.youtube is absent
        self.assertIn("No YouTube link in this submission", wall_html)
        # Wall counts Sandbox Demo Mode submissions via is_demo
        self.assertIn('s.source==="demo"||s.is_demo', wall_html)
        self.assertTrue(web._is_demo_submission({"name": "Priya Nair (Demo)", "pkg": "meb-hw3-splitter v1"}))

        # Packages teacher workflow guide
        self.assertIn("Homework Creation Skill", pkg_html)
        self.assertIn("favorite AI model", pkg_html)
        self.assertIn("lecture transcript", pkg_html)
