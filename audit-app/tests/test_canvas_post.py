#!/usr/bin/env python3
"""Tests for the Canvas assignment posting helpers in canvas.py
(merge_besttake_link_block, create_canvas_assignment,
update_canvas_assignment) used by web.post_package_to_canvas.

Plain unittest: python3 -m unittest discover -s tests
-p "test_canvas_post.py" (from audit-app/).
The HTTP layer is faked at urllib.request.urlopen, so the real
web.http_json_write request construction is exercised.
"""

import json
import sys
import unittest
import urllib.request
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import web  # noqa: E402,F401  (production import order: web first,
# canvas re-exports through it)
import canvas  # noqa: E402

CFG = {"canvas_base_url": "https://canvas.example.edu/",
       "canvas_token": "tok123"}
BASE = "https://canvas.example.edu/api/v1"
LINK = ("https://best-take.pages.dev/?w=https%3A%2F%2F"
        "hw-grading.example.workers.dev&pkg=demo+v1&ph=abc123"
        "&course=DEMO&asg=Mixing")
LINK2 = LINK.replace("abc123", "def456")

# The recovered canvas.py delimits its block with these literal markers
# (it exports no LINK_BLOCK_* constants) and HTML-escapes the URL it
# embeds, so the tests assert against the literals and escaped forms.
import html as _html  # noqa: E402

LINK_BLOCK_START = "<!-- besttake-link:start -->"
LINK_BLOCK_END = "<!-- besttake-link:end -->"
ESC_LINK = _html.escape(LINK, quote=True)
ESC_LINK2 = _html.escape(LINK2, quote=True)


class _FakeResponse:
    def __init__(self, payload):
        self._body = json.dumps(payload).encode("utf-8")

    def read(self):
        return self._body

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class MergeBesttakeLinkBlockTests(unittest.TestCase):
    def test_empty_input(self):
        for empty in ("", None):
            out = canvas.merge_besttake_link_block(empty, LINK)
            self.assertEqual(out.count(LINK_BLOCK_START), 1)
            self.assertEqual(out.count(LINK_BLOCK_END), 1)
            self.assertIn(f'<a href="{ESC_LINK}"', out)

    def test_appended_to_existing_html_preserving_it(self):
        html = "<p>Instructor notes.</p>\n<p>Read chapter 4.</p>"
        out = canvas.merge_besttake_link_block(html, LINK, asg="Mixing")
        self.assertTrue(out.startswith(html))
        self.assertIn(f'<a href="{ESC_LINK}"', out)
        self.assertIn("Mixing", out)
        self.assertEqual(out.count(LINK_BLOCK_START), 1)

    def test_rerun_replaces_block_and_keeps_surroundings(self):
        before = "<p>Before.</p>"
        after = "<p>After.</p>"
        first = (canvas.merge_besttake_link_block(before, LINK)
                 + "\n" + after)
        second = canvas.merge_besttake_link_block(first, LINK2)
        self.assertEqual(second.count(LINK_BLOCK_START), 1)
        self.assertEqual(second.count(LINK_BLOCK_END), 1)
        self.assertIn(ESC_LINK2, second)
        self.assertNotIn(ESC_LINK, second.replace(ESC_LINK2, ""))
        self.assertTrue(second.startswith(before))
        self.assertTrue(second.endswith(after))


class _HttpCapture:
    def __init__(self, payload=None):
        self.requests = []
        self.payload = payload or {"id": 42}

    def __call__(self, req, timeout=None):
        self.requests.append(req)
        return _FakeResponse(self.payload)

    @property
    def req(self):
        assert len(self.requests) == 1
        return self.requests[0]

    def body(self):
        return json.loads(self.req.data.decode("utf-8"))


class CreateCanvasAssignmentTests(unittest.TestCase):
    def test_minimal_payload(self):
        cap = _HttpCapture({"id": 7, "name": "Mixing"})
        with mock.patch.object(urllib.request, "urlopen", cap):
            res = canvas.create_canvas_assignment(
                CFG, 99, "Mixing", "<p>desc</p>")
        self.assertEqual(res, {"id": 7, "name": "Mixing"})
        self.assertEqual(cap.req.full_url,
                         f"{BASE}/courses/99/assignments")
        self.assertEqual(cap.req.get_method(), "POST")
        self.assertEqual(cap.req.headers.get("Authorization"),
                         "Bearer tok123")
        self.assertEqual(cap.body(), {"assignment": {
            "name": "Mixing",
            "description": "<p>desc</p>",
            "submission_types": ["online_upload"],
            "allowed_extensions": ["zip"],
            "published": False,
        }})

    def test_full_payload(self):
        cap = _HttpCapture()
        with mock.patch.object(urllib.request, "urlopen", cap):
            canvas.create_canvas_assignment(
                CFG, 99, "Mixing", "d", due_at="2027-01-10T05:00:00Z",
                lock_at="2027-01-12T05:00:00Z", points_possible=10,
                published=True)
        body = cap.body()["assignment"]
        self.assertEqual(body["due_at"], "2027-01-10T05:00:00Z")
        self.assertEqual(body["lock_at"], "2027-01-12T05:00:00Z")
        self.assertEqual(body["points_possible"], 10)
        self.assertIs(body["published"], True)


class UpdateCanvasAssignmentTests(unittest.TestCase):
    def test_description_only_by_default(self):
        cap = _HttpCapture({"id": 42})
        with mock.patch.object(urllib.request, "urlopen", cap):
            res = canvas.update_canvas_assignment(
                CFG, 99, 42, "<p>new</p>")
        self.assertEqual(res, {"id": 42})
        self.assertEqual(cap.req.full_url,
                         f"{BASE}/courses/99/assignments/42")
        self.assertEqual(cap.req.get_method(), "PUT")
        self.assertEqual(cap.req.headers.get("Authorization"),
                         "Bearer tok123")
        self.assertEqual(cap.body(),
                         {"assignment": {"description": "<p>new</p>"}})

    def test_non_none_optionals_only(self):
        cap = _HttpCapture()
        with mock.patch.object(urllib.request, "urlopen", cap):
            canvas.update_canvas_assignment(
                CFG, 99, 42, "d", due_at="2027-01-10T05:00:00Z",
                points_possible=5, published=False)
        body = cap.body()["assignment"]
        self.assertEqual(body, {"description": "d",
                                "due_at": "2027-01-10T05:00:00Z",
                                "points_possible": 5,
                                "published": False})
        self.assertNotIn("lock_at", body)


if __name__ == "__main__":
    unittest.main()
