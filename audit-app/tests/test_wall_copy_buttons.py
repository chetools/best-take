import re
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

WALL_HTML = Path(__file__).resolve().parents[1] / "templates" / "wall.html"


class TestWallCopyButtons(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.html = WALL_HTML.read_text(encoding="utf-8")

    def test_six_copy_buttons_present(self):
        expected = [
            "z-marks",
            "z-critique",
            "z-transcript",
            "hp-marks",
            "hp-critique",
            "hp-transcript",
        ]
        for key in expected:
            with self.subTest(copy_key=key):
                pattern = rf'<button[^>]*class="[^"]*\bpcopy\b[^"]*"[^>]*data-copy="{key}"[^>]*aria-label="Copy [^"]+"[^>]*><svg[^>]*class="copy-ico"'
                self.assertRegex(self.html, pattern)

    def test_copy_handler_and_feedback_present(self):
        self.assertIn("function panelCopyText(kind)", self.html)
        self.assertIn("async function copyTextToClipboard(text)", self.html)
        self.assertIn('btn.classList.add("copied")', self.html)
        self.assertIn("CHECK_ICON_SVG", self.html)

    def test_wall_inline_script_syntax(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("node not installed")
        scripts = re.findall(r"<script(?:\s[^>]*)?>(.*?)</script>", self.html, flags=re.S)
        self.assertTrue(scripts, "Expected at least one inline <script> block in wall.html")
        for idx, body in enumerate(scripts):
            with tempfile.NamedTemporaryFile("w", suffix=".js", delete=False, encoding="utf-8") as fh:
                fh.write(body)
                tmp = Path(fh.name)
            try:
                proc = subprocess.run([node, "--check", str(tmp)], capture_output=True, text=True)
                self.assertEqual(proc.returncode, 0, f"Script block {idx} failed node --check:\n{proc.stderr}")
            finally:
                tmp.unlink(missing_ok=True)


if __name__ == "__main__":
    unittest.main()
