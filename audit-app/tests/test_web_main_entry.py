"""Subprocess regression tests for launching web.py directly as __main__.

Verifies that `python web.py --help` and `python web.py --port <p> --no-browser`
do not trigger a circular ImportError when split helper modules (canvas.py,
media.py, server.py) execute `import web as _web`.
Python 3 standard library only.
"""
import json
import os
import socket
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.request
from pathlib import Path

APP_DIR = Path(__file__).resolve().parent.parent
WEB_PY = APP_DIR / "web.py"


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class WebMainEntryTests(unittest.TestCase):
    def test_help_exits_zero_without_import_error(self):
        proc = subprocess.run(
            [sys.executable, str(WEB_PY), "--help"],
            capture_output=True,
            text=True,
            timeout=20,
            check=False,
        )
        combined = (proc.stdout or "") + "\n" + (proc.stderr or "")
        self.assertEqual(
            proc.returncode,
            0,
            f"web.py --help failed (rc={proc.returncode}):\n{combined}",
        )
        self.assertNotIn("ImportError", combined)
        self.assertIn("--port", proc.stdout)
        self.assertIn("--no-browser", proc.stdout)

    def test_server_starts_and_serves_api_status(self):
        port = _free_port()
        with tempfile.TemporaryDirectory(prefix="teacher_audit_main_test_") as td:
            cfg_path = Path(td) / "config.json"
            data_dir = Path(td) / "data"
            cfg_path.write_text(
                json.dumps({"data_dir": str(data_dir)}),
                encoding="utf-8",
            )
            env = os.environ.copy()
            env["TEACHER_AUDIT_CONFIG"] = str(cfg_path)
            proc = subprocess.Popen(
                [sys.executable, str(WEB_PY), "--port", str(port), "--no-browser"],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                env=env,
            )
            try:
                url = f"http://127.0.0.1:{port}/api/status"
                deadline = time.monotonic() + 15.0
                last_err = None
                payload = None
                while time.monotonic() < deadline:
                    if proc.poll() is not None:
                        out, err = proc.communicate(timeout=5)
                        self.fail(
                            f"web.py exited prematurely (rc={proc.returncode}):\n"
                            f"STDOUT:\n{out}\nSTDERR:\n{err}"
                        )
                    try:
                        with urllib.request.urlopen(url, timeout=2) as resp:
                            if resp.status == 200:
                                payload = json.loads(resp.read().decode("utf-8"))
                                break
                    except Exception as exc:  # noqa: BLE001
                        last_err = exc
                        time.sleep(0.2)
                self.assertIsNotNone(
                    payload,
                    f"Timed out waiting for {url} (last error: {last_err})",
                )
                self.assertIsInstance(payload, dict)
            finally:
                if proc.poll() is None:
                    proc.terminate()
                    try:
                        proc.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        proc.kill()
                        proc.wait(timeout=5)
                if proc.stdout:
                    proc.stdout.close()
                if proc.stderr:
                    proc.stderr.close()


if __name__ == "__main__":
    unittest.main()
