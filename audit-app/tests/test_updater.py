"""Fault-injection tests for the BT-4 signed updater (updater.py).

Written against the spec's named failure modes: tampered SHA-256,
bad Ed25519 signature, downgrade attack, partial-update rollback,
offline non-blocking startup.
Run: python3 -m pytest tests/test_updater.py  (or plain unittest)
"""
import json
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import updater  # noqa: E402

SEED = bytes(range(32))
FILES = {"web.py": b"print('v2')\n", "static/app.js": b"// v2\n"}


def make_manifest(version=2, files=None):
    return updater.build_manifest(files or FILES, version, SEED, created="test")


class UpdaterFaults(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        _sig, cls.pk = updater.ed25519_sign(SEED, b"probe")
        cls.pk_hex = cls.pk.hex()

    def fetch_good(self, rel):
        return FILES[rel]

    def test_valid_manifest_stages_and_applies(self):
        import tempfile
        m = make_manifest()
        with tempfile.TemporaryDirectory() as td:
            staged = updater.verify_and_stage(m, self.fetch_good, self.pk_hex, 1, os.path.join(td, "st"))
            applied = updater.apply_staged(os.path.join(td, "st"), os.path.join(td, "live"), staged)
            self.assertEqual(sorted(applied), sorted(FILES))
            with open(os.path.join(td, "live", "web.py"), "rb") as fh:
                self.assertEqual(fh.read(), FILES["web.py"])

    def test_tampered_sha256_refused(self):
        m = make_manifest()
        bad = dict(FILES)
        bad["web.py"] = b"tampered"
        with self.assertRaises(updater.UpdateRefused):
            updater.verify_and_stage(m, lambda r: bad[r], self.pk_hex, 1, "/tmp/bt4-st-never")

    def test_bad_signature_refused(self):
        m = make_manifest()
        m["files"]["web.py"] = "0" * 64  # changing body invalidates signature
        with self.assertRaises(updater.UpdateRefused):
            updater.verify_manifest(m, self.pk_hex, 1)

    def test_downgrade_refused(self):
        m = make_manifest(version=1)
        with self.assertRaises(updater.UpdateRefused):
            updater.verify_manifest(m, self.pk_hex, 2)

    def test_partial_apply_rolls_back(self):
        import tempfile
        m = make_manifest()
        with tempfile.TemporaryDirectory() as td:
            live = os.path.join(td, "live")
            os.makedirs(live)
            with open(os.path.join(live, "web.py"), "wb") as fh:
                fh.write(b"original")
            staging = os.path.join(td, "st")
            staged = updater.verify_and_stage(m, self.fetch_good, self.pk_hex, 1, staging)
            os.remove(os.path.join(staging, "static", "app.js"))  # simulate partial staging
            with self.assertRaises(updater.UpdateRefused):
                updater.apply_staged(staging, live, staged)
            with open(os.path.join(live, "web.py"), "rb") as fh:
                self.assertEqual(fh.read(), b"original")  # rolled back

    def test_offline_check_never_raises(self):
        out = updater.check_for_update("http://127.0.0.1:9/feed/manifest.json", timeout=1, allow_localhost=True)
        self.assertEqual(out["status"], "offline")

    def test_restart_exit_code_is_42(self):
        self.assertEqual(updater.EXIT_CODE_RESTART, 42)


if __name__ == "__main__":
    unittest.main()


class HttpsAndPinning(unittest.TestCase):
    def test_http_feed_rejected(self):
        with self.assertRaises(updater.UpdateRefused):
            updater.validate_feed_url("http://example.com/feed/manifest.json")
        out = updater.check_for_update("http://example.com/feed/manifest.json", timeout=1)
        self.assertEqual(out["status"], "refused")

    def test_https_feed_accepted_by_validation(self):
        self.assertTrue(updater.validate_feed_url("https://example.com/feed/manifest.json"))

    def test_http_localhost_only_with_explicit_override(self):
        with self.assertRaises(updater.UpdateRefused):
            updater.validate_feed_url("http://127.0.0.1:9/feed/manifest.json")
        self.assertTrue(updater.validate_feed_url(
            "http://127.0.0.1:9/feed/manifest.json", allow_localhost=True))
        self.assertTrue(updater.validate_feed_url(
            "http://localhost:9/feed/manifest.json", allow_localhost=True))
        with self.assertRaises(updater.UpdateRefused):
            updater.validate_feed_url("http://example.com/feed.json", allow_localhost=True)

    def test_pinned_key_resolution(self):
        _sig, pk = updater.ed25519_sign(SEED, b"probe")
        old = updater.PINNED_PUBLIC_KEY_HEX
        try:
            updater.PINNED_PUBLIC_KEY_HEX = pk.hex()
            self.assertEqual(updater.resolve_public_key(""), pk.hex())
            self.assertEqual(updater.resolve_public_key(pk.hex()), pk.hex())
            with self.assertRaises(updater.UpdateRefused):
                updater.resolve_public_key("00" * 32)
            updater.PINNED_PUBLIC_KEY_HEX = ""
            with self.assertRaises(updater.UpdateRefused):
                updater.resolve_public_key("")
        finally:
            updater.PINNED_PUBLIC_KEY_HEX = old


class ApplyStagedTraversal(unittest.TestCase):
    def _stage(self, td, files=None):
        staging = os.path.join(td, "st"); live = os.path.join(td, "live")
        os.makedirs(staging); os.makedirs(live)
        for rel, data in (files or {"web.py": b"v2"}).items():
            dest = os.path.join(staging, rel); os.makedirs(os.path.dirname(dest) or staging, exist_ok=True)
            with open(dest, "wb") as fh: fh.write(data)
        return staging, live

    def test_traversal_relpaths_refused_before_any_swap(self):
        import tempfile
        for bad in ("../evil.txt", "/abs.txt", "a/../../evil.txt", "..\\evil.txt"):
            with tempfile.TemporaryDirectory() as td:
                staging, live = self._stage(td)
                with self.assertRaises(updater.UpdateRefused, msg=bad):
                    updater.apply_staged(staging, live, ["web.py", bad])
                self.assertFalse(os.path.exists(os.path.join(td, "evil.txt")))
                self.assertFalse(os.path.exists(os.path.join(live, "web.py")), bad)

    def test_staged_symlink_pointing_outside_refused(self):
        import tempfile
        with tempfile.TemporaryDirectory() as td:
            staging, live = self._stage(td)
            outside = os.path.join(td, "outside.txt")
            with open(outside, "wb") as fh: fh.write(b"secret")
            os.remove(os.path.join(staging, "web.py"))
            try:
                os.symlink(outside, os.path.join(staging, "web.py"))
            except OSError as exc:
                if getattr(exc, "winerror", None) == 1314:
                    self.skipTest("Windows symlink creation requires Developer Mode or elevated privilege")
                raise
            with self.assertRaises(updater.UpdateRefused):
                updater.apply_staged(staging, live, ["web.py"])
            self.assertFalse(os.path.exists(os.path.join(live, "web.py")))

    def test_dest_symlink_pointing_outside_refused(self):
        import tempfile
        with tempfile.TemporaryDirectory() as td:
            staging, live = self._stage(td)
            outside = os.path.join(td, "outside.txt")
            with open(outside, "wb") as fh: fh.write(b"original-outside")
            try:
                os.symlink(outside, os.path.join(live, "web.py"))
            except OSError as exc:
                if getattr(exc, "winerror", None) == 1314:
                    self.skipTest("Windows symlink creation requires Developer Mode or elevated privilege")
                raise
            with self.assertRaises(updater.UpdateRefused):
                updater.apply_staged(staging, live, ["web.py"])
            with open(outside, "rb") as fh: self.assertEqual(fh.read(), b"original-outside")
