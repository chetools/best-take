"""Targeted tests for BT-4 turn 05 Slice B: simplified 3-action
Dashboard + Advanced drawer, badge remediation popovers, non-ZIP
Canvas upload warnings, permanent vs 429 YouTube classification.
Run: python3 -m pytest tests/test_web_dashboard_slice_b.py
"""
import json
import os
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import web  # noqa: E402


def call(path):
    req = urllib.request.Request(BASE + path, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            raw = resp.read()
            return resp.status, json.loads(raw) if raw[:1] in b"{[" else raw.decode()
    except urllib.error.HTTPError as e:
        raw = e.read()
        return e.code, json.loads(raw) if raw[:1] in b"{[" else raw.decode()


class Helpers(unittest.TestCase):
    def test_dashboard_primary_actions_and_advanced_redownload(self):
        d = web.dashboard_actions()
        self.assertEqual([a["id"] for a in d["primary"]],
                         ["openwall", "checkcanvas", "checkall", "exportcoded"])
        self.assertIn("redownload", d["advanced"])
        self.assertNotIn("filters", d["advanced"])

    def test_page_dashboard_actions_sidebar_and_advanced_drawer(self):
        page = web.PAGE
        adv = page.index('id="advanceddrawer"')
        adv_end = page.index("</details>", page.index('id="rdprogress"'))
        for bid in ("openwall", "checkcanvas", "checkall", "exportcoded"):
            self.assertLess(page.index(f'id="{bid}"'), adv, bid)
        drawer = page[adv:adv_end]
        self.assertIn('id="rddo"', drawer)
        # P20: the top filter row is gone; count/reset sit in
        # the single-row actions toolbar below the drawer.
        self.assertNotIn('id="fltbar"', page)
        self.assertNotIn('id="fattempts"', page)
        self.assertNotIn('id="fltchips"', page)
        self.assertGreater(page.index('id="selbar2"'), adv_end)
        self.assertIn('id="thflt_attempt"', page)
        self.assertIn("badgepop", page)
        self.assertIn("/api/badge-help?key=", page)

    def test_badge_remediation_plain_english(self):
        for key in ("package_failed", "signature_failed", "check_failed",
                    "youtube_rate_limited", "youtube_permanent",
                    "non_zip_upload", "package_mismatch"):
            item = web.badge_remediation(key)
            self.assertIsNotNone(item, key)
            self.assertTrue(item["explanation"], key)
            self.assertTrue(item["remediation"], key)
        self.assertIsNone(web.badge_remediation("nope"))
        with self.assertRaises(ValueError):
            web.badge_help_payload("nope")

    def test_non_zip_warning(self):
        w = web.non_zip_upload_warning(
            [{"filename": "essay.docx"}, {"filename": "video.mp4"}])
        self.assertIsNotNone(w)
        self.assertEqual(w["key"], "non_zip_upload")
        self.assertIn("essay.docx", w["warning"])
        self.assertIn("ZIP", w["warning"])
        self.assertIsNone(web.non_zip_upload_warning(
            [{"filename": "submission.zip"}]))
        self.assertIsNone(web.non_zip_upload_warning([]))
        self.assertIsNone(web.non_zip_upload_warning(None))

    def test_youtube_429_is_rate_limited_retryable(self):
        c = web.classify_youtube_error("HTTP Error 429: Too Many Requests")
        self.assertEqual(c["kind"], "rate_limited")
        self.assertTrue(c["retryable"])

    def test_youtube_permanent_not_retryable(self):
        for msg in ("Video unavailable", "This is a private video",
                    "HTTP Error 404: Not Found",
                    "This video has been removed by the uploader"):
            c = web.classify_youtube_error(msg)
            self.assertEqual(c["kind"], "permanent", msg)
            self.assertFalse(c["retryable"], msg)

    def test_youtube_transient_and_unknown(self):
        c = web.classify_youtube_error("Connection timed out")
        self.assertEqual(c["kind"], "transient")
        self.assertTrue(c["retryable"])
        c = web.classify_youtube_error("something odd happened")
        self.assertEqual(c["kind"], "unknown")
        self.assertFalse(c["retryable"])


class Endpoints(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        global BASE
        cls._tmp = tempfile.TemporaryDirectory()
        tmp = Path(cls._tmp.name)
        cls._old = web.CONFIG_PATH
        web.CONFIG_PATH = tmp / "config.json"
        web.CONFIG_PATH.write_text(json.dumps({
            "canvas_base_url": "https://uc.instructure.com",
            "canvas_token": "", "data_dir": str(tmp / "data")}),
            encoding="utf-8")
        cls._srv = ThreadingHTTPServer(("127.0.0.1", 0), web.Handler)
        BASE = f"http://127.0.0.1:{cls._srv.server_address[1]}"
        threading.Thread(target=cls._srv.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls._srv.shutdown()
        web.CONFIG_PATH = cls._old
        cls._tmp.cleanup()

    def test_badge_help_endpoint(self):
        status, body = call("/api/badge-help?key=package_failed")
        self.assertEqual(status, 200)
        self.assertIn("Redownload", body["remediation"])
        status, body = call("/api/badge-help?key=nope")
        self.assertNotEqual(status, 200)

    def test_dashboard_actions_endpoint(self):
        status, body = call("/api/dashboard-actions")
        self.assertEqual(status, 200)
        self.assertEqual(len(body["primary"]), 4)


if __name__ == "__main__":
    unittest.main()
