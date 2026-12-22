"""6-Check Live-User Audit for Teacher Audit v90 (deterministic local mock Canvas + Demo fixture).

Covers:
  Check 1: Startup & auto-pass efficiency (single-pass Canvas scan, dead YouTube tombstone + backoff,
           per-course auto_sync skip, collapsed unchanged assignment logs).
  Check 2: Dirty-state & mutation invariants (Test Student never overwrites demo display names,
           Wipe Sandbox disabled at 0, SEL dead-key pruning in localStorage).
  Check 3: Concurrency & live progress (_AUTO_LOCK queues follow-up pass via _AUTO_PENDING_KICK,
           async demo job reports live done/total/remaining + 4-worker parallel delete).
  Check 4: Time marks workflow (collision-free mark_id at identical timestamp, last_modified vs
           exported_at freshness, selective /api/marks/export with Course, Homework, Email, and
           clickable https://youtu.be/<id>?t=<sec> links, plus submissions_view marks metadata).
  Check 5: Clean User-Facing UI Copy banlist across all teacher templates (zero developer/ticket
           jargon; Teacher Invite Code naming).
  Check 6: Layout & CSS invariants (2-column masonry #gbtargets, Excel-like column filter triggers,
           selective Copy/Export marks controls, valid JS syntax across all templates).
"""

import pathlib
import re
import subprocess
import sys
import tempfile
import threading
import time
from unittest import mock

AUDIT_APP = pathlib.Path(__file__).resolve().parent.parent
if str(AUDIT_APP) not in sys.path:
    sys.path.insert(0, str(AUDIT_APP))

import demo_mode
import state
import web


def _cfg(tmp_path):
    return {
        "data_dir": str(tmp_path),
        "canvas_base_url": "https://canvas.mock.local",
        "canvas_token": "mock-token-123",
    }


# ---------------------------------------------------------------------------
# Check 1: Startup & Auto-Pass Efficiency
# ---------------------------------------------------------------------------
def test_check1_single_pass_scan_and_auto_sync_and_collapsed_log(tmp_path):
    cfg = _cfg(tmp_path)
    state.set_course_auto_sync(cfg, 202, False)

    targets = [
        {"course_id": 101, "course_name": "Sandbox 001", "assignment_id": 1001, "assignment_name": "HW1"},
        {"course_id": 101, "course_name": "Sandbox 001", "assignment_id": 1002, "assignment_name": "HW2"},
        {"course_id": 202, "course_name": "Paused Course", "assignment_id": 2001, "assignment_name": "HW3"},
    ]
    fetch_calls = []

    def fake_fetch(c, cid, aid):
        fetch_calls.append((cid, aid))
        return [{"user_id": 42, "attachments": [{"filename": "sub.zip", "url": "http://mock/sub.zip"}]}]

    log_lines = []

    def fake_dl(c, target, cached_subs=None, quiet_unchanged=False):
        assert cached_subs is not None, "auto_pipeline must pass cached_subs (single-pass scan)"
        assert quiet_unchanged is True
        return [{"key": f"{target['course_id']}_{target['assignment_id']}_42", "skipped": True}]

    web.invalidate_scan_cache()
    with mock.patch.object(web, "scan_targets", return_value=targets), \
         mock.patch.object(web, "fetch_submissions_for", side_effect=fake_fetch), \
         mock.patch.object(web, "download_target", side_effect=fake_dl), \
         mock.patch.object(web, "wall_students", return_value=[]), \
         mock.patch.object(web, "queue_missing_proxies", return_value=0), \
         mock.patch.object(web, "log_activity", side_effect=lambda kind, msg: log_lines.append((kind, msg))):
        web.auto_pipeline(
            cfg,
            checks_fn=lambda *a, **kw: {"checked": 0, "errors": 0, "total": 0},
            video_fn=lambda *a, **kw: None,
        )

    # Course 202 is auto_sync=False so only 101's 2 assignments are fetched — and each ONCE.
    assert sorted(fetch_calls) == [(101, 1001), (101, 1002)]
    assert any("unchanged" in msg.lower() and "2 assignment" in msg.lower() for _, msg in log_lines), log_lines


def test_check1_dead_youtube_tombstone_and_backoff(tmp_path):
    cfg = _cfg(tmp_path)
    vid = "dQw4w9WgXcQ"
    assert not state.is_video_failure_suppressed(cfg, vid)
    state.record_video_failure(cfg, vid, "ERROR: [youtube] Video unavailable")
    assert state.is_video_failure_suppressed(cfg, vid)
    store = state.failed_videos_store(cfg)
    assert store[vid]["permanent"] is True
    assert store[vid]["count"] == 1
    state.clear_video_failure(cfg, vid)
    assert not state.is_video_failure_suppressed(cfg, vid)


# ---------------------------------------------------------------------------
# Check 2: Dirty-State & Mutation Invariants
# ---------------------------------------------------------------------------
def test_check2_test_student_never_overwrites_demo_display_name(tmp_path):
    cfg = _cfg(tmp_path)
    key = "101_1001_4642940"
    state.update_package_index(cfg, [{
        "key": key,
        "user_id": 4642940,
        "user_name": "Alex Rivera (Demo)",
        "course_id": 101,
        "course_name": "Sandbox 001",
        "assignment_id": 1001,
        "assignment_name": "Demo Thermo HW2",
    }])
    # Simulate Canvas sync returning "Test Student"
    state.update_package_index(cfg, [{
        "key": key,
        "user_id": 4642940,
        "user_name": "Test Student",
        "course_id": 101,
        "course_name": "Sandbox 001",
        "assignment_id": 1001,
        "assignment_name": "Demo Thermo HW2",
    }])
    idx = state.package_index(cfg)
    assert idx[key]["user_name"] == "Alex Rivera (Demo)"


def test_check2_wipe_disabled_at_zero_and_sel_pruning_wired():
    page_html = (AUDIT_APP / "templates" / "page.html").read_text(encoding="utf-8")
    assert "wipeBtn.disabled=(totalAsgs<=0)" in page_html
    assert "function pruneDeadSel()" in page_html
    assert "pruneDeadSel();" in page_html
    assert "_fmtSandboxLabel" in page_html


# ---------------------------------------------------------------------------
# Check 3: Concurrency & Live Progress
# ---------------------------------------------------------------------------
def test_check3_auto_lock_contention_queues_followup_kick():
    web._AUTO_PENDING_KICK = False
    acquired = web._AUTO_LOCK.acquire(blocking=False)
    assert acquired
    try:
        web.kick_auto("Demo Mode enabled")
        assert web._AUTO_PENDING_KICK is True
    finally:
        web._AUTO_LOCK.release()
        web._AUTO_PENDING_KICK = False


def test_check3_demo_job_live_progress_and_parallel_delete(tmp_path):
    cfg = _cfg(tmp_path)

    def fake_wipe(c, course_id=None, progress_cb=None):
        if progress_cb:
            progress_cb(0, 4, "Deleting assignments...")
            progress_cb(2, 4, "Deleting assignments...")
            progress_cb(4, 4, "Done")
        return {"deleted_count": 4, "course_name": "Sandbox 001", "errors": []}

    with mock.patch.object(demo_mode, "demo_mode_wipe_sandbox", side_effect=fake_wipe), \
         mock.patch.object(web, "invalidate_scan_cache"):
        r = web.start_demo_job(cfg, "wipe", 101)
        assert r["started"] is True
        deadline = time.time() + 5.0
        while time.time() < deadline:
            st = web.demo_job_status()
            if not st["running"]:
                break
            time.sleep(0.02)
        final = web.demo_job_status()
        assert final["running"] is False
        assert final["error"] is None
        assert final["result"]["deleted_count"] == 4
        assert final["remaining"] == 0

    # Verify 4-worker parallel delete helper works deterministically
    deleted_paths = []
    lock = threading.Lock()

    def fake_req(method, path):
        assert method == "DELETE"
        with lock:
            deleted_paths.append(path)
        return {}

    cb_ticks = []
    asgs = [{"id": i, "name": f"Asg {i}"} for i in range(1, 7)]
    deleted, errs = demo_mode._parallel_delete_assignments(
        fake_req, 101, asgs, progress_cb=lambda d, t, l: cb_ticks.append((d, t))
    )
    assert len(deleted) == 6
    assert errs == []
    assert len(deleted_paths) == 6
    assert cb_ticks[-1] == (6, 6)


# ---------------------------------------------------------------------------
# Check 4: Time Marks Workflow
# ---------------------------------------------------------------------------
def test_check4_marks_unique_id_freshness_and_selective_export(tmp_path):
    cfg = _cfg(tmp_path)
    key = "101_1001_4642940"
    state.update_package_index(cfg, [{
        "key": key,
        "user_id": 4642940,
        "user_name": "Maya Patel (Demo)",
        "email": "maya.patel@example.edu",
        "course_id": 101,
        "course_name": "Sandbox 001",
        "assignment_id": 1001,
        "assignment_name": "Demo MEB HW1",
    }])

    # Add two marks at the EXACT same timestamp (t=75.0)
    state.add_mark_entry(cfg, key, "Maya Patel (Demo)", "maya.patel@example.edu", 75.0, "First note at 1:15")
    st = state.add_mark_entry(cfg, key, "Maya Patel (Demo)", "maya.patel@example.edu", 75.0, "Second note at 1:15")
    m1, m2 = st[key]["marks"][0], st[key]["marks"][1]
    assert m1["mark_id"] and m2["mark_id"] and m1["mark_id"] != m2["mark_id"]

    # Edit only m2 by mark_id -> m1 untouched
    state.update_mark_note(cfg, key, mark_id=m2["mark_id"], note="Updated second note")
    store = state.marks_store(cfg)
    notes = {m["mark_id"]: m["note"] for m in store[key]["marks"]}
    assert notes[m1["mark_id"]] == "First note at 1:15"
    assert notes[m2["mark_id"]] == "Updated second note"

    # Delete only m1 by mark_id -> m2 survives
    state.delete_mark_entry(cfg, key, mark_id=m1["mark_id"])
    store = state.marks_store(cfg)
    assert len(store[key]["marks"]) == 1
    assert store[key]["marks"][0]["mark_id"] == m2["mark_id"]
    assert store[key].get("last_modified")

    # Selective export with YouTube ?t= link + stamps exported_at
    meta = {
        key: {
            "user_name": "Maya Patel (Demo)",
            "email": "maya.patel@example.edu",
            "course_name": "Sandbox 001",
            "assignment_name": "Demo MEB HW1",
            "youtube_id": "abcDEF12345",
        }
    }
    txt = state.marks_export_text(cfg, keys=[key], meta_by_key=meta)
    assert "Maya Patel (Demo)" in txt
    assert "maya.patel@example.edu" in txt
    assert "Sandbox 001" in txt
    assert "Demo MEB HW1" in txt
    assert "https://youtu.be/abcDEF12345?t=75" in txt

    res = web.export_marks_selective(cfg, keys=[key])
    assert res["count"] == 1
    assert res["exported_at"] is not None
    assert res["marks"][key]["exported_at"] == res["exported_at"]


# ---------------------------------------------------------------------------
# Check 5: Clean User-Facing UI Copy Banlist
# ---------------------------------------------------------------------------
BANNED_UI_COPY = [
    "authoring drawer",
    "sized for 1-hour",
    "Full-Width Editor",
    "Close modal",
    "1-Click Account",
    "Colleague 1-Click",
    "Department Invite Code",
    "Read-only snapshot (immutable)",
    "Run 3-Case Haiku Trial",
    ".pre-demo-reset.bak",
    "8 signed demo ZIPs bundled",
    "stamped <code>[Best Take Demo v1]</code>",
]


def test_check5_clean_user_facing_ui_copy():
    tpl_dir = AUDIT_APP / "templates"
    for fn in sorted(tpl_dir.glob("*.html")):
        txt = fn.read_text(encoding="utf-8")
        for banned in BANNED_UI_COPY:
            assert banned.lower() not in txt.lower(), f"Banned UI jargon {banned!r} found in {fn.name}"

    pkg_html = (tpl_dir / "packages.html").read_text(encoding="utf-8")
    assert "Teacher Invite Code" in pkg_html


# ---------------------------------------------------------------------------
# Check 6: Layout, CSS & JS Syntax Invariants
# ---------------------------------------------------------------------------
def test_check6_layout_css_and_js_syntax():
    tpl_dir = AUDIT_APP / "templates"
    page_html = (tpl_dir / "page.html").read_text(encoding="utf-8")
    assert "#gbtargets{column-count:2;column-gap:14px}" in page_html
    assert 'class="th-flt"' in page_html
    assert 'id="copymarksbtn"' in page_html
    assert 'id="exportmarksbtn"' in page_html
    assert 'id="marksmenubtn"' in page_html
    assert 'id="marksmenu"' in page_html
    assert 'aria-controls="marksmenu"' in page_html
    assert ".marks-menu[hidden]" in page_html
    assert "closeMarksMenu" in page_html
    _order = [page_html.index(x) for x in (
        'id="marksmenubtn"', 'id="marksmenu"', 'id="copymarksbtn"',
        'id="exportmarksbtn"', 'id="selinvert"', 'id="selclear"')]
    assert _order == sorted(_order)
    for _fn in ("page.html", "wall.html", "cleanup.html",
                "packages.html"):
        assert "/api/heartbeat" in (tpl_dir / _fn).read_text(
            encoding="utf-8"), _fn
    assert "mark-pill" in page_html

    # Validate every inline <script> block with Node
    for fn in sorted(tpl_dir.glob("*.html")):
        txt = fn.read_text(encoding="utf-8")
        for idx, sc in enumerate(re.findall(r"<script[^>]*>(.*?)</script>", txt, flags=re.S | re.I)):
            if not sc.strip():
                continue
            with tempfile.NamedTemporaryFile("w", suffix=".js", delete=False) as tf:
                tf.write(sc)
                tf_path = tf.name
            try:
                res = subprocess.run(["node", "--check", tf_path], capture_output=True, text=True)
                assert res.returncode == 0, f"JS syntax error in {fn.name} #{idx}: {res.stderr}"
            finally:
                pathlib.Path(tf_path).unlink(missing_ok=True)
