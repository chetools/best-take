import hashlib
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import web  # noqa: E402


SAMPLE_PKG = """# Prompt package (pkg: meb-hw1)

## Homework description
Two aqueous salt streams enter a steady-state mixing tee.

## Lecture transcript portions
m1 + m2 = m3 and m1*w1 + m2*w2 = m3*w3.

## Grading basis
Score 0-5 completeness and accuracy.
"""


class TestPackagesOpenRouter(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.orig_cfg_path = web.CONFIG_PATH
        web.CONFIG_PATH = Path(self.tmp.name) / "config.json"

    def tearDown(self):
        web.CONFIG_PATH = self.orig_cfg_path
        self.tmp.cleanup()

    def test_register_teacher_saves_token_and_hides_secrets(self):
        cfg = dict(web.DEFAULTS)
        cfg["worker_base_url"] = "https://example.workers.dev"

        seen = {}

        def fake_post(url, body, headers=None, timeout=60):
            seen["url"] = url
            seen["body"] = body
            return 200, {"teacher_id": "t_abc123", "admin_token": "tok_secret_64", "label": "Prof X"}

        status = web.hw_teacher_register(cfg, "INVITE-1", "sk-or-test-key", "Prof X", post_fn=fake_post)
        self.assertEqual(seen["url"], "https://example.workers.dev/teachers/register")
        self.assertEqual(status["teacher_id"], "t_abc123")
        self.assertTrue(status["admin_token_set"])
        self.assertTrue(status["openrouter_key_set"])
        # Secrets must never appear in public_status
        dumped = json.dumps(status)
        self.assertNotIn("tok_secret_64", dumped)
        self.assertNotIn("sk-or-test-key", dumped)

    def test_trial_openrouter_runs_3_cases_and_renders_bt3(self):
        cfg = dict(web.DEFAULTS)
        cfg["openrouter_api_key"] = "sk-or-test-key"
        calls = []

        def fake_post(url, body, headers=None, timeout=60):
            calls.append(body)
            is_grade = "response_format" in body
            if not is_grade:
                return 200, {
                    "choices": [{"message": {"content": "[00:00] Sample transcript."}}],
                    "usage": {"cost": 0.0001},
                }
            # Case 1, Case 2 (violation), Case 3
            grade_idx = sum(1 for c in calls if "response_format" in c)
            if grade_idx == 2:
                payload = {
                    "completeness": 2,
                    "accuracy": 2,
                    "points": [{
                        "student_quote": "average is 20",
                        "correction": "Use salt balance.",
                        "say_instead": "m1*w1 + m2*w2 = m3*w3 gives 22 wt%.",
                        "socratic_probe": "Which inlet composition must w3 be closer to?",
                    }],
                    "not_penalised": [],
                    "how_i_read_it": [],
                    "injection_flags": [],
                }
            else:
                payload = {
                    "completeness": 5,
                    "accuracy": 5,
                    "points": [],
                    "not_penalised": ["minor slip"],
                    "how_i_read_it": [],
                    "injection_flags": [],
                }
            return 200, {
                "choices": [{"message": {"content": json.dumps(payload)}}],
                "usage": {"cost": 0.0003},
            }

        res = web.hw_package_trial_openrouter(cfg, SAMPLE_PKG, post_fn=fake_post)
        self.assertEqual(res["text_sha256"], hashlib.sha256(SAMPLE_PKG.strip().encode("utf-8")).hexdigest())
        self.assertTrue(res["all_pass"])
        self.assertEqual(len(res["cases"]), 3)
        self.assertEqual(len(calls), 6)
        self.assertIn("Say instead:", res["cases"][1]["critique"])
        self.assertTrue(res["cases"][1]["has_probe"])
        self.assertIn("Not penalised:", res["cases"][0]["critique"])
        self.assertGreater(res["total_cost_usd"], 0)

    def test_create_trial_and_open_sequence(self):
        cfg = dict(web.DEFAULTS)
        cfg["grading_admin_token"] = "tok_test"
        ops = []
        orig_admin = web.worker_admin

        def fake_admin(_cfg, method, path, body=None):
            ops.append((method, path, body))
            if path == "/admin/packages":
                return {"pkg": "meb-hw1 v1", "status": "draft"}
            return {"pkg": "meb-hw1 v1", "status": body["status"]}

        web.worker_admin = fake_admin
        try:
            meta = web.hw_package_create_and_open(cfg, "meb-hw1", SAMPLE_PKG, 5, 5, open_now=True)
        finally:
            web.worker_admin = orig_admin

        self.assertEqual(meta["status"], "open")
        self.assertEqual(len(ops), 3)
        self.assertEqual(ops[0][1], "/admin/packages")
        self.assertEqual(ops[1][2]["status"], "trialled")
        self.assertEqual(ops[2][2]["status"], "open")


    def test_model_get_set_close_and_stale_gate(self):
        self.assertEqual(web.APP_VERSION, "v91")
        cfg = dict(web.DEFAULTS)
        cfg["grading_admin_token"] = "tok_test"
        orig_admin = web.worker_admin
        state = {"model": "anthropic/claude-haiku-5.5"}

        def fake_admin(_cfg, method, path, body=None):
            if path == "/admin/model" and method == "GET":
                return {"active_model": state["model"],
                        "allowed_models": ["anthropic/claude-haiku-5.5", "openai/gpt-5.4-mini"],
                        "role": "master", "can_change": True}
            if path == "/admin/model" and method == "POST":
                state["model"] = body["model"]
                return {"ok": True, "active_model": body["model"], "probe_ok": True, "probe_latency_ms": 9}
            if path.endswith("/status"):
                return {"pkg": "meb-hw1 v1", "status": body["status"]}
            raise AssertionError(path)

        web.worker_admin = fake_admin
        try:
            info = web.hw_packages_model_get(cfg)
            self.assertEqual(info["active_model"], "anthropic/claude-haiku-5.5")
            self.assertFalse(info["cached"])
            self.assertEqual(cfg["last_known_openrouter_model"], "anthropic/claude-haiku-5.5")
            out = web.hw_packages_model_set(cfg, "openai/gpt-5.4-mini")
            self.assertTrue(out["probe_ok"])
            self.assertEqual(cfg["last_known_openrouter_model"], "openai/gpt-5.4-mini")
            closed = web.hw_package_close(cfg, "meb-hw1 v1")
            self.assertEqual(closed["status"], "closed")
        finally:
            web.worker_admin = orig_admin

        def down(*a, **k):
            raise ValueError("down")

        web.worker_admin = down
        try:
            fb = web.hw_packages_model_get(cfg)
        finally:
            web.worker_admin = orig_admin
        self.assertTrue(fb["cached"])
        self.assertEqual(fb["active_model"], "openai/gpt-5.4-mini")

        with self.assertRaises(ValueError) as cm:
            web.hw_package_create_and_open(
                cfg, "meb-hw1", SAMPLE_PKG, 5, 5,
                trial_text_sha256="0" * 64)
        self.assertEqual(str(cm.exception),
                         "Package text changed after the trial run. "
                         "Please re-run the trial before publishing.")


if __name__ == "__main__":
    unittest.main()
