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
import uuid
from datetime import datetime, timedelta, timezone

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
        prev = idx.get(key) or {}
        incoming_name = r.get("user_name")
        prev_name = prev.get("user_name")
        if (str(incoming_name or "").strip().lower() == "test student"
                and prev_name and str(prev_name).strip().lower() != "test student"):
            incoming_name = prev_name
        entry = {"user_name": incoming_name,
                 "course_id": r.get("course_id"),
                 "course_name": r.get("course_name"),
                 "assignment_id": r.get("assignment_id"),
                 "assignment_name": r.get("assignment_name"),
                 # Carried since v31 so the local-first prefill can
                 # show the submitted date without asking Canvas.
                 "submitted_at": r.get("submitted_at") or prev.get("submitted_at")}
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


# ---------------------------------------------------------------- marks v2 (mark_id, last_modified, exported_at)

def _now_iso():
    return datetime.now(timezone.utc).isoformat()


def _ensure_mark_ids(entry):
    changed = False
    for m in entry.get("marks") or []:
        if not m.get("mark_id"):
            m["mark_id"] = uuid.uuid4().hex[:12]
            changed = True
    return changed


def add_mark_entry(cfg, sid, name, email, t, note="", duration_s=0):
    path = _state_file(cfg, "marks.json")
    now = _now_iso()
    with _file_lock(path):
        store = read_json_file(path, {})
        entry = store.setdefault(str(sid), {
            "name": name or str(sid),
            "email": email or "",
            "marks": [],
        })
        _ensure_mark_ids(entry)
        entry["name"] = name or entry["name"]
        entry["email"] = email or entry.get("email") or ""
        entry["marks"].append({
            "mark_id": uuid.uuid4().hex[:12],
            "t": round(float(t), 2),
            "note": str(note or "").strip(),
            "created_at": now,
            "updated_at": now,
        })
        entry["marks"].sort(key=lambda m: m["t"])
        entry["last_modified"] = now
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_name(f"{path.name}.{os.getpid()}.{threading.get_ident()}.tmp")
        tmp.write_text(json.dumps(store, indent=2), encoding="utf-8")
        os.replace(tmp, path)
        return store


def update_mark_note(cfg, sid, note="", mark_id=None, t=None):
    path = _state_file(cfg, "marks.json")
    now = _now_iso()
    with _file_lock(path):
        store = read_json_file(path, {})
        entry = store.get(str(sid))
        if not entry:
            raise ValueError("no mark at that time for that student")
        _ensure_mark_ids(entry)
        changed = False
        marks = entry.get("marks") or []
        if mark_id:
            for m in marks:
                if m.get("mark_id") == str(mark_id):
                    m["note"] = str(note or "").strip()
                    m["updated_at"] = now
                    changed = True
                    break
        elif t is not None:
            tf = float(t)
            for m in marks:
                if abs(float(m["t"]) - tf) <= 0.01:
                    m["note"] = str(note or "").strip()
                    m["updated_at"] = now
                    changed = True
                    break
        if not changed:
            raise ValueError("no mark at that time for that student")
        entry["last_modified"] = now
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_name(f"{path.name}.{os.getpid()}.{threading.get_ident()}.tmp")
        tmp.write_text(json.dumps(store, indent=2), encoding="utf-8")
        os.replace(tmp, path)
        return store


def delete_mark_entry(cfg, sid, mark_id=None, t=None):
    path = _state_file(cfg, "marks.json")
    now = _now_iso()
    with _file_lock(path):
        store = read_json_file(path, {})
        sid_s = str(sid)
        if sid_s in store:
            entry = store[sid_s]
            _ensure_mark_ids(entry)
            marks = entry.get("marks") or []
            if mark_id:
                new_marks = [m for m in marks if m.get("mark_id") != str(mark_id)]
            elif t is not None:
                tf = float(t)
                removed = False
                new_marks = []
                for m in marks:
                    if not removed and abs(float(m["t"]) - tf) <= 0.01:
                        removed = True
                        continue
                    new_marks.append(m)
            else:
                new_marks = marks
            if not new_marks:
                del store[sid_s]
            else:
                entry["marks"] = new_marks
                entry["last_modified"] = now
            path.parent.mkdir(parents=True, exist_ok=True)
            tmp = path.with_name(f"{path.name}.{os.getpid()}.{threading.get_ident()}.tmp")
            tmp.write_text(json.dumps(store, indent=2), encoding="utf-8")
            os.replace(tmp, path)
        return store


def stamp_marks_exported(cfg, keys):
    path = _state_file(cfg, "marks.json")
    now = _now_iso()
    key_set = {str(k) for k in (keys or [])}
    with _file_lock(path):
        store = read_json_file(path, {})
        changed = False
        for k, entry in store.items():
            if not key_set or k in key_set:
                entry["exported_at"] = now
                changed = True
        if changed:
            path.parent.mkdir(parents=True, exist_ok=True)
            tmp = path.with_name(f"{path.name}.{os.getpid()}.{threading.get_ident()}.tmp")
            tmp.write_text(json.dumps(store, indent=2), encoding="utf-8")
            os.replace(tmp, path)
        return now


def marks_export_text(cfg, keys=None, meta_by_key=None):
    """Selective email-ready marks export with Course, Homework, Email, and YouTube ?t= links."""
    store = marks_store(cfg)
    meta = meta_by_key or {}
    key_filter = {str(k) for k in keys} if keys is not None else None
    lines = ["Video wall time marks",
             "Exported " + datetime.now().astimezone().strftime("%Y-%m-%d %H:%M %Z"), ""]
    items = []
    for sid, g in store.items():
        if key_filter is not None and str(sid) not in key_filter:
            continue
        if not (g.get("marks") or []):
            continue
        items.append((sid, g))
    items.sort(key=lambda pair: (pair[1].get("name") or "").lower())
    if not items:
        lines.append("(no marks in selection)")
        return "\n".join(lines)
    for sid, g in items:
        m_info = meta.get(str(sid)) or {}
        head = g.get("name") or m_info.get("user_name") or "(unknown student)"
        email = g.get("email") or m_info.get("email") or ""
        if email:
            head += f" <{email}>"
        course = m_info.get("course_name") or ""
        hw = m_info.get("assignment_name") or ""
        ctx = " / ".join(x for x in (course, hw) if x)
        if ctx:
            head += f" — {ctx}"
        lines.append(f"== {head} ==")
        yt_id = m_info.get("youtube_id") or ""
        for m in sorted(g.get("marks") or [], key=lambda x: x["t"]):
            sec = max(0, int(round(float(m["t"]))))
            entry = f"  {_mmss(m['t'])}"
            if m.get("note"):
                entry += f" - {m['note']}"
            if yt_id:
                entry += f"  (https://youtu.be/{yt_id}?t={sec})"
            lines.append(entry)
        lines.append("")
    return "\n".join(lines)


# ---------------------------------------------------------------- failed YouTube video cache (tombstone + backoff)

_PERMANENT_YT_PATTERNS = (
    "removed by the uploader",
    "video unavailable",
    "this video is no longer available",
    "account associated with this video has been terminated",
    "this video has been removed",
)
_BACKOFF_HOURS = (1, 6, 24)


def failed_videos_store(cfg):
    return read_json_file(_state_file(cfg, "failed-videos.json"), {})


def record_video_failure(cfg, video_id, error_text):
    vid = str(video_id or "").strip()
    if not vid:
        return {}
    err = str(error_text or "")
    low = err.lower()
    permanent = any(pat in low for pat in _PERMANENT_YT_PATTERNS)
    now_dt = datetime.now(timezone.utc)
    path = _state_file(cfg, "failed-videos.json")
    with _file_lock(path):
        store = read_json_file(path, {})
        prev = store.get(vid) or {}
        count = int(prev.get("count") or 0) + 1
        rec = {
            "permanent": permanent,
            "count": count,
            "error": err[:300],
            "last_at": now_dt.isoformat(),
        }
        if not permanent:
            hrs = _BACKOFF_HOURS[min(count - 1, len(_BACKOFF_HOURS) - 1)]
            rec["retry_after"] = (now_dt + timedelta(hours=hrs)).isoformat()
        store[vid] = rec
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_name(f"{path.name}.{os.getpid()}.{threading.get_ident()}.tmp")
        tmp.write_text(json.dumps(store, indent=2), encoding="utf-8")
        os.replace(tmp, path)
        return store


def clear_video_failure(cfg, video_id=None):
    path = _state_file(cfg, "failed-videos.json")
    with _file_lock(path):
        store = read_json_file(path, {})
        if video_id is None:
            store = {}
        else:
            store.pop(str(video_id), None)
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_name(f"{path.name}.{os.getpid()}.{threading.get_ident()}.tmp")
        tmp.write_text(json.dumps(store, indent=2), encoding="utf-8")
        os.replace(tmp, path)
        return store


def is_video_failure_suppressed(cfg, video_id):
    vid = str(video_id or "").strip()
    if not vid:
        return False
    rec = failed_videos_store(cfg).get(vid)
    if not rec:
        return False
    if rec.get("permanent"):
        return True
    ra = rec.get("retry_after")
    if not ra:
        return False
    try:
        until = datetime.fromisoformat(ra)
        if until.tzinfo is None:
            until = until.replace(tzinfo=timezone.utc)
        return datetime.now(timezone.utc) < until
    except ValueError:
        return False


# ---------------------------------------------------------------- per-course auto_sync toggle

def course_auto_sync_store(cfg):
    return read_json_file(_state_file(cfg, "course-auto-sync.json"), {})


def set_course_auto_sync(cfg, course_id, enabled):
    path = _state_file(cfg, "course-auto-sync.json")
    with _file_lock(path):
        store = read_json_file(path, {})
        store[str(course_id)] = bool(enabled)
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_name(f"{path.name}.{os.getpid()}.{threading.get_ident()}.tmp")
        tmp.write_text(json.dumps(store, indent=2), encoding="utf-8")
        os.replace(tmp, path)
        return store
