import http.client
import json
import re
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import web  # noqa: E402
import server  # noqa: E402


class TestP17AuthProfiles(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.orig_cfg_path = web.CONFIG_PATH
        web.CONFIG_PATH = Path(self.tmp.name) / "config.json"

    def tearDown(self):
        web.CONFIG_PATH = self.orig_cfg_path
        self.tmp.cleanup()

    def test_named_profiles_atomic_save_and_stale_wipe(self):
        cfg = web.load_web_config()
        cfg["worker_base_url"] = "https://example.workers.dev"

        def fake_reg(url, body, headers=None, timeout=60):
            return 200, {
                "teacher_id": "t_prof_a",
                "admin_token": "tok_prof_a_secret",
                "label": "Prof A",
                "email": "profa@uc.edu",
            }

        st1 = web.hw_teacher_register(
            cfg, "INVITE", "sk-or-prof-a", "Prof A",
            email="ProfA@uc.edu", password="StrongPassword123!", post_fn=fake_reg,
        )
        self.assertEqual(st1["active_grading_profile"], "profa-uc-edu")
        self.assertEqual(st1["teacher_id"], "t_prof_a")
        self.assertEqual(st1["teacher_email"], "profa@uc.edu")
        self.assertGreaterEqual(st1["profile_version"], 2)
        self.assertNotIn("tok_prof_a_secret", json.dumps(st1))
        self.assertNotIn("sk-or-prof-a", json.dumps(st1))

        # Switch to a new profile -> all stale credentials must be wiped
        st2 = web.hw_profile_switch(cfg, "spring-2027", label="Spring 2027")
        self.assertEqual(st2["active_grading_profile"], "spring-2027")
        self.assertEqual(st2["profile_version"], st1["profile_version"] + 1)
        self.assertFalse(st2["admin_token_set"])
        self.assertFalse(st2["openrouter_key_set"])
        self.assertEqual(st2["teacher_id"], "")
        self.assertEqual(st2["teacher_email"], "")

        # Reload from disk and verify atomic persistence + profile separation
        reloaded = web.load_web_config()
        self.assertEqual(reloaded["active_grading_profile"], "spring-2027")
        self.assertEqual(reloaded["grading_admin_token"], "")
        self.assertEqual(reloaded["openrouter_api_key"], "")

        # Switch back to the named account -> Prof A credentials restored
        st3 = web.hw_profile_switch(reloaded, "profa-uc-edu")
        self.assertEqual(st3["teacher_id"], "t_prof_a")
        self.assertTrue(st3["admin_token_set"])
        self.assertTrue(st3["openrouter_key_set"])

        # Clear profile wipes all 4 credential fields
        st4 = web.hw_profile_clear(reloaded)
        self.assertFalse(st4["admin_token_set"])
        self.assertFalse(st4["openrouter_key_set"])
        self.assertEqual(st4["teacher_id"], "")
        self.assertEqual(st4["teacher_email"], "")

    def test_readonly_reconnect_never_clobbers_worker_openrouter_key(self):
        cfg = web.load_web_config()
        cfg["worker_base_url"] = "https://example.workers.dev"
        cfg["openrouter_api_key"] = "sk-or-stale-local-key"
        cfg["teacher_id"] = "t_old"
        web.save_web_config(cfg)

        called_urls = []

        def fake_login(url, body, headers=None, timeout=60):
            called_urls.append(url)
            return 200, {
                "teacher_id": "t_new",
                "admin_token": "tok_new_device",
                "email": "new@uc.edu",
            }

        st = web.hw_teacher_login(cfg, "new@uc.edu", "MyPassword123!", post_fn=fake_login)
        self.assertEqual(st["active_grading_profile"], "new-uc-edu")
        self.assertEqual(called_urls, ["https://example.workers.dev/teachers/login"])
        self.assertEqual(st["teacher_id"], "t_new")
        self.assertFalse(st["openrouter_key_set"], "stale local OpenRouter key must be cleared on login")

        # Saving an existing access code must also wipe stale teacher_id and local key without calling Worker
        cfg["openrouter_api_key"] = "sk-or-another-stale"
        st2 = web.hw_profile_save_token(cfg, "master-access-code")
        self.assertEqual(st2["active_grading_profile"], "administrator")
        self.assertTrue(st2["admin_token_set"])
        self.assertFalse(st2["openrouter_key_set"])
        self.assertEqual(st2["teacher_id"], "")

    def test_multitab_profile_guard_returns_http_409_and_admin_proxies(self):
        cfg = web.load_web_config()
        cfg["worker_base_url"] = "https://example.workers.dev"
        saved = web.hw_profile_save_token(cfg, "master-token")
        cur_profile = saved["active_grading_profile"]
        cur_ver = web.load_web_config()["profile_version"]

        orig_admin = web.worker_admin
        seen = []

        def fake_admin(_cfg, method, path, body=None):
            seen.append((method, path, body))
            if path == "/admin/teachers":
                return [{"teacher_id": "t_1", "label": "Prof 1", "email": "p1@uc.edu", "revoked_at": None}]
            if path == "/admin/teachers/t_1/reset-password":
                return {"ok": True, "teacher_id": "t_1", "reset_code": "abc123def456", "expires_at": "2027-01-01T00:00:00Z"}
            if path == "/admin/teachers/t_1/revoke":
                return {"ok": True, "teacher_id": "t_1", "closed_packages": 2}
            if path == "/admin/packages/trial-case":
                return {"case_id": body["case_id"], "passed": True, "completeness": 5, "accuracy": 5, "cost_usd": 0.001}
            raise AssertionError(f"unexpected call: {method} {path}")

        web.worker_admin = fake_admin
        httpd = ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
        port = httpd.server_address[1]
        t = threading.Thread(target=httpd.serve_forever, daemon=True)
        t.start()
        try:
            def post(path, payload, extra_headers=None):
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
                hdrs = {"Content-Type": "application/json", "Host": f"127.0.0.1:{port}"}
                if extra_headers:
                    hdrs.update(extra_headers)
                conn.request("POST", path, body=json.dumps(payload), headers=hdrs)
                resp = conn.getresponse()
                data = json.loads(resp.read().decode("utf-8"))
                conn.close()
                return resp.status, data

            # Stale X-Profile-Version must return HTTP 409 before hitting Worker
            code, data = post(
                "/api/hw-packages/trial-case",
                {"text": "# pkg", "case_id": "case1_mastered"},
                {"X-Profile-Id": cur_profile, "X-Profile-Version": str(cur_ver + 99)},
            )
            self.assertEqual(code, 409)
            self.assertEqual(data.get("code"), "profile_conflict")
            self.assertEqual(len(seen), 0)

            # Matching headers succeed for trial-case
            code, data = post(
                "/api/hw-packages/trial-case",
                {"text": "# pkg", "case_id": "case1_mastered"},
                {"X-Profile-Id": cur_profile, "X-Profile-Version": str(cur_ver)},
            )
            self.assertEqual(code, 200)
            self.assertEqual(data["case_id"], "case1_mastered")

            # Master admin teacher endpoints work
            code, data = post(
                "/api/admin/teachers/reset-password",
                {"teacher_id": "t_1"},
                {"X-Profile-Id": cur_profile, "X-Profile-Version": str(cur_ver)},
            )
            self.assertEqual(code, 200)
            self.assertEqual(data["reset_code"], "abc123def456")

            code, data = post(
                "/api/admin/teachers/revoke",
                {"teacher_id": "t_1"},
                {"X-Profile-Id": cur_profile, "X-Profile-Version": str(cur_ver)},
            )
            self.assertEqual(code, 200)
            self.assertEqual(data["closed_packages"], 2)
        finally:
            httpd.shutdown()
            httpd.server_close()
            web.worker_admin = orig_admin

    def test_packages_html_js_syntax_and_p17_controls(self):
        html_path = Path(__file__).resolve().parent.parent / "templates" / "packages.html"
        html = html_path.read_text(encoding="utf-8")
        self.assertIn("BroadcastChannel(\"besttake-profile-sync\")", html)
        self.assertIn("X-Profile-Id", html)
        self.assertIn("X-Profile-Version", html)
        self.assertIn("/api/hw-packages/trial-case", html)
        self.assertIn("adminTeachersSection", html)
        self.assertIn("confirmRevokeTeacher", html)
        self.assertIn("confirmResetTeacher", html)
        scripts = re.findall(r"<script[^>]*>(.*?)</script>", html, flags=re.S)
        self.assertTrue(scripts)
        with tempfile.NamedTemporaryFile("w", suffix=".js", delete=False) as tf:
            tf.write(scripts[0])
            js_path = tf.name
        try:
            r = subprocess.run(["node", "--check", js_path], capture_output=True, text=True)
            self.assertEqual(r.returncode, 0, r.stderr)
        finally:
            Path(js_path).unlink(missing_ok=True)


if __name__ == "__main__":
    unittest.main()
