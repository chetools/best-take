"""Read-only enforcement tests for Homework Packages in Teacher Audit.

Locked Architecture Decision:
- All homework-package creation, trialing, opening/closing/retiring, and
  lifecycle management live exclusively on Muse Wonder.
- Teacher Audit is strictly read-only for homework packages: it may list
  (GET /admin/packages) and inspect (GET /admin/packages/<pkg>), and must
  expose zero creation/wizard/mutation routes or UI controls.

Run: python3 -m unittest tests/test_package_wizard.py -v
"""
import hashlib
import json
import os
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.parse
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import web  # noqa: E402


SAMPLE_TEXT = "# Prompt package (pkg: hw-demo)\n\nGrade the student explanation."
SAMPLE_SHA = hashlib.sha256(SAMPLE_TEXT.encode("utf-8")).hexdigest()
SAMPLE_REC = {
    "pkg": "hw-demo v1",
    "status": "open",
    "content_sha256": SAMPLE_SHA,
    "trial": {"completeness": 5, "accuracy": 5},
    "jobs": {"total": 4, "done": 4},
    "created_at": "2026-12-01T12:00:00Z",
    "text": SAMPLE_TEXT,
}


class ReadOnlyWorkerStub:
    """Fakes Worker admin API and fails loudly if any non-GET call is made."""

    def __init__(self):
        self.calls = []

    def __call__(self, cfg, method, path, body=None):
        self.calls.append((method, path))
        if method != "GET":
            raise AssertionError(f"Mutation call forbidden in Teacher Audit: {method} {path}")
        if path == "/admin/packages":
            return [{k: v for k, v in SAMPLE_REC.items() if k != "text"}]
        if path.startswith("/admin/packages/"):
            pkg = urllib.parse.unquote(path.split("?")[0][len("/admin/packages/"):])
            if pkg != SAMPLE_REC["pkg"]:
                raise ValueError("not found")
            rec = dict(SAMPLE_REC)
            if "text_length=1" in path:
                rec.pop("text", None)
                rec["text_length"] = len(SAMPLE_TEXT)
            elif "slice=" in path:
                rec["text_total"] = len(SAMPLE_TEXT)
            return rec
        raise AssertionError(f"Unexpected Worker path: {method} {path}")


class TestPackagesReadOnly(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls._tmp = tempfile.TemporaryDirectory()
        tmp = Path(cls._tmp.name)
        cls._old_cfg = web.CONFIG_PATH
        web.CONFIG_PATH = tmp / "config.json"
        web.CONFIG_PATH.write_text(
            json.dumps({
                "canvas_base_url": "https://uc.instructure.com",
                "canvas_token": "",
                "worker_base_url": "https://worker.invalid",
                "grading_admin_token": "test-admin-token",
                "data_dir": str(tmp / "data"),
            }),
            encoding="utf-8",
        )
        cls._fake = ReadOnlyWorkerStub()
        cls._old_worker = web.worker_admin
        web.worker_admin = cls._fake
        cls._srv = ThreadingHTTPServer(("127.0.0.1", 0), web.Handler)
        cls.base = f"http://127.0.0.1:{cls._srv.server_address[1]}"
        threading.Thread(target=cls._srv.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls._srv.shutdown()
        web.worker_admin = cls._old_worker
        web.CONFIG_PATH = cls._old_cfg
        cls._tmp.cleanup()

    def _req(self, method, path, body=None):
        data = json.dumps(body).encode("utf-8") if body is not None else None
        headers = {"Content-Type": "application/json"} if data is not None else {}
        req = urllib.request.Request(self.base + path, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=10) as r:
                raw = r.read()
                return r.status, json.loads(raw) if raw[:1] in b"{[" else raw.decode("utf-8")
        except urllib.error.HTTPError as e:
            raw = e.read()
            return e.code, json.loads(raw) if raw[:1] in b"{[" else raw.decode("utf-8")

    def test_readonly_list_and_inspect_work(self):
        status, pkgs = self._req("GET", "/api/hw-packages")
        self.assertEqual(status, 200)
        self.assertEqual(len(pkgs), 1)
        self.assertEqual(pkgs[0]["pkg"], "hw-demo v1")
        self.assertEqual(pkgs[0]["status"], "open")

        q = urllib.parse.quote("hw-demo v1")
        status, rec = self._req("GET", f"/api/hw-packages/show?pkg={q}")
        self.assertEqual(status, 200)
        self.assertEqual(rec["pkg"], "hw-demo v1")
        self.assertEqual(rec["text"], SAMPLE_TEXT)
        self.assertEqual(rec["content_sha256"], SAMPLE_SHA)
        self.assertTrue(all(m == "GET" for m, _ in self._fake.calls))

    def test_creation_and_mutation_routes_removed(self):
        removed = [
            "/api/hw-packages/wizard/validate",
            "/api/hw-packages/wizard/create",
            "/api/hw-packages/wizard/calibration",
            "/api/hw-packages/wizard/publish",
            "/api/hw-packages/wizard/clone",
            "/api/hw-packages/wizard/reopen",
            "/api/hw-packages/create",
            "/api/hw-packages/status",
        ]
        for route in removed:
            status, _ = self._req("POST", route, {"pkg": "hw-demo v1", "text": SAMPLE_TEXT})
            self.assertIn(status, (404, 405), f"{route} should return 404/405, got {status}")

    def test_no_wizard_or_mutation_functions_on_web_module(self):
        for attr in (
            "WIZARD_STEPS",
            "hw_wizard_validate",
            "hw_wizard_create",
            "hw_wizard_calibration",
            "hw_wizard_publish",
            "hw_wizard_clone",
            "hw_wizard_reopen",
            "hw_package_create",
            "hw_package_status",
        ):
            self.assertFalse(hasattr(web, attr), f"web.{attr} must not exist")

    def test_packages_page_serves_2180_openrouter_ui(self):
        # 2.18.0 contract: /packages serves the full OpenRouter /
        # multi-professor UI (1-click activation, create/revise & trial
        # panel, package list with student links). The retired v70
        # read-only banner assertions no longer apply.
        status, html = self._req("GET", "/packages")
        self.assertEqual(status, 200)
        for marker in (
            "All packages",
            "Student link",
            "copyStudentLink",
            "Create account with Teacher Invite Code",
            "Sign in",
            "University email address",
            "Manage teachers",
            "Package Editor",
            "OpenRouter",
        ):
            self.assertIn(marker, html, f"Missing 2.18.0 /packages marker: {marker}")


if __name__ == "__main__":
    unittest.main()
