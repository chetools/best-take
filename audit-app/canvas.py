#!/usr/bin/env python3
"""Canvas API access for the teacher audit app (BT-5 Phase C split).

Extracted from web.py (2026-12-13). Functions keep their original
names and signatures; web.py re-exports them, so existing callers
and tests/test_web.py (which monkeypatches web.http_json and
web.http_bytes) are unaffected: the HTTP helpers are resolved
through the web module at call time, never bound at import time.
Python 3 standard library only.
"""

import web as _web  # resolved lazily by Python at call time via _http_json/_http_bytes


def _http_json(url, token=None, params=None):
    return _web.http_json(url, token=token, params=params)


def _http_bytes(url, token=None):
    return _web.http_bytes(url, token=token)


# ---------------------------------------------------------------- canvas

def api_base(cfg):
    return cfg["canvas_base_url"].rstrip("/") + "/api/v1"


def fetch_courses(cfg):
    """Courses the scan considers — all active courses, plus sandbox
    courses (the teacher's direction, 2026-11-08, superseding the
    same day's published-only rule). Active enrollments are
    requested. Every course is returned except a deleted one:
    since v18 the Setup page lists all of them with checkboxes,
    so unpublished courses are shown (badged) rather than hidden —
    which is also how the teacher can see that a course exists but
    is not being scanned, and why."""
    rows = _http_json(f"{_web.api_base(cfg)}/courses",
                     token=cfg["canvas_token"],
                     params={"per_page": 100,
                             "enrollment_state": "active",
                             "state[]": ["available", "completed",
                                         "unpublished"]})
    out = []
    for c in rows:
        if c.get("workflow_state") == "deleted":
            continue
        if not (c.get("name") or c.get("course_code")):
            continue
        out.append({"id": c["id"],
                    "name": c.get("name") or c.get("course_code")
                    or str(c["id"]),
                    "course_code": c.get("course_code"),
                    "workflow_state": c.get("workflow_state"),
                    "enrollments": c.get("enrollments") or []})
    return out


def course_role(c):
    """"teacher", "ta", another enrolment type, or None when Canvas
    did not report the user's enrolments for the course."""
    types = [(e.get("type") or "").lower()
             for e in c.get("enrollments") or []]
    roles = [(e.get("role") or "") for e in c.get("enrollments") or []]
    if "teacher" in types or "TeacherEnrollment" in roles:
        return "teacher"
    if "ta" in types or "TaEnrollment" in roles:
        return "ta"
    return types[0] if types else None


def course_sandbox(c):
    return "sandbox" in ((c.get("name") or "") + " "
                         + (c.get("course_code") or "")).lower()


def course_published(c):
    return c.get("workflow_state") in ("available", "completed")


def course_auto(c):
    """Auto-checked in the Setup course list: the user is a teacher
    or TA/grader in the course, and the course is published — or a
    sandbox course, which is included in any state (sandbox
    courses are often left unpublished). A course whose enrolments
    Canvas did not report counts as a teaching course, as before:
    dropping a real course silently would be worse than scanning
    an extra one."""
    role = _web.course_role(c)
    if role is not None and role not in ("teacher", "ta"):
        return False
    return _web.course_published(c) or _web.course_sandbox(c)


def teaching_courses(cfg):
    """The automatically scanned courses (see course_auto)."""
    return [c for c in _web.fetch_courses(cfg) if _web.course_auto(c)]


def scan_courses(cfg):
    """The courses a pass actually scans: the teacher's saved
    checkbox selection when one exists in the config, otherwise
    the automatic set (teaching_courses)."""
    wanted = cfg.get("course_ids")
    courses = _web.fetch_courses(cfg)
    if isinstance(wanted, list):
        ids = {int(x) for x in wanted}
        return [c for c in courses if c["id"] in ids]
    auto = {c["id"] for c in courses if _web.course_auto(c)}
    return [c for c in courses if c["id"] in auto]


def test_connection(cfg):
    if not cfg.get("canvas_token"):
        raise ValueError("no Canvas token saved yet (Setup step 1)")
    me = _http_json(f"{_web.api_base(cfg)}/users/self",
                   token=cfg["canvas_token"])
    return {"id": me.get("id"), "name": me.get("name")}


def fetch_assignments(cfg, course_id):
    rows = _http_json(f"{_web.api_base(cfg)}/courses/{course_id}/assignments",
                     token=cfg["canvas_token"], params={"per_page": 100})
    return [{"id": a["id"], "name": a.get("name"),
             "points_possible": a.get("points_possible"),
             "published": a.get("published"),
             "submission_types": a.get("submission_types")}
            for a in rows]


def fetch_assignment(cfg):
    return _web.fetch_assignment_for(cfg, cfg.get("course_id"),
                                cfg.get("assignment_id"))


def fetch_assignment_for(cfg, course_id, assignment_id):
    return _http_json(
        f"{_web.api_base(cfg)}/courses/{course_id}"
        f"/assignments/{assignment_id}", token=cfg["canvas_token"])


def fetch_submissions_web(cfg):
    return _web.fetch_submissions_for(cfg, cfg.get("course_id"),
                                 cfg.get("assignment_id"))


def fetch_submissions_for(cfg, course_id, assignment_id):
    url = (f"{_web.api_base(cfg)}/courses/{course_id}"
           f"/assignments/{assignment_id}/submissions")
    return _http_json(url, token=cfg["canvas_token"],
                     params={"include[]": "user", "per_page": 100})


def fetch_submissions_for_history(cfg, course_id, assignment_id):
    """Submissions with their submission_history (v32): every
    attempt of each student, each history entry a submission
    object with its own attempt, submitted_at and attachments.
    On demand only — the ordinary fetch stays latest-only."""
    url = (f"{_web.api_base(cfg)}/courses/{course_id}"
           f"/assignments/{assignment_id}/submissions")
    return _http_json(url, token=cfg["canvas_token"],
                     params={"include[]": ["user", "submission_history"],
                             "per_page": 100})


def fetch_bytes_web(cfg, url):
    return _http_bytes(url, token=cfg["canvas_token"])


