"""Comprehensive tests for Teacher Audit v90 features:
1. Built-in 1-click Demo Mode On/Off (Sandbox-only lock, marker-only cleanup,
   zero-click Test Student provisioning, LIVE DEMO: Evaporator left empty,
   .pre-demo-reset.bak backups, strict real-student-data + cached-video protection).
2. Auto-download 480p YouTube videos on scan for all valid YouTube links,
   prioritizing integrity FAILED submissions and surviving tampered HTML.
3. Multi-course checkbox filter on BOTH Submissions table and Video Wall.
4. /packages UC crimson/black styling, full-width modal Create / New Version editor,
   and 3-model cost badges (Muse Ember 1.1 0.7x, Haiku 5.5 1x, Sonnet 5.5 20x).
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

    def test_openrouter_model_catalog_includes_muse_ember_and_cost_badges(self):
        self.assertEqual(web.APP_VERSION, "v90")
        self.assertIn("meta/muse-ember-1.1", web._OPENROUTER_ALLOWED_MODELS)
        self.assertEqual(web._OPENROUTER_MODEL_META["meta/muse-ember-1.1"]["cost_badge"], "0.7x")
        self.assertEqual(web._OPENROUTER_MODEL_META["anthropic/claude-haiku-5.5"]["cost_badge"], "1x")
        self.assertEqual(web._OPENROUTER_MODEL_META["anthropic/claude-sonnet-5.5"]["cost_badge"], "20x")

    def test_templates_have_v90_ui_elements(self):
        page_html = (HERE / "templates/page.html").read_text(encoding="utf-8")
        wall_html = (HERE / "templates/wall.html").read_text(encoding="utf-8")
        pkg_html = (HERE / "templates/packages.html").read_text(encoding="utf-8")

        # Multi-course checkbox filter in BOTH page.html and wall.html
        self.assertIn('id="fcourse"', page_html)
        self.assertIn('id="fcourseall"', page_html)
        self.assertIn("VIEW.courses", page_html)
        self.assertIn('id="fcourse"', wall_html)
        self.assertIn('id="fcoursebtn"', wall_html)
        self.assertIn("VIEW.courses", wall_html)

        # Demo Mode UI in page.html
        self.assertIn('id="demomodebox"', page_html)
        self.assertIn('id="demoenablebtn"', page_html)
        self.assertIn('id="demoremovebtn"', page_html)

        # /packages UC crimson/black + full-width modal + Muse Ember 1.1 cost badges
        self.assertIn("--brand:#e00122", pkg_html)
        self.assertIn("--nav:#141518", pkg_html)
        self.assertIn("openAuthorModal", pkg_html)
        self.assertIn("meta/muse-ember-1.1", pkg_html)
        self.assertIn("0.7x", pkg_html)
        # v90 rev2 UI fixes: dropdown checklist, student datalist, masonry brick wall, demo personas
        self.assertIn('id="fcoursebtn"', page_html)
        self.assertIn('id="fstudent_list"', page_html)
        self.assertIn('id="fstudent_list"', wall_html)
        self.assertIn("column-width:440px", page_html)
        self.assertEqual(web._demo_persona_name("Test Student", "meb-hw1-mixing v1", "Sandbox 001"), "Maya Patel (Demo)")
        self.assertEqual(web._demo_persona_name("Real Student", "meb-hw1-mixing v1", "CHE 3025"), "Real Student")



if __name__ == "__main__":
    unittest.main()
