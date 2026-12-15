"""Targeted tests for BT-4 turn 04 web wiring: the signed updater
endpoints / startup check in web.py and the 3-step Day-0 Canvas Token
Setup Wizard. Run: python3 -m pytest tests/test_web_update_wizard.py
(or plain unittest). Uses a real ephemeral HTTP server with a
temporary config; Canvas and the update feed are monkeypatched /
served locally, never the network.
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
import updater  # noqa: E402
import web  # noqa: E402

SEED = bytes(range(32))
_sig, _pk = updater.ed25519_sign(SEED, b"probe")
PK_HEX = _pk.hex()
NEW_FILES = {"web.py": b"# v-next\n", "notes.txt": b"next\n"}


def call(method, path, body=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(
        BASE + path, data=data, method=method,
        headers={"content-type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            raw = resp.read()
            return resp.status, (json.loads(raw) if raw[:1] in b"{["
                                 else raw.decode())
    except urllib.error.HTTPError as e:
        raw = e.read()
        return e.code, (json.loads(raw) if raw[:1] in b"{["
                        else raw.decode())


class WebUpdateWizard(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        global BASE
        cls._tmp = tempfile.TemporaryDirectory()
        tmp = Path(cls._tmp.name)
        cls._old_cfg = web.CONFIG_PATH
        web.CONFIG_PATH = tmp / "config.json"
        web.CONFIG_PATH.write_text(json.dumps({
            "canvas_base_url": "https://uc.instructure.com",
            "canvas_token": "", "data_dir": str(tmp / "data"),
            "update_feed_url": "http://127.0.0.1:9/feed/manifest.json",
            "update_public_key_hex": PK_HEX}), encoding="utf-8")
        cls._old_pinned = updater.PINNED_PUBLIC_KEY_HEX
        cls._old_feed = updater.DEFAULT_FEED_URL
        updater.PINNED_PUBLIC_KEY_HEX = PK_HEX
        updater.DEFAULT_FEED_URL = ""
        cls._old_testconn = web.test_connection
        cls._old_kick = web.kick_auto
        web.test_connection = lambda cfg: {"id": 7, "name": "Fixture Teacher"}
        web.kick_auto = lambda reason: None
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), web.Handler)
        BASE = f"http://127.0.0.1:{cls.server.server_address[1]}"
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        web.test_connection = cls._old_testconn
        web.kick_auto = cls._old_kick
        web.CONFIG_PATH = cls._old_cfg
        updater.PINNED_PUBLIC_KEY_HEX = cls._old_pinned
        updater.DEFAULT_FEED_URL = cls._old_feed
        cls._tmp.cleanup()

    def test_01_update_status_not_checked_and_offline_check(self):
        code, out = call("GET", "/api/update/status")
        self.assertEqual(code, 200)
        self.assertTrue(out["configured"])
        self.assertEqual(out["installed_version"], web.update_installed_version())
        code, out = call("POST", "/api/update/check", {})
        self.assertEqual(code, 200)
        self.assertEqual(out["status"], "offline")  # port 9: never raises
        self.assertFalse(out["available"])

    def test_02_startup_check_never_raises(self):
        self.assertIsNotNone(web.startup_update_check())

    def test_03_available_and_apply_with_local_feed(self):
        manifest = updater.build_manifest(
            NEW_FILES, web.update_installed_version() + 1, SEED, created="t")
        cfg = web.load_web_config()
        out = {}
        # Feed the manifest through the module state, then apply with an
        # injected fetch into a scratch target dir (never the live tree).
        with web._UPDATE_LOCK:
            web._UPDATE_STATE.update({"status": "available",
                                      "available": True,
                                      "manifest": manifest})
        with tempfile.TemporaryDirectory() as td:
            res = web.apply_update(cfg, fetch=lambda r: NEW_FILES[r],
                                   schedule_restart=False,
                                   target_dir=td,
                                   staging_dir=os.path.join(td, "st"))
            self.assertEqual(sorted(res["applied"]), sorted(NEW_FILES))
            self.assertEqual(res["restart_exit_code"], 42)
            self.assertFalse(res["restart_scheduled"])
            with open(os.path.join(td, "web.py"), "rb") as fh:
                self.assertEqual(fh.read(), NEW_FILES["web.py"])

    def test_04_apply_refuses_tampered_manifest(self):
        manifest = updater.build_manifest(
            NEW_FILES, web.update_installed_version() + 1, SEED, created="t")
        manifest["files"]["web.py"] = "0" * 64
        cfg = web.load_web_config()
        with tempfile.TemporaryDirectory() as td:
            with self.assertRaises(updater.UpdateRefused):
                web.apply_update(cfg, manifest=manifest,
                                 fetch=lambda r: NEW_FILES[r],
                                 schedule_restart=False, target_dir=td,
                                 staging_dir=os.path.join(td, "st"))

    def test_05_wizard_three_steps(self):
        code, page = call("GET", "/setup")
        self.assertEqual(code, 200)
        self.assertIn("Step 1", page)
        self.assertIn("Step 2", page)
        self.assertIn("Step 3", page)
        code, out = call("GET", "/api/setup/status")
        self.assertEqual((code, out["step"], out["token_set"]), (200, 1, False))
        code, out = call("POST", "/api/setup/step1",
                         {"canvas_base_url": "https://uc.instructure.com",
                          "canvas_token": "fixture-token"})
        self.assertEqual((code, out["step"], out["token_set"]), (200, 2, True))
        # The token value is never returned by the wizard status.
        self.assertNotIn("fixture-token", json.dumps(out))
        code, out = call("POST", "/api/setup/step3", {"confirm": True})
        self.assertEqual(code, 400)  # step 2 not done yet
        code, out = call("POST", "/api/setup/step2", {})
        self.assertEqual(code, 200)
        self.assertTrue(out["connection_verified"])
        self.assertEqual(out["canvas_user"]["name"], "Fixture Teacher")
        self.assertEqual(out["step"], 3)
        code, out = call("POST", "/api/setup/step3", {})
        self.assertEqual(code, 400)  # confirm:true required
        code, out = call("POST", "/api/setup/step3", {"confirm": True})
        self.assertEqual(code, 200)
        self.assertTrue(out["complete"])

    def test_06_wizard_step1_rejects_blank_token(self):
        code, out = call("POST", "/api/setup/step1", {"canvas_token": "  "})
        self.assertEqual(code, 400)
        self.assertIn("error", out)


if __name__ == "__main__":
    unittest.main()
