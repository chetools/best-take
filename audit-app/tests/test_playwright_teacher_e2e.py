"""Real-browser Playwright E2E Teacher-Perspective Audit for Teacher Audit v90.

Runs a live local Mock Canvas HTTP server + live Teacher Audit HTTP server
and drives headless Chromium across Dashboard (/), Video Wall (/wall), and
Packages (/packages) to verify every teacher-reported UX and functional fix.

Run on nvidia4060 (or any host with playwright + chromium installed):
    pytest -q audit-app/tests/test_playwright_teacher_e2e.py
"""
from __future__ import annotations

import http.server
import json
import os
import shutil
import socketserver
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from urllib.parse import urlparse

APP_DIR = Path(__file__).resolve().parent.parent
if str(APP_DIR) not in sys.path:
    sys.path.insert(0, str(APP_DIR))

try:
    from playwright.sync_api import sync_playwright
    HAS_PLAYWRIGHT = True
except Exception:
    HAS_PLAYWRIGHT = False

import audit  # noqa: E402
import web  # noqa: E402
import server  # noqa: E402


def _dom_click(locator):
    """Deterministic DOM click (no rAF-based actionability wait)."""
    locator.evaluate("el => el.click()")


def _wait(page, expr, timeout=10000):
    """wait_for_function with timer polling, never rAF polling."""
    page.wait_for_function(expr, polling=100, timeout=timeout)


class _MockCanvasState:
    def __init__(self, demo_zips_dir: Path):
        self.demo_zips_dir = demo_zips_dir
        self.manifest = json.loads((demo_zips_dir / "manifest.json").read_text(encoding="utf-8"))
        self.courses = [
            {"id": 9001, "name": "cocc's Sandbox 001", "course_code": "SANDBOX-001",
             "workflow_state": "unpublished", "enrollments": [{"type": "teacher"}]},
            {"id": 9002, "name": "CHE 3025 Separations", "course_code": "CHE-3025",
             "workflow_state": "available", "enrollments": [{"type": "teacher"}]},
        ]
        self.assignments = {
            9001: [
                {"id": 5000, "name": "Stale Deleted Assignment (404 Test)", "published": True, "points_possible": 10},
            ],
            9002: [],
        }
        self.submissions = {}
        # Populate 6 demo assignments (using latest takes for Priya/Alex) with Test Student
        demo_files = [
            (5001, "Demo MEB HW1: Adiabatic Mixing Chamber", "01-MEB-HW1-Maya-A-Classroom.zip"),
            (5002, "Demo MEB HW2: Feed Heater Energy Balance", "02-MEB-HW2-Devon-Bplus-DormErase.zip"),
            (5003, "Demo MEB HW3: Recycle Splitter Balance", "04-MEB-HW3-Priya-Take2-A-StudyRoom.zip"),
            (5004, "Demo Thermo HW1: First Law Open System", "05-Thermo-HW1-Maya-A-Classroom.zip"),
            (5005, "Demo Thermo HW2: Isothermal Compression", "07-Thermo-HW2-Alex-Trimmed-BestTake.zip"),
            (5006, "Demo Thermo HW3: Carnot Heat Engine", "08-Thermo-HW3-Devon-Bplus-Dorm.zip"),
        ]
        for aid, aname, fname in demo_files:
            self.assignments[9001].append({
                "id": aid, "name": aname, "published": True, "points_possible": 10,
                "description": "<p>[Best Take Demo v1]</p>",
            })
            self.submissions[(9001, aid)] = [{
                "user_id": 4642940,
                "user": {"id": 4642940, "name": "Test Student"},
                "workflow_state": "submitted",
                "attempt": 2 if aid in (5003, 5005) else 1,
                "submitted_at": "2026-12-21T12:52:00Z",
                "attachments": [{
                    "id": aid * 10,
                    "filename": fname,
                    "url": f"__BASE__/files/{fname}",
                    "size": (demo_zips_dir / fname).stat().st_size,
                }],
            }]


def _start_mock_canvas(state: _MockCanvasState):
    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            pass

        def _json(self, code, obj):
            raw = json.dumps(obj).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self):
            p = urlparse(self.path).path
            base = f"http://127.0.0.1:{self.server.server_address[1]}"
            if p == "/api/v1/users/self":
                return self._json(200, {"id": 101, "name": "Prof. Test"})
            if p == "/api/v1/courses":
                return self._json(200, state.courses)
            if p.startswith("/api/v1/courses/") and p.endswith("/assignments"):
                cid = int(p.split("/")[4])
                return self._json(200, state.assignments.get(cid, []))
            if "/assignments/" in p and p.endswith("/submissions"):
                parts = p.split("/")
                cid, aid = int(parts[4]), int(parts[6])
                if aid == 5000:
                    return self._json(404, {"errors": [{"message": "The specified resource does not exist."}]})
                subs = json.loads(json.dumps(state.submissions.get((cid, aid), [])).replace("__BASE__", base))
                return self._json(200, subs)
            if p.startswith("/api/v1/courses/") and p.endswith("/users"):
                return self._json(200, [{"id": 4642940, "name": "Test Student", "email": "test@demo.example"}])
            if p.startswith("/files/"):
                fname = p.split("/files/", 1)[1]
                fp = state.demo_zips_dir / fname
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
    srv.allow_reuse_address = True
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    return srv, f"http://127.0.0.1:{srv.server_address[1]}"


@unittest.skipUnless(HAS_PLAYWRIGHT, "playwright not installed in this environment")
class TestPlaywrightTeacherE2E(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = Path(tempfile.mkdtemp(prefix="ta_pw_e2e_"))
        cls.demo_zips = APP_DIR / "demo-zips"
        cls.canvas_state = _MockCanvasState(cls.demo_zips)
        cls.canvas_srv, cls.canvas_url = _start_mock_canvas(cls.canvas_state)

        cls.cfg_path = cls.tmp / "config.json"
        cls.data_dir = cls.tmp / "data"
        cls.data_dir.mkdir(parents=True, exist_ok=True)
        cls.cfg = {
            "canvas_base_url": cls.canvas_url,
            "canvas_token": "mock-token-12345",
            "worker_base_url": "https://hw-grading.example.invalid",
            "data_dir": str(cls.data_dir),
            "courses_auto": True,
            "course_ids": [9001, 9002],
        }
        cls.cfg_path.write_text(json.dumps(cls.cfg), encoding="utf-8")

        cls._orig_cfg_path = web.CONFIG_PATH
        web.CONFIG_PATH = cls.cfg_path
        web.invalidate_scan_cache()

        # Seed a time mark on Maya's submission so the dedicated Marks column is exercised
        web.add_mark_entry(cls.cfg, "9001_5001_4642940", name="Maya Patel (Demo)", email="test@demo.example", t=12.5, note="Clear mass balance setup")

        # Run auto_pipeline ONCE before opening browser with offline video_fn mock:
        # verifies 404 resilience + real BestTake Demo YouTube playlist URLs (PLKJlUIE6ohKI)
        cls.downloaded_youtube_urls = []
        def _mock_video_fn(cfg, unit_id, yt_url):
            cls.downloaded_youtube_urls.append((unit_id, yt_url))
            dst = web.youtube_video_path(cfg, unit_id)
            dst.parent.mkdir(parents=True, exist_ok=True)
            ff = shutil.which("ffmpeg")
            if ff:
                import subprocess
                subprocess.run(
                    [ff, "-y", "-hide_banner", "-loglevel", "error",
                     "-f", "lavfi", "-i", "color=c=0x1e293b:s=320x180:r=5:d=2",
                     "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", str(dst)],
                    capture_output=True, timeout=15,
                )
            else:
                dst.write_bytes(b"\x00" * 2048)
            vid = web.audit.youtube_video_id(yt_url)
            if vid:
                web._record_video_source(cfg, dst, vid)
            return dst
        cls.auto_res = web.auto_pipeline(cls.cfg, video_fn=_mock_video_fn)

        cls.app_srv = server.QuietServer(("127.0.0.1", 0), server.Handler)
        cls.app_url = f"http://127.0.0.1:{cls.app_srv.server_address[1]}"
        cls.app_thread = threading.Thread(target=cls.app_srv.serve_forever, daemon=True)
        cls.app_thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.app_srv.shutdown()
        cls.app_srv.server_close()
        cls.canvas_srv.shutdown()
        cls.canvas_srv.server_close()
        web.CONFIG_PATH = cls._orig_cfg_path
        web.invalidate_scan_cache()
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def test_full_teacher_journey_e2e(self):
        console_errors = []
        page_errors = []
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            ctx = browser.new_context(viewport={"width": 1920, "height": 1080})
            page = ctx.new_page()
            page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
            page.on("pageerror", lambda e: page_errors.append(str(e)))

            # 1. Dashboard (/) layout, width, zero-Test-Student, 10-column Excel UX
            page.goto(f"{self.app_url}/", wait_until="networkidle")
            _wait(page, "() => document.querySelector('#subs tr')")

            # Width constraint <= 1280px (no ultra-wide stretch) and no horizontal overflow
            dims = page.evaluate("""() => {
                const m = document.querySelector('main');
                const sp = getComputedStyle(document.getElementById('spinner'));
                return {
                    mainW: m.getBoundingClientRect().width,
                    overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
                    spinnerPos: sp.position,
                };
            }""")
            self.assertLessEqual(dims["mainW"], 1285, f"main too wide: {dims['mainW']}")
            self.assertFalse(dims["overflowX"], "unexpected horizontal overflow on dashboard")
            self.assertEqual(dims["spinnerPos"], "fixed", "spinner must be position:fixed to avoid flicker")

            # Verify zero "Test Student" leak in table
            body_txt = page.locator("#subs").inner_text()
            self.assertNotIn("Test Student", body_txt)
            self.assertIn("Alex Rivera (Demo)", body_txt)
            self.assertIn("Maya Patel (Demo)", body_txt)
            self.assertIn("Devon Brooks (Demo)", body_txt)
            self.assertIn("Priya Nair (Demo)", body_txt)

            # Verify 10 columns including dedicated Course, Attempt and Marks columns
            headers = [th.inner_text().strip() for th in page.locator("#substbl thead th").all()]
            self.assertEqual(len(headers), 10, f"Expected 10 columns, got {headers}")
            self.assertIn("Student", headers[1])
            self.assertIn("Course", headers[2])
            self.assertIn("Submission", headers[3])
            self.assertIn("Attempt", headers[4])
            self.assertIn("Checks", headers[5])
            self.assertIn("Grade", headers[6])
            self.assertIn("Marks", headers[7])
            self.assertIn("Examined", headers[8])
            self.assertIn("Warnings", headers[9])
            # P20: no top filter row / Latest-attempt dropdown / pills;
            # count + Reset ride in the single-row actions toolbar.
            self.assertEqual(page.locator("#fltbar").count(), 0)
            self.assertEqual(page.locator("#fattempts").count(), 0)
            self.assertEqual(page.locator("#fltchips").count(), 0)
            self.assertEqual(page.locator("#selbar2 #fcount").count(), 1)
            self.assertEqual(page.locator("#selbar2 #freset").count(), 1)
            self.assertEqual(page.locator("#selbar2 #marksmenubtn").count(), 1)

            # Verify default sort is Student A -> Z
            names_order = [a.inner_text().strip() for a in page.locator("#subs a.stuname").all()]
            self.assertEqual(names_order, sorted(names_order, key=str.lower))

            # Verify Marks column shows Maya's mark pill
            marks_pills = page.locator("#subs td:nth-child(8) a.mark-pill")
            self.assertGreaterEqual(marks_pills.count(), 1, "Marks column should show seeded mark pill")

            # Verify Excel Course popover opens, has search & checkboxes, and CLOSES on scroll (never floats!)
            _dom_click(page.locator("#thflt_course"))
            _wait(page, "() => !document.getElementById('colpop').hidden", timeout=3000)
            self.assertTrue(page.locator("#cp_crs_q").is_visible())
            page.evaluate("document.body.style.minHeight = (window.innerHeight + 600) + 'px'; window.scrollTo(0, 320); window.dispatchEvent(new Event('scroll'));")
            page.mouse.wheel(0, 320)
            page.wait_for_timeout(200)
            self.assertTrue(page.locator("#colpop").is_hidden(), "#colpop must close on scroll instead of floating")
            page.evaluate("window.scrollTo(0, 0); document.body.style.minHeight = '';")

            # Verify Excel Student popover search + checkbox filtering
            _dom_click(page.locator("#thflt_student"))
            _wait(page, "() => !document.getElementById('colpop').hidden", timeout=3000)
            page.fill("#cp_stu_q", "Maya")
            page.wait_for_timeout(100)
            self.assertEqual(page.locator("#subs a.stuname").count(), 2)
            _dom_click(page.locator("#cp_clr"))
            page.wait_for_timeout(100)
            self.assertEqual(page.locator("#subs a.stuname").count(), 6)

            # Verify 500ms-delay hover tooltip opens UPWARD (above header, never covering rows below)
            grade_th = page.locator("#substbl thead th").nth(6)
            grade_th.evaluate("el => el.scrollIntoView({block: 'center'})")
            page.wait_for_timeout(200)
            th_box = grade_th.bounding_box()
            page.mouse.move(th_box["x"] + th_box["width"] / 2, th_box["y"] + th_box["height"] / 2)
            page.wait_for_timeout(150)
            self.assertTrue(page.locator("#coltip").is_hidden(), "Tooltip should wait 500ms before appearing")
            _wait(page, "() => !document.getElementById('coltip').hidden", timeout=3000)
            self.assertTrue(page.locator("#coltip").is_visible(), "Tooltip should appear after 500ms hover")
            tip_box = page.locator("#coltip").bounding_box()
            self.assertLessEqual(
                tip_box["y"] + tip_box["height"], th_box["y"] + 4,
                f"Tooltip must open ABOVE header (tip bottom={tip_box['y']+tip_box['height']}, th top={th_box['y']})"
            )
            page.mouse.move(5, 5)
            _wait(page, "() => document.getElementById('coltip').hidden", timeout=3000)
            self.assertTrue(page.locator("#coltip").is_hidden())

            # Verify fixed 3-column Demo Mode button placement (all 3 buttons share the same y row)
            demo_btns = page.locator("#demobtns button")
            self.assertEqual(demo_btns.count(), 3)
            ys = [round(demo_btns.nth(i).bounding_box()["y"]) for i in range(3)]
            self.assertLessEqual(max(ys) - min(ys), 2, f"Demo Mode buttons must stay on one fixed row, got ys={ys}")

            # Verify column-header Group by Course checkbox + Invert selection in popover + Invert ticks in #selbar2
            _dom_click(page.locator("#thflt_course"))
            _wait(page, "() => !document.getElementById('colpop').hidden", timeout=3000)
            _dom_click(page.locator('#colpop .cp-grp[data-grp="course"]'))
            page.wait_for_timeout(100)
            self.assertGreaterEqual(page.locator("#subs tr.grouprow").count(), 1, "Group by course should render group headers")
            # No removable pill: grouping shows on the header badge
            # and the Course filter button carries the active state.
            self.assertEqual(page.locator("#fltchips").count(), 0)
            self.assertTrue(page.locator("#thgrp_course").is_visible())
            self.assertIn("active", page.locator("#thflt_course").get_attribute("class") or "")
            _dom_click(page.locator("#cp_crs_inv"))
            page.wait_for_timeout(100)
            _dom_click(page.locator("#cp_clr"))
            page.wait_for_timeout(100)
            self.assertEqual(page.locator("#subs tr.grouprow").count(), 0)

            # P20 Course popover: one-click Clear / All courses at the top
            _dom_click(page.locator("#thflt_course"))
            _wait(page, "() => !document.getElementById('colpop').hidden", timeout=3000)
            self.assertTrue(page.locator("#cp_crs_clearall").is_visible())
            self.assertLess(page.locator("#cp_crs_clearall").bounding_box()["y"],
                            page.locator("#cp_crs_q").bounding_box()["y"])
            _dom_click(page.locator("#colpop .cp-course").first)
            page.wait_for_timeout(100)
            self.assertIn("active", page.locator("#thflt_course").get_attribute("class") or "")
            _dom_click(page.locator("#cp_crs_clearall"))
            page.wait_for_timeout(100)
            self.assertEqual(page.locator("#colpop .cp-course:checked").count(), 0)
            self.assertNotIn("active", page.locator("#thflt_course").get_attribute("class") or "")
            _dom_click(page.locator("#cp_done"))

            # P20 Attempt popover: Latest only default (quiet header),
            # ticking a number switches it off, re-enabling clears ticks
            self.assertNotIn("active", page.locator("#thflt_attempt").get_attribute("class") or "")
            _dom_click(page.locator("#thflt_attempt"))
            _wait(page, "() => !document.getElementById('colpop').hidden", timeout=3000)
            self.assertTrue(page.locator("#cp_att_latest").is_checked())
            self.assertGreaterEqual(page.locator("#colpop .cp-att").count(), 1)
            _dom_click(page.locator("#colpop .cp-att").first)
            page.wait_for_timeout(500)
            self.assertFalse(page.locator("#cp_att_latest").is_checked())
            self.assertIn("active", page.locator("#thflt_attempt").get_attribute("class") or "")
            _dom_click(page.locator("#cp_att_latest"))
            page.wait_for_timeout(100)
            self.assertTrue(page.locator("#cp_att_latest").is_checked())
            self.assertEqual(page.locator("#colpop .cp-att:checked").count(), 0)
            self.assertNotIn("active", page.locator("#thflt_attempt").get_attribute("class") or "")
            _dom_click(page.locator("#cp_done"))
            page.wait_for_timeout(100)

            # Verify Invert ticks flips row checkboxes
            _dom_click(page.locator("#subs .selbox").first)
            page.wait_for_timeout(50)
            self.assertIn("1 student(s) ticked", page.locator("#selcount").inner_text())
            _dom_click(page.locator("#marksmenubtn"))
            self.assertTrue(page.locator("#marksmenu").is_visible())
            self.assertEqual(page.locator("#marksmenubtn").get_attribute("aria-expanded"), "true")
            _dom_click(page.locator("#selinvert"))
            page.wait_for_timeout(50)
            self.assertTrue(page.locator("#marksmenu").is_hidden())
            self.assertEqual(page.locator("#marksmenubtn").get_attribute("aria-expanded"), "false")
            self.assertIn("5 student(s) ticked", page.locator("#selcount").inner_text())
            _dom_click(page.locator("#marksmenubtn"))
            self.assertTrue(page.locator("#marksmenu").is_visible())
            _dom_click(page.locator("#selclear"))

            # Verify clicking a Marks pill opens /wall?focus=...&open=marks with marks visible AND Time marks expanded
            marks_pills = page.locator("#subs td:nth-child(8) a.mark-pill")
            self.assertIn("open=marks", marks_pills.first.get_attribute("href") or "")
            _dom_click(marks_pills.first)
            _wait(page, "() => { const z = document.getElementById('zoom'); return z && !z.hidden && z.getBoundingClientRect().height > 0; }")
            _wait(page, "() => { const m = document.querySelector('#zoominfo .panel[data-panel=\"marks\"]'); return m && m.getAttribute('data-state') === 'normal'; }", timeout=3000)
            self.assertEqual(
                page.locator('#zoominfo .panel[data-panel="marks"]').get_attribute("data-state"),
                "normal",
                "Clicking marks pill must auto-expand Time marks panel"
            )
            zmarks_txt = page.locator("#zmarks").inner_text()
            self.assertNotIn("No marks yet for this student.", zmarks_txt, "Seeded marks must render on /wall focus deep link")

            # Return to dashboard to check clean UI copy
            page.goto(f"{self.app_url}/", wait_until="networkidle")
            _wait(page, "() => document.querySelector('#subs tr')")

            # Verify clean UI copy on dashboard (no Muse Wonder, no Department Invite Code)
            dash_text = page.locator("body").inner_text()
            self.assertNotIn("Muse Wonder", dash_text)
            self.assertNotIn("Department Invite Code", dash_text)

            # 2. Video Wall (/wall): verify all 6 demo cards resolve real PLKJlUIE6ohKI YouTube URLs
            expected_yt = {
                "https://www.youtube.com/watch?v=O0vdIFx9XHY",
                "https://www.youtube.com/watch?v=hjLyG_KKsHM",
                "https://www.youtube.com/watch?v=Z4WVVyQNxGY",
                "https://www.youtube.com/watch?v=cWBTjbVzLkM",
                "https://www.youtube.com/watch?v=Kt0OF-IXr_k",
                "https://www.youtube.com/watch?v=2SH-OijtBVA",
            }
            got_yt = {u for _, u in self.downloaded_youtube_urls}
            self.assertEqual(got_yt, expected_yt, f"Demo cards must queue real playlist URLs: {got_yt}")
            page.goto(f"{self.app_url}/wall", wait_until="networkidle")
            _wait(page, "() => document.querySelector('#grid .tile')")
            wall_text = page.locator("#grid").inner_text()
            self.assertNotIn("YouTube take not downloaded yet", wall_text)
            self.assertNotIn("Download at medium resolution (480p)", wall_text)
            if shutil.which("ffmpeg"):
                self.assertEqual(page.locator("#grid .tile video").count(), 6, "All 6 demo cards should have <video>")
                page.evaluate("() => { const s = document.getElementById('scrub'); s.value = 500; s.dispatchEvent(new Event('input')); }")
                _wait(page, "() => document.querySelectorAll('#grid .scrub-film.on').length > 0", timeout=3000)
                self.assertGreater(page.locator("#grid .scrub-film.on").count(), 0, "Scrub drag must show filmstrip preview")
                page.evaluate("() => { const s = document.getElementById('scrub'); s.dispatchEvent(new Event('change')); }")
                _wait(page, "() => document.querySelectorAll('#grid .scrub-film.on').length === 0", timeout=3000)
                self.assertEqual(page.locator("#grid .scrub-film.on").count(), 0, "Scrub release must hide filmstrip preview")

            # 3. Packages page (/packages): verify teacher workflow clarity
            page.goto(f"{self.app_url}/packages", wait_until="networkidle")
            _dom_click(page.locator("#authorDrawer > summary"))
            _wait(page, "() => document.getElementById('pkgWorkflowGuide')", timeout=3000)
            guide_text = page.locator("#pkgWorkflowGuide").inner_text()
            self.assertIn("Homework Creation Skill", guide_text)
            self.assertIn("favorite AI model", guide_text)
            self.assertIn("lecture transcript", guide_text)
            self.assertIn("Run 3-case trial", guide_text)
            self.assertNotIn("Muse Wonder", page.locator("body").inner_text())

            browser.close()

        self.assertEqual(page_errors, [], f"Uncaught page errors: {page_errors}")
        # Filter out expected worker unreachable console noise if offline
        real_console_errs = [e for e in console_errors if "hw-grading.example.invalid" not in e and "Failed to load resource" not in e]
        self.assertEqual(real_console_errs, [], f"Console errors: {real_console_errs}")


if __name__ == "__main__":
    unittest.main()
