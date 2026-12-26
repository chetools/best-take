"""Tests for the P18 Review and Push to Canvas flow in web.py/canvas.py.

All Canvas HTTP is faked at the web module boundary; nothing here
touches a live Canvas instance.
Run: python3 -B -m unittest tests.test_p18_canvas_push
(from audit-app/, or discover from audit-app/tests/)."""
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

APP_DIR = Path(__file__).resolve().parent.parent
if str(APP_DIR) not in sys.path:
    sys.path.insert(0, str(APP_DIR))

import canvas  # noqa: E402
import web  # noqa: E402


def _cfg(td):
    return {"data_dir": td,
            "canvas_base_url": "https://canvas.example.edu",
            "canvas_token": "tok"}


def _subs():
    return [
        {"id": 1, "user_id": 777, "workflow_state": "submitted",
         "attempt": 1, "score": 5, "excused": False,
         "user": {"id": 777, "name": "Sev, Four",
                  "sortable_name": "Sev, Four"}, "attachments": []},
        {"id": 2, "user_id": 555, "workflow_state": "submitted",
         "attempt": 1, "score": None, "excused": False,
         "user": {"id": 555, "name": "Fiv, Five",
                  "sortable_name": "Fiv, Five"}, "attachments": []},
        {"id": 3, "user_id": 888, "workflow_state": "submitted",
         "attempt": 1, "score": 8, "excused": False,
         "user": {"id": 888, "name": "Eig, Eight",
                  "sortable_name": "Eig, Eight"}, "attachments": []},
        {"id": 4, "user_id": 999, "workflow_state": "submitted",
         "attempt": 1, "score": None, "excused": True,
         "user": {"id": 999, "name": "Nin, Nine",
                  "sortable_name": "Nin, Nine"}, "attachments": []},
    ]


class PushPlanTests(unittest.TestCase):
    def _seed(self, td, points=10):
        cfg = _cfg(td)
        finals = {"101_202_777": {"score": 8, "source": "teacher"},
                  "101_202_555": {"score": 6, "source": "teacher"},
                  "101_202_888": {"score": 8, "source": "teacher"},
                  "101_202_999": {"score": 4, "source": "teacher"}}
        (Path(td) / "final-grades.json").write_text(json.dumps(finals))
        subs = _subs()
        patches = [
            mock.patch.object(
                web, "fetch_assignment_for",
                lambda c, cid, aid: {"name": "HW1",
                                     "points_possible": points,
                                     "grading_type": "points",
                                     "post_manually": True}),
            mock.patch.object(web, "fetch_submissions_for",
                              lambda c, cid, aid: subs),
            mock.patch.object(web, "fetch_roster_maps",
                              lambda c, cid=None: {}),
        ]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)
        return cfg, subs

    def test_plan_shows_only_changed_rows_with_defaults(self):
        with tempfile.TemporaryDirectory() as td:
            cfg, _subs_ = self._seed(td)
            plan = web.build_canvas_push_plan(cfg, 101, 202)
            by_id = {r["ID"]: r for r in plan["rows"]}
            # 888 is unchanged (8 in Canvas, 8 new); omitted.
            self.assertNotIn("888", by_id)
            self.assertEqual(plan["omitted_unchanged_or_blank"], 1)
            # 777 replaces a Canvas grade: starts unticked.
            self.assertTrue(by_id["777"]["overwrite"])
            self.assertFalse(by_id["777"]["checked"])
            self.assertEqual(by_id["777"]["old_score"], 5)
            self.assertEqual(by_id["777"]["new_score"], 8)
            # 555 has no Canvas grade yet: ticked by default.
            self.assertTrue(by_id["555"]["checked"])
            # 999 is excused: shown but unticked.
            self.assertTrue(by_id["999"]["excused"])
            self.assertFalse(by_id["999"]["checked"])
            self.assertTrue(plan["confirm_token"])
            self.assertTrue(any("post grades manually" in w
                                for w in plan["warnings"]))

    def test_plan_warns_when_points_possible_is_zero(self):
        with tempfile.TemporaryDirectory() as td:
            cfg, _subs_ = self._seed(td, points=0)
            plan = web.build_canvas_push_plan(cfg, 101, 202)
            self.assertTrue(any("Points possible is 0" in w
                                for w in plan["warnings"]))

    def test_push_requires_matching_confirm_token(self):
        with tempfile.TemporaryDirectory() as td:
            cfg, _subs_ = self._seed(td)
            web.build_canvas_push_plan(cfg, 101, 202)
            with self.assertRaises(ValueError):
                web.push_grades_to_canvas(cfg, 101, 202, ["555"],
                                          "wrong-token")

    def test_push_backs_up_writes_and_reads_back(self):
        with tempfile.TemporaryDirectory() as td:
            cfg, subs = self._seed(td)
            plan = web.build_canvas_push_plan(cfg, 101, 202)

            def fake_bulk(c, cid, aid, grades):
                for sub in subs:
                    if str(sub["user_id"]) in grades:
                        sub["score"] = float(grades[str(sub["user_id"])])
                return {"url": "https://canvas.example.edu/api/v1/progress/1"}

            with mock.patch.object(web, "update_canvas_grades_bulk",
                                   side_effect=fake_bulk), \
                    mock.patch.object(web, "fetch_canvas_progress",
                                      return_value={"workflow_state": "completed"}):
                out = web.push_grades_to_canvas(
                    cfg, 101, 202, ["555", "777"], plan["confirm_token"])
            self.assertEqual(out["pushed"], ["555", "777"])
            self.assertEqual(sorted(out["verified"]), ["555", "777"])
            self.assertEqual(out["mismatched"], [])
            self.assertEqual(out["progress_state"], "completed")
            backups = list((Path(td) / "gradebook" / "backups").glob("*"))
            kinds = sorted(p.suffix for p in backups)
            self.assertEqual(kinds, [".csv", ".json"])


class BulkApiTests(unittest.TestCase):
    def test_bulk_update_payload_shape(self):
        cfg = _cfg("/tmp")
        seen = {}

        def fake_write(url, method, payload, token):
            seen.update(url=url, method=method, payload=payload, token=token)
            return {"id": 1, "workflow_state": "queued"}

        with mock.patch.object(web, "http_json_write",
                               side_effect=fake_write):
            out = canvas.update_canvas_grades_bulk(cfg, 101, 202, {777: 8})
        self.assertEqual(seen["method"], "POST")
        self.assertIn("/courses/101/assignments/202/submissions/update_grades",
                      seen["url"])
        self.assertEqual(seen["payload"],
                         {"grade_data": {"777": {"posted_grade": "8"}}})
        self.assertEqual(out["workflow_state"], "queued")


if __name__ == "__main__":
    unittest.main()
