#!/usr/bin/env python3
"""On-disk JSON state for the teacher audit app (BT-5 Phase C split).

Extracted from web.py (2026-12-13): the state-file helpers, the
package index, the results/finals stores, the examined store and
the video-wall time marks. Names and signatures are unchanged;
web.py re-exports them, so existing callers and tests are
unaffected. Python 3 standard library only.
"""

import json
import os
import threading
from datetime import datetime, timezone

import audit

_LOCK_GUARD = threading.Lock()
_FILE_LOCKS: dict[str, threading.Lock] = {}


def _file_lock(path) -> threading.Lock:
    key = str(os.path.abspath(str(path)))
    with _LOCK_GUARD:
        lock = _FILE_LOCKS.get(key)
        if lock is None:
            lock = threading.Lock()
            _FILE_LOCKS[key] = lock
        return lock

# ---------------------------------------------------------------- state

def _state_file(cfg, name):
    return audit.data_dir(cfg) / name


def read_json_file(path, fallback):
    if path.exists():
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except (ValueError, OSError):
            return fallback
    return fallback


def write_json_atomic(path, obj):
    """Write JSON via a per-file lock + unique temp file + atomic rename,
    so concurrent threads on Windows/macOS never collide on a shared .tmp
    filename or expose a truncated file."""
    lock = _file_lock(path)
    with lock:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_name(
            f"{path.name}.{os.getpid()}.{threading.get_ident()}.tmp")
        tmp.write_text(json.dumps(obj, indent=2), encoding="utf-8")
        os.replace(tmp, path)


def package_index(cfg):
    """Locally stored names and labels: {unit key: {user_name,
    course_id, course_name, assignment_id, assignment_name}},
    written whenever Canvas data is seen (see
    update_package_index). Disk-only views — the Cleanup page
    above all — read this instead of asking Canvas: cleanup is
    about local files and must not depend on the network, and
    the names of already-downloaded packages do not change."""
    return read_json_file(_state_file(cfg, "package-index.json"), {})


def update_package_index(cfg, rows):
    idx = package_index(cfg)
    changed = False
    for r in rows:
        key = r.get("key")
        if not key:
            continue
        entry = {"user_name": r.get("user_name"),
                 "course_id": r.get("course_id"),
                 "course_name": r.get("course_name"),
                 "assignment_id": r.get("assignment_id"),
                 "assignment_name": r.get("assignment_name"),
                 # Carried since v31 so the local-first prefill can
                 # show the submitted date without asking Canvas.
                 "submitted_at": r.get("submitted_at")}
        if idx.get(key) != entry:
            idx[key] = entry
            changed = True
    if changed:
        write_json_atomic(_state_file(cfg, "package-index.json"),
                          idx)
    return idx


def results_store(cfg):
    return read_json_file(_state_file(cfg, "audit-results.json"), {})


def finals_store(cfg):
    return read_json_file(_state_file(cfg, "final-grades.json"), {})


# ---------------------------------------------------------------- examined
#
# The teacher's work is examining the videos. A student counts as
# examined when the teacher hovers the wall tile (its audio plays),
# opens the zoom view, or ticks the Examined box in the submissions
# list. Unexamined students are marked and sorted first in both the
# list and the wall.

def examined_store(cfg):
    return read_json_file(_state_file(cfg, "examined.json"), {})


def set_examined(cfg, uid, examined, via="manual"):
    path = _state_file(cfg, "examined.json")
    with _file_lock(path):
        store = read_json_file(path, {})
        if examined:
            store[str(uid)] = {"at": datetime.now(timezone.utc).isoformat(),
                               "via": via}
        else:
            store.pop(str(uid), None)
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_name(
            f"{path.name}.{os.getpid()}.{threading.get_ident()}.tmp")
        tmp.write_text(json.dumps(store, indent=2), encoding="utf-8")
        os.replace(tmp, path)
        return store


# ---------------------------------------------------------------- time marks

def marks_store(cfg):
    return read_json_file(_state_file(cfg, "marks.json"), {})


def save_marks(cfg, store):
    write_json_atomic(_state_file(cfg, "marks.json"), store)


# ---------------------------------------------------------------- archived & pruned videos (C2/C4)

def archived_assignments_store(cfg):
    return read_json_file(_state_file(cfg, "archived-assignments.json"), {})


def set_assignment_archived(cfg, course_id, assignment_id, archived):
    path = _state_file(cfg, "archived-assignments.json")
    key = f"{course_id}:{assignment_id}"
    with _file_lock(path):
        store = read_json_file(path, {})
        if archived:
            store[key] = {"at": datetime.now(timezone.utc).isoformat()}
        else:
            store.pop(key, None)
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_name(
            f"{path.name}.{os.getpid()}.{threading.get_ident()}.tmp")
        tmp.write_text(json.dumps(store, indent=2), encoding="utf-8")
        os.replace(tmp, path)
        return store


def pruned_videos_store(cfg):
    return read_json_file(_state_file(cfg, "pruned-videos.json"), {})


def record_pruned_videos(cfg, entries):
    """entries: iterable of (unit_key, youtube_video_id)."""
    path = _state_file(cfg, "pruned-videos.json")
    with _file_lock(path):
        store = read_json_file(path, {})
        now = datetime.now(timezone.utc).isoformat()
        for key, vid in entries:
            store[str(key)] = {"video_id": str(vid or ""), "at": now}
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_name(
            f"{path.name}.{os.getpid()}.{threading.get_ident()}.tmp")
        tmp.write_text(json.dumps(store, indent=2), encoding="utf-8")
        os.replace(tmp, path)
        return store


def _mmss(t):
    t = int(round(float(t)))
    return f"{t // 60}:{t % 60:02d}"


def marks_text(cfg):
    """The combined marks file: grouped by student (name, email),
    marks in time order, each as mm:ss (percent of the take)."""
    store = marks_store(cfg)
    lines = ["Video wall time marks",
             "Exported " + datetime.now().astimezone().strftime(
                 "%Y-%m-%d %H:%M %Z"), ""]
    groups = sorted(store.values(),
                    key=lambda g: (g.get("name") or "").lower())
    if not groups:
        lines.append("(no marks yet)")
    for g in groups:
        head = g.get("name") or "(unknown student)"
        if g.get("email"):
            head += f" <{g['email']}>"
        lines.append(f"== {head} ==")
        for m in sorted(g.get("marks") or [], key=lambda m: m["t"]):
            entry = "  " + _mmss(m["t"])
            if m.get("note"):
                entry += f" - {m['note']}"
            lines.append(entry)
        lines.append("")
    return "\n".join(lines)


