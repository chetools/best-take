import json
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import web  # noqa: E402


HTML_PATH = Path(__file__).resolve().parent.parent / "templates" / "packages.html"


def fake_register(email, teacher_id):
    def post(url, body, headers=None, timeout=60):
        return 200, {
            "teacher_id": teacher_id,
            "admin_token": "tok-" + teacher_id,
            "label": body.get("label") or "",
            "email": email,
        }
    return post


def fake_login(email, teacher_id):
    def post(url, body, headers=None, timeout=60):
        return 200, {
            "teacher_id": teacher_id,
            "admin_token": "tok-" + teacher_id,
            "email": email,
        }
    return post


class TestAccountUx(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.orig_cfg_path = web.CONFIG_PATH
        web.CONFIG_PATH = Path(self.tmp.name) / "config.json"

    def tearDown(self):
        web.CONFIG_PATH = self.orig_cfg_path
        self.tmp.cleanup()

    def test_activation_creates_named_slot_and_shows_masked_key(self):
        cfg = web.load_web_config()
        cfg["worker_base_url"] = "https://example.workers.dev"
        st = web.hw_teacher_register(
            cfg, "INVITE", "sk-or-secret-1234", "Prof A",
            email="ProfA@uc.edu", password="StrongPassword123!",
            post_fn=fake_register("profa@uc.edu", "t_a"),
        )
        self.assertEqual(st["active_grading_profile"], "profa-uc-edu")
        self.assertEqual(st["signed_in_as"], "profa@uc.edu")
        self.assertEqual(st["openrouter_key_last4"], "1234")
        self.assertEqual(st["openrouter_key_label"], "...1234")
        self.assertFalse(st["is_administrator"])
        dumped = json.dumps(st)
        self.assertNotIn("sk-or-secret-1234", dumped)
        self.assertNotIn("tok-t_a", dumped)
        # The legacy Default slot is left empty, not overwritten.
        saved = [p for p in st["grading_profiles"] if p["admin_token_set"]]
        self.assertEqual([p["id"] for p in saved], ["profa-uc-edu"])
        default = [p for p in st["grading_profiles"]
                   if p["id"] == "default"][0]
        self.assertFalse(default["admin_token_set"])
        self.assertEqual(default["email"], "")

    def test_second_sign_in_keeps_first_account_and_masked_key(self):
        cfg = web.load_web_config()
        cfg["worker_base_url"] = "https://example.workers.dev"
        web.hw_teacher_register(
            cfg, "INVITE", "sk-or-secret-1234", "Prof A",
            email="profa@uc.edu", password="StrongPassword123!",
            post_fn=fake_register("profa@uc.edu", "t_a"),
        )
        st_b = web.hw_teacher_login(
            cfg, "profb@uc.edu", "StrongPassword123!",
            post_fn=fake_login("profb@uc.edu", "t_b"),
        )
        self.assertEqual(st_b["active_grading_profile"], "profb-uc-edu")
        saved = {p["id"]: p for p in st_b["grading_profiles"]
                 if p["admin_token_set"]}
        self.assertEqual(sorted(saved), ["profa-uc-edu", "profb-uc-edu"])
        self.assertEqual(saved["profa-uc-edu"]["openrouter_key_label"],
                         "...1234")
        # Signing back in as Prof A keeps the masked ending even
        # though no local copy of the key is kept after sign-in.
        st_a = web.hw_teacher_login(
            cfg, "profa@uc.edu", "StrongPassword123!",
            post_fn=fake_login("profa@uc.edu", "t_a"),
        )
        self.assertEqual(st_a["active_grading_profile"], "profa-uc-edu")
        self.assertFalse(st_a["openrouter_key_set"])
        self.assertEqual(st_a["openrouter_key_label"], "...1234")

    def test_access_code_uses_administrator_slot(self):
        cfg = web.load_web_config()
        cfg["worker_base_url"] = "https://example.workers.dev"
        web.hw_teacher_register(
            cfg, "INVITE", "sk-or-secret-1234", "Prof A",
            email="profa@uc.edu", password="StrongPassword123!",
            post_fn=fake_register("profa@uc.edu", "t_a"),
        )
        st = web.hw_profile_save_token(cfg, "master-access-code")
        self.assertEqual(st["active_grading_profile"], "administrator")
        self.assertEqual(st["signed_in_as"], "Administrator")
        self.assertTrue(st["is_administrator"])
        self.assertEqual(st["openrouter_key_label"], "Admin server key")
        saved = {p["id"] for p in st["grading_profiles"]
                 if p["admin_token_set"]}
        self.assertEqual(saved, {"profa-uc-edu", "administrator"})
        # Switching back restores the teacher account untouched.
        st_a = web.hw_profile_switch(cfg, "profa-uc-edu")
        self.assertEqual(st_a["signed_in_as"], "profa@uc.edu")
        self.assertEqual(st_a["openrouter_key_label"], "...1234")

    def test_package_rows_show_billing_owner_and_masked_key(self):
        cfg = web.load_web_config()
        cfg["worker_base_url"] = "https://example.workers.dev"
        web.hw_teacher_register(
            cfg, "INVITE", "sk-or-secret-1234", "Prof A",
            email="profa@uc.edu", password="StrongPassword123!",
            post_fn=fake_register("profa@uc.edu", "t_a"),
        )
        orig = web.worker_admin
        web.worker_admin = lambda _c, _m, _p, body=None: [
            {"pkg": "meb-hw1 v1", "status": "open"},
            {"pkg": "meb-hw2 v1", "status": "open", "owner_id": "t_a"},
        ]
        try:
            rows = web.hw_packages_list(cfg)
        finally:
            web.worker_admin = orig
        for row in rows:
            self.assertEqual(row["billing_owner"], "profa@uc.edu")
            self.assertEqual(row["billing_key_last4"], "1234")
            self.assertEqual(row["billing_key_label"], "...1234")
        self.assertNotIn("sk-or-secret-1234", json.dumps(rows))

    def test_package_rows_for_administrator_and_other_owner(self):
        cfg = web.load_web_config()
        cfg["worker_base_url"] = "https://example.workers.dev"
        web.hw_profile_save_token(cfg, "master-access-code")

        def fake_admin(_c, _m, path, body=None):
            if path == "/admin/packages":
                return [
                    {"pkg": "admin-hw v1", "status": "open"},
                    {"pkg": "other-hw v1", "status": "open",
                     "owner_id": "t_b",
                     "openrouter_api_key": "sk-or-other-9876"},
                ]
            if path == "/admin/teachers":
                return [{"teacher_id": "t_b", "email": "profb@uc.edu",
                         "label": "Prof B"}]
            raise AssertionError(path)

        orig = web.worker_admin
        web.worker_admin = fake_admin
        try:
            rows = web.hw_packages_list(cfg)
        finally:
            web.worker_admin = orig
        self.assertEqual(rows[0]["billing_owner"], "Administrator")
        self.assertEqual(rows[0]["billing_key_label"], "Admin server key")
        self.assertEqual(rows[1]["billing_owner"], "profb@uc.edu")
        self.assertEqual(rows[1]["billing_key_label"], "...9876")
        dumped = json.dumps(rows)
        self.assertNotIn("sk-or-other-9876", dumped)
        self.assertNotIn("openrouter_api_key", dumped)


class TestAuthoringGuardrail(unittest.TestCase):
    def run_js(self, body):
        html = HTML_PATH.read_text(encoding="utf-8")
        start = html.index("function studentPreviewText")
        end = html.index("function updateStudentPreview")
        script = html[start:end] + "\n" + body
        with tempfile.NamedTemporaryFile(
                "w", suffix=".js", delete=False) as tf:
            tf.write(script)
            path = tf.name
        try:
            r = subprocess.run(["node", path], capture_output=True,
                               text=True, timeout=30)
            self.assertEqual(r.returncode, 0, r.stderr)
            return json.loads(r.stdout)
        finally:
            Path(path).unlink(missing_ok=True)

    def test_unwrap_joins_hard_wraps_and_keeps_structure(self):
        wrapped = (
            "## Homework description\n"
            "Explain how the salt balance fixes the outlet\n"
            "composition of the mixing tee, and say why the\n"
            "answer must lie between the two inlet values.\n"
            "\n"
            "- First point stays\n"
            "- Second point stays\n"
            "\n"
            "```\n"
            "line one\n"
            "line two\n"
            "```\n"
        )
        out = self.run_js(
            "console.log(JSON.stringify(unwrapHardLineBreaks("
            + json.dumps(wrapped) + ")))")
        self.assertEqual(out["joined"], 2)
        self.assertIn(
            "Explain how the salt balance fixes the outlet "
            "composition of the mixing tee, and say why the "
            "answer must lie between the two inlet values.",
            out["text"])
        self.assertIn("- First point stays\n- Second point stays",
                      out["text"])
        self.assertIn("```\nline one\nline two\n```", out["text"])
        self.assertIn("\n\n- First point", out["text"])

    def test_unwrap_keeps_intentional_hard_break(self):
        text = "First line  \nsecond line\n"
        out = self.run_js(
            "console.log(JSON.stringify(unwrapHardLineBreaks("
            + json.dumps(text) + ")))")
        self.assertEqual(out["joined"], 0)
        self.assertEqual(out["text"], text)

    def test_student_preview_shows_homework_description_only(self):
        text = (
            "# Package\n\n## Homework description\n"
            "Explain the mixing tee.\n\n"
            "## Lecture transcript portions\nSecret lecture text.\n\n"
            "## Grading basis\nSecret grading text.\n"
        )
        out = self.run_js(
            "console.log(JSON.stringify(studentPreviewText("
            + json.dumps(text) + ")))")
        self.assertEqual(out, "Explain the mixing tee.")

    def test_page_copy_and_controls(self):
        html = HTML_PATH.read_text(encoding="utf-8")
        self.assertIn('id="accountStatus"', html)
        self.assertIn("Account:", html)
        self.assertIn('id="accountSwitcherWrap"', html)
        self.assertIn("saved.length>=2", html)
        self.assertIn("Switch or add account", html)
        self.assertIn("Sign out", html)
        self.assertIn("Signed in as ", html)
        self.assertIn("OpenRouter key: ", html)
        self.assertIn("Admin server key", html)
        self.assertIn("Billed to: ", html)
        self.assertIn("Student Preview", html)
        self.assertIn('id="studentPreview"', html)
        self.assertIn("Unwrap hard line breaks", html)
        self.assertIn("updateStudentPreview()", html)
        # Plain copy: no old account wording, no ticket ids, no
        # em-dashes anywhere on the page.
        self.assertNotIn("Profile:", html)
        self.assertNotIn("New profile", html)
        self.assertNotIn("P19", html)
        self.assertNotIn("P23", html)
        self.assertNotIn("\u2014", html)
        # Unwrapping is opt-in only: the helper is defined once and
        # called only from its button, never when saving.
        self.assertEqual(html.count("unwrapHardLineBreaks"), 2)
        scripts = re.findall(r"<script[^>]*>(.*?)</script>", html,
                             flags=re.S)
        self.assertTrue(scripts)
        with tempfile.NamedTemporaryFile(
                "w", suffix=".js", delete=False) as tf:
            tf.write(scripts[0])
            js_path = tf.name
        try:
            r = subprocess.run(["node", "--check", js_path],
                               capture_output=True, text=True)
            self.assertEqual(r.returncode, 0, r.stderr)
        finally:
            Path(js_path).unlink(missing_ok=True)


if __name__ == "__main__":
    unittest.main()
