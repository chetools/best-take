import json
import sqlite3
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import web  # noqa: E402

REPO = Path(__file__).resolve().parent.parent.parent


class AccountTestCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.orig_cfg_path = web.CONFIG_PATH
        web.CONFIG_PATH = Path(self.tmp.name) / "config.json"

    def tearDown(self):
        web.CONFIG_PATH = self.orig_cfg_path
        self.tmp.cleanup()

    def cfg(self):
        cfg = dict(web.DEFAULTS)
        cfg["worker_base_url"] = "https://example.workers.dev"
        cfg["grading_profiles"] = []
        return cfg


class TestAtomicConfig(AccountTestCase):
    def test_save_is_atomic_and_preserves_unknown_keys(self):
        cfg = self.cfg()
        cfg["future_unknown_key"] = {"nested": [1, 2, 3]}
        web.save_web_config(cfg)
        saved = json.loads(web.CONFIG_PATH.read_text(encoding="utf-8"))
        self.assertEqual(saved["future_unknown_key"], {"nested": [1, 2, 3]})
        leftovers = [p.name for p in web.CONFIG_PATH.parent.iterdir()
                     if ".tmp-" in p.name]
        self.assertEqual(leftovers, [])
        # A second save replaces cleanly.
        cfg["teacher_name"] = "Prof Y"
        web.save_web_config(cfg)
        saved = json.loads(web.CONFIG_PATH.read_text(encoding="utf-8"))
        self.assertEqual(saved["teacher_name"], "Prof Y")
        self.assertEqual(saved["future_unknown_key"], {"nested": [1, 2, 3]})


class TestSignInAccounts(AccountTestCase):
    def test_login_saves_named_account_without_password(self):
        cfg = self.cfg()
        seen = {}

        def fake_post(url, body, headers=None, timeout=60):
            seen["url"] = url
            seen["body"] = body
            return 200, {"teacher_id": "t_login1",
                         "admin_token": "device-token-1",
                         "label": "Prof Smith",
                         "email": "smith@uc.edu"}

        status = web.hw_teacher_login(
            cfg, "Smith@UC.edu", "a long password", post_fn=fake_post)
        self.assertTrue(seen["url"].endswith("/teachers/login"))
        self.assertEqual(seen["body"]["email"], "smith@uc.edu")
        self.assertEqual(status["teacher_email"], "smith@uc.edu")
        self.assertEqual(len(status["grading_profiles"]), 1)
        self.assertTrue(status["grading_profiles"][0]["active"])
        dumped = json.dumps(status)
        self.assertNotIn("device-token-1", dumped)
        self.assertNotIn("a long password", dumped)
        on_disk = web.CONFIG_PATH.read_text(encoding="utf-8")
        self.assertNotIn("a long password", on_disk)
        self.assertIn("device-token-1", on_disk)

    def test_register_with_email_makes_account_and_key_optional(self):
        cfg = self.cfg()
        seen = {}

        def fake_post(url, body, headers=None, timeout=60):
            seen["body"] = body
            return 200, {"teacher_id": "t_reg1",
                         "admin_token": "device-token-2",
                         "label": "Prof New", "email": "new@uc.edu"}

        status = web.hw_teacher_register(
            cfg, "INVITE", "", "Prof New", post_fn=fake_post,
            email="new@uc.edu", password="a long password")
        self.assertEqual(seen["body"]["email"], "new@uc.edu")
        self.assertNotIn("openrouter_api_key", seen["body"])
        self.assertEqual(status["teacher_id"], "t_reg1")
        self.assertFalse(status["openrouter_key_set"])

    def test_switch_and_read_only_flag(self):
        cfg = self.cfg()
        web._upsert_grading_profile(
            cfg, name="One", email="one@uc.edu", teacher_id="t_one",
            grading_admin_token="tok-one")
        web._upsert_grading_profile(
            cfg, name="Two", email="two@uc.edu", teacher_id="t_two",
            grading_admin_token="tok-two")
        web.save_web_config(cfg)
        self.assertEqual(cfg["teacher_id"], "t_two")
        one_id = cfg["grading_profiles"][0]["id"]
        status = web.hw_grading_profile_switch(cfg, one_id, read_only=True)
        self.assertEqual(cfg["teacher_id"], "t_one")
        self.assertEqual(cfg["grading_admin_token"], "tok-one")
        self.assertTrue(status["grading_read_only"])
        self.assertTrue(web.grading_profile_is_read_only(cfg))
        with self.assertRaises(ValueError):
            web.hw_grading_profile_switch(cfg, "acct-missing")

    def test_legacy_flat_config_becomes_saved_account(self):
        cfg = self.cfg()
        cfg["grading_admin_token"] = "legacy-token"
        cfg["teacher_id"] = "t_legacy"
        profiles = web.public_grading_profiles(cfg)
        self.assertEqual(len(profiles), 1)
        self.assertEqual(profiles[0]["id"], "saved-account")
        self.assertTrue(profiles[0]["active"])
        self.assertNotIn("legacy-token", json.dumps(profiles))

    def test_reconnect_is_read_only(self):
        cfg = self.cfg()
        web._upsert_grading_profile(
            cfg, name="One", email="one@uc.edu", teacher_id="t_one",
            grading_admin_token="tok-one")
        web.save_web_config(cfg)
        before = web.CONFIG_PATH.read_text(encoding="utf-8")
        orig = web.worker_admin
        calls = []

        def fake_admin(cfg_, method, path, body=None, retries=6,
                       token=None):
            calls.append((method, path, token))
            return {"role": "teacher", "can_change": False}

        web.worker_admin = fake_admin
        try:
            info = web.hw_grading_reconnect(cfg)
        finally:
            web.worker_admin = orig
        self.assertTrue(info["ok"])
        self.assertEqual(info["role"], "teacher")
        self.assertEqual(calls, [("GET", "/admin/model", "tok-one")])
        self.assertEqual(
            web.CONFIG_PATH.read_text(encoding="utf-8"), before,
            "reconnect must not write config")

    def test_admin_teachers_refusal_keeps_status(self):
        cfg = self.cfg()
        cfg["grading_admin_token"] = "tok-teacher"
        orig = web.worker_admin

        def fake_admin(cfg_, method, path, body=None, retries=6,
                       token=None):
            raise web._WorkerRefused(
                "only master admin can list teachers", status=403)

        web.worker_admin = fake_admin
        try:
            with self.assertRaises(web._WorkerRefused) as ctx:
                web.hw_admin_teachers(cfg)
        finally:
            web.worker_admin = orig
        self.assertEqual(ctx.exception.status, 403)


class TestWorkerTrial(AccountTestCase):
    def test_signed_in_trial_sends_one_case_per_request(self):
        cfg = self.cfg()
        cfg["teacher_id"] = "t_trial"
        cfg["grading_admin_token"] = "tok-trial"
        orig = web.worker_admin
        calls = []

        def fake_admin(cfg_, method, path, body=None, retries=6,
                       token=None):
            calls.append((method, path, dict(body or {})))
            return {"case": body["case"], "pass": True,
                    "completeness": 5, "accuracy": 5,
                    "critique": "ok", "points": 0, "has_probe": False,
                    "injection_flags": [], "model": "m",
                    "cost_usd": 0.001}

        web.worker_admin = fake_admin
        try:
            result = web.hw_package_trial_openrouter(
                cfg, "## Homework description\nx\n\n"
                     "## Lecture transcript portions\ny\n\n"
                     "## Grading basis\nz")
        finally:
            web.worker_admin = orig
        self.assertEqual([c[2]["case"] for c in calls],
                         ["case1_mastered", "case2_violation",
                          "case3_borderline"])
        self.assertTrue(all(c[1] == "/teachers/trial" for c in calls))
        self.assertTrue(result["all_pass"])
        self.assertEqual(len(result["cases"]), 3)


class TestAccountGuardsHttp(AccountTestCase):
    """X-Profile-Id mismatch is 409 and view-only blocks changes,
    enforced by the server, not the page."""

    def setUp(self):
        super().setUp()
        cfg = self.cfg()
        web._upsert_grading_profile(
            cfg, name="One", email="one@uc.edu", teacher_id="t_one",
            grading_admin_token="tok-one")
        web._upsert_grading_profile(
            cfg, name="Two", email="two@uc.edu", teacher_id="t_two",
            grading_admin_token="tok-two")
        web.save_web_config(cfg)
        self.one_id = cfg["grading_profiles"][0]["id"]
        self.two_id = cfg["grading_profiles"][1]["id"]
        self.orig_list = web.hw_packages_list
        web.hw_packages_list = lambda cfg_: []
        self.server = web.ThreadingHTTPServer(
            ("127.0.0.1", 0), web.Handler)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(
            target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        web.hw_packages_list = self.orig_list
        super().tearDown()

    def call(self, method, path, body=None, headers=None):
        req = urllib.request.Request(
            f"http://127.0.0.1:{self.port}{path}",
            method=method,
            data=json.dumps(body).encode() if body is not None else None,
            headers={"content-type": "application/json",
                     **(headers or {})})
        try:
            with urllib.request.urlopen(req, timeout=10) as resp:
                return resp.status, json.loads(resp.read().decode())
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read().decode())

    def test_stale_tab_account_is_409(self):
        # Active account is Two; a tab that loaded One is refused.
        status, body = self.call(
            "GET", "/api/hw-packages",
            headers={"X-Profile-Id": self.one_id})
        self.assertEqual(status, 409)
        self.assertEqual(body["code"], "account_changed")
        self.assertEqual(body["active_profile_id"], self.two_id)
        # The matching tab proceeds.
        status, _ = self.call(
            "GET", "/api/hw-packages",
            headers={"X-Profile-Id": self.two_id})
        self.assertEqual(status, 200)

    def test_view_only_blocks_changes_but_not_reads(self):
        status, _ = self.call(
            "POST", "/api/hw-packages/switch-account",
            {"profile_id": self.one_id, "read_only": True},
            headers={"X-Profile-Id": self.two_id})
        self.assertEqual(status, 200)
        status, body = self.call(
            "POST", "/api/hw-packages/publish",
            {"pkg_name": "x", "text": "y"},
            headers={"X-Profile-Id": self.one_id})
        self.assertEqual(status, 403)
        self.assertEqual(body["code"], "view_only")
        status, _ = self.call(
            "GET", "/api/hw-packages",
            headers={"X-Profile-Id": self.one_id})
        self.assertEqual(status, 200)

    def test_teachers_page_served(self):
        req = urllib.request.Request(
            f"http://127.0.0.1:{self.port}/admin/teachers")
        with urllib.request.urlopen(req, timeout=10) as resp:
            html = resp.read().decode()
        self.assertIn("Manage Teachers", html)
        self.assertIn("Reset password", html)
        self.assertIn("Revoke access", html)


class TestMigration2210(unittest.TestCase):
    def test_migration_is_additive_on_legacy_rows(self):
        db = sqlite3.connect(":memory:")
        # Pre-2.21.0 shapes, seeded with legacy rows.
        db.executescript("""
            CREATE TABLE teachers (
              teacher_id TEXT PRIMARY KEY, label TEXT,
              token_sha256 TEXT UNIQUE NOT NULL,
              openrouter_key_enc TEXT, revoked_at TEXT,
              created_at TEXT, updated_at TEXT);
            CREATE TABLE grading_telemetry (
              job_id TEXT PRIMARY KEY, pkg TEXT, model TEXT,
              prompt_tokens INTEGER, completion_tokens INTEGER,
              cached_tokens INTEGER, cost REAL, latency_ms INTEGER,
              status TEXT, error_code TEXT, created_at TEXT);
            INSERT INTO teachers VALUES
              ('t_legacy', 'Legacy', 'hash1', NULL, NULL, '2026', '2026'),
              ('t_legacy2', 'Legacy Two', 'hash2', NULL, NULL,
               '2026', '2026');
            INSERT INTO grading_telemetry VALUES
              ('job1', 'pkg v1', 'm', 1, 2, 0, 0.1, 5, 'ready',
               NULL, '2026');
        """)
        migration = (REPO / "worker" / "migrate_2210.sql").read_text(
            encoding="utf-8")
        db.executescript(migration)
        cols = {r[1] for r in db.execute("PRAGMA table_info(teachers)")}
        self.assertTrue(
            {"email", "password_hash", "password_salt",
             "failed_attempts", "locked_until", "reset_code_hash",
             "reset_code_expires_at"} <= cols)
        tel_cols = {r[1] for r in
                    db.execute("PRAGMA table_info(grading_telemetry)")}
        self.assertIn("owner_id", tel_cols)
        # Legacy rows survive with NULL email; telemetry owner NULL.
        self.assertEqual(
            db.execute("SELECT COUNT(*) FROM teachers "
                       "WHERE email IS NULL").fetchone()[0], 2)
        self.assertIsNone(db.execute(
            "SELECT owner_id FROM grading_telemetry").fetchone()[0])
        # Unique lower(email): case variants clash, NULLs do not.
        db.execute("UPDATE teachers SET email='Prof@UC.edu' "
                   "WHERE teacher_id='t_legacy'")
        with self.assertRaises(sqlite3.IntegrityError):
            db.execute("UPDATE teachers SET email='prof@uc.EDU' "
                       "WHERE teacher_id='t_legacy2'")
        # Device tokens table exists and is keyed by token hash.
        db.execute(
            "INSERT INTO teacher_tokens VALUES "
            "('hashA', 't_legacy', 'Laptop', '2026', '2026')")
        with self.assertRaises(sqlite3.IntegrityError):
            db.execute(
                "INSERT INTO teacher_tokens VALUES "
                "('hashA', 't_legacy2', 'Desk', '2026', '2026')")
        # Owner-scoped package queries behave for NULL (master) and
        # teacher owners alike.
        db.executescript("""
            CREATE TABLE packages (pkg TEXT, version INTEGER,
              content_sha256 TEXT, owner_id TEXT,
              PRIMARY KEY (pkg, version));
            INSERT INTO packages VALUES ('hw', 1, 'aaa', NULL);
            INSERT INTO packages VALUES ('hw2', 1, 'bbb', 't_legacy');
        """)
        self.assertIsNotNone(db.execute(
            "SELECT version FROM packages WHERE pkg='hw' "
            "AND owner_id IS NOT ?", ("t_legacy",)).fetchone())
        self.assertIsNone(db.execute(
            "SELECT version FROM packages WHERE pkg='hw' "
            "AND owner_id IS NOT ?", (None,)).fetchone())
        self.assertEqual(db.execute(
            "SELECT MAX(version) FROM packages WHERE pkg='hw2' "
            "AND owner_id IS ?", ("t_legacy",)).fetchone()[0], 1)


if __name__ == "__main__":
    unittest.main()
