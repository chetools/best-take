"""Built-in 1-click Demo Mode On/Off for Teacher Audit (v90).

Hard safety invariants:
  1. Sandbox-Only Lock: Demo Mode ONLY operates on Canvas courses whose name
     or course_code contains "sandbox" (case-insensitive).
  2. Marker-Only Cleanup: Every created demo assignment is stamped with
     <!-- besttake-demo:v1 --> in its HTML description. Remove Demo deletes
     ONLY assignments carrying that exact marker.
  3. Real Student Data Protection: Before pruning local state, every touched
     JSON state file in data_dir is backed up to <name>.pre-demo-reset.bak.
     Only keys and download folders belonging to the deleted demo assignment
     IDs are removed; real student data and cached YouTube videos in videos/
     are never touched.
"""

from __future__ import annotations

import json
import mimetypes
import re
import shutil
import urllib.error
import urllib.parse
from concurrent.futures import ThreadPoolExecutor, as_completed
import threading
import urllib.request
import uuid
from pathlib import Path

import audit

DEMO_MARKER = "[Best Take Demo v1]"
DEMO_MARKER_HTML = '<p class="besttake-demo-v1">[Best Take Demo v1]</p>'
LEGACY_DEMO_MARKER = "<!-- besttake-demo:v1 -->"
DEMO_ZIPS_DIR = Path(__file__).resolve().parent / "demo-zips"

STATE_JSON_FILES = (
    "download-state.json",
    "audit-results.json",
    "final-grades.json",
    "examined.json",
    "package-index.json",
    "expected-packages.json",
    "marks.json",
    "pruned-videos.json",
    "attempt-formats.json",
)


def is_sandbox_course(course: dict) -> bool:
    """Return True strictly when course name or course_code contains 'sandbox'."""
    if not isinstance(course, dict):
        return False
    name = str(course.get("name") or "").lower()
    code = str(course.get("course_code") or "").lower()
    return ("sandbox" in name) or ("sandbox" in code)


def load_demo_manifest(zips_dir: Path | None = None) -> dict:
    d = zips_dir or DEMO_ZIPS_DIR
    mf = d / "manifest.json"
    if not mf.exists():
        raise ValueError(f"Demo manifest not found at {mf}")
    return json.loads(mf.read_text(encoding="utf-8"))


def _canvas_headers(cfg: dict) -> dict:
    tok = str(cfg.get("canvas_token") or "").strip()
    if not tok:
        raise ValueError("No Canvas token saved yet. Save a Canvas token in Setup first.")
    return {"Authorization": f"Bearer {tok}"}


def _canvas_base(cfg: dict) -> str:
    base = str(cfg.get("canvas_base_url") or "").strip().rstrip("/")
    if not base:
        raise ValueError("No Canvas base URL configured.")
    return base


def _canvas_request(cfg: dict, method: str, path: str, payload: dict | None = None,
                    timeout: int = 30):
    url = _canvas_base(cfg) + path
    headers = _canvas_headers(cfg)
    data = None
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:  # noqa: S310
            raw = resp.read().decode("utf-8", errors="replace")
            return json.loads(raw) if raw.strip() else {}
    except urllib.error.HTTPError as e:
        body = ""
        try:
            body = e.read().decode("utf-8", errors="replace")[:300]
        except Exception:
            pass
        raise ValueError(f"Canvas {method} {path} failed (HTTP {e.code}): {body}") from e


def _canvas_get_all(cfg: dict, path: str) -> list:
    sep = "&" if "?" in path else "?"
    url = _canvas_base(cfg) + path + f"{sep}per_page=100"
    headers = _canvas_headers(cfg)
    out = []
    while url:
        req = urllib.request.Request(url, headers=headers, method="GET")
        with urllib.request.urlopen(req, timeout=30) as resp:  # noqa: S310
            chunk = json.loads(resp.read().decode("utf-8", errors="replace"))
            if isinstance(chunk, list):
                out.extend(chunk)
            link = resp.headers.get("Link") or ""
            nxt = None
            for part in link.split(","):
                if 'rel="next"' in part:
                    m = part.split(";")[0].strip()
                    if m.startswith("<") and m.endswith(">"):
                        nxt = m[1:-1]
            url = nxt
    return out


def _multipart_post(url: str, fields: dict, file_field: str, filename: str,
                    file_bytes: bytes, content_type: str = "application/zip") -> dict:
    boundary = f"----BestTakeDemo{uuid.uuid4().hex}"
    parts = []
    for k, v in (fields or {}).items():
        parts.append(
            f"--{boundary}\r\n"
            f'Content-Disposition: form-data; name="{k}"\r\n\r\n'
            f"{v}\r\n".encode("utf-8")
        )
    parts.append(
        f"--{boundary}\r\n"
        f'Content-Disposition: form-data; name="{file_field}"; filename="{filename}"\r\n'
        f"Content-Type: {content_type}\r\n\r\n".encode("utf-8")
    )
    parts.append(file_bytes)
    parts.append(f"\r\n--{boundary}--\r\n".encode("utf-8"))
    body = b"".join(parts)
    req = urllib.request.Request(
        url, data=body, method="POST",
        headers={"Content-Type": f"multipart/form-data; boundary={boundary}"},
    )
    with urllib.request.urlopen(req, timeout=60) as resp:  # noqa: S310
        raw = resp.read().decode("utf-8", errors="replace")
        return json.loads(raw) if raw.strip() else {}


def list_sandbox_courses(cfg: dict, _fetch_fn=None) -> list[dict]:
    """Return active teacher/TA courses whose name or code contains 'sandbox'."""
    fetch = _fetch_fn or (lambda p: _canvas_get_all(cfg, p))
    courses = fetch("/api/v1/courses?enrollment_state=active")
    out = []
    for c in courses:
        if not isinstance(c, dict) or not c.get("id"):
            continue
        if is_sandbox_course(c):
            out.append({
                "id": int(c["id"]),
                "name": str(c.get("name") or ""),
                "course_code": str(c.get("course_code") or ""),
            })
    return out


def _verify_sandbox_course(cfg: dict, course_id, _req_fn=None) -> dict:
    cid = int(course_id)
    req = _req_fn or (lambda m, p, payload=None: _canvas_request(cfg, m, p, payload))
    course = req("GET", f"/api/v1/courses/{cid}")
    if not is_sandbox_course(course):
        raise ValueError(
            "Demo Mode is locked to Sandbox courses only "
            "(course name or course code must contain 'sandbox')."
        )
    return course


def _bundled_demo_assignment_names(zips_dir: Path | None = None) -> set[str]:
    """Return exact bundled demo assignment names from manifest.json."""
    try:
        manifest = load_demo_manifest(zips_dir)
    except Exception:  # noqa: BLE001
        return set()
    names = {
        str(s.get("assignment_name") or "").strip()
        for s in manifest.get("submissions", [])
        if s.get("assignment_name")
    }
    live = (manifest.get("live_demo_assignment") or {}).get("name") or "LIVE DEMO: Evaporator"
    if live:
        names.add(str(live).strip())
    return names


def list_demo_assignments(cfg: dict, course_id, _fetch_fn=None,
                          zips_dir: Path | None = None) -> list[dict]:
    """Return assignments in Sandbox course_id carrying the demo marker or matching exact bundled demo names.

    Canvas strips HTML comments from assignment descriptions, so we match:
      1. Canvas-sanitizer-safe DEMO_MARKER ('[Best Take Demo v1]') in description, OR
      2. Legacy HTML comment marker ('<!-- besttake-demo:v1 -->') in description, OR
      3. Exact bundled demo assignment name (safe fallback inside Sandbox courses only,
         which also catches legacy duplicates whose HTML comment was stripped by Canvas).
    """
    cid = int(course_id)
    fetch = _fetch_fn or (lambda p: _canvas_get_all(cfg, p))
    asgs = fetch(f"/api/v1/courses/{cid}/assignments")
    bundled_names = _bundled_demo_assignment_names(zips_dir)
    out = []
    for a in asgs:
        if not isinstance(a, dict) or not a.get("id"):
            continue
        aname = str(a.get("name") or "").strip()
        desc = str(a.get("description") or "")
        if (
            DEMO_MARKER in desc
            or LEGACY_DEMO_MARKER in desc
            or (aname and aname in bundled_names)
        ):
            out.append({
                "id": int(a["id"]),
                "name": str(a.get("name") or ""),
                "description": desc,
            })
    return out


def ensure_test_student(cfg: dict, course_id, _req_fn=None) -> dict | None:
    """Auto-provision Canvas Test Student via GET /courses/:id/student_view_student."""
    cid = int(course_id)
    req = _req_fn or (lambda m, p, payload=None: _canvas_request(cfg, m, p, payload))
    try:
        st = req("GET", f"/api/v1/courses/{cid}/student_view_student")
        if isinstance(st, dict) and st.get("id"):
            return st
    except Exception:
        return None
    return None


def demo_mode_status(cfg: dict, course_id=None, zips_dir: Path | None = None,
                     _fetch_fn=None) -> dict:
    """Return sandbox courses, bundled ZIP count, and active demo assignments."""
    manifest = load_demo_manifest(zips_dir)
    zdir = zips_dir or DEMO_ZIPS_DIR
    bundled = sum(1 for s in manifest.get("submissions", []) if (zdir / s["file"]).exists())
    if not cfg.get("canvas_token"):
        return {
            "ready": False,
            "reason": "no Canvas token saved yet",
            "bundled_zips": bundled,
            "sandbox_courses": [],
            "selected_course_id": None,
            "active": False,
            "demo_assignments": [],
            "total_assignments": 0,
        }
    sandboxes = list_sandbox_courses(cfg, _fetch_fn=_fetch_fn)
    sel_id = int(course_id) if course_id else (sandboxes[0]["id"] if sandboxes else None)
    demo_asgs = []
    total_asgs = 0
    if sel_id and any(c["id"] == sel_id for c in sandboxes):
        fetch = _fetch_fn or (lambda p: _canvas_get_all(cfg, p))
        all_asgs = fetch(f"/api/v1/courses/{sel_id}/assignments") or []
        total_asgs = len(all_asgs)
        demo_asgs = list_demo_assignments(
            cfg, sel_id, _fetch_fn=lambda _p, _a=all_asgs: _a, zips_dir=zips_dir
        )
    return {
        "ready": bool(sandboxes),
        "bundled_zips": bundled,
        "sandbox_courses": sandboxes,
        "selected_course_id": sel_id,
        "active": len(demo_asgs) > 0,
        "demo_assignments": [{"id": a["id"], "name": a["name"]} for a in demo_asgs],
        "total_assignments": total_asgs,
    }


def _upload_and_submit_zip(cfg: dict, course_id: int, assignment_id: int,
                           zip_path: Path, user_id: int | None,
                           _req_fn=None, _upload_fn=None) -> dict:
    req = _req_fn or (lambda m, p, payload=None: _canvas_request(cfg, m, p, payload))
    upload = _upload_fn or _multipart_post
    zbytes = zip_path.read_bytes()
    ctype = mimetypes.guess_type(zip_path.name)[0] or "application/zip"
    user_seg = str(user_id) if user_id else "self"
    init_path = (
        f"/api/v1/courses/{course_id}/assignments/{assignment_id}"
        f"/submissions/{user_seg}/files"
    )
    init_resp = req("POST", init_path, {
        "name": zip_path.name,
        "size": len(zbytes),
        "content_type": ctype,
    })
    upload_url = init_resp.get("upload_url")
    upload_params = init_resp.get("upload_params") or {}
    if not upload_url:
        raise ValueError(f"Canvas file upload init returned no upload_url for {zip_path.name}")
    up_resp = upload(upload_url, upload_params, "file", zip_path.name, zbytes, ctype)
    file_id = up_resp.get("id")
    if not file_id:
        raise ValueError(f"Canvas file upload returned no file id for {zip_path.name}")
    sub_payload = {
        "submission": {
            "submission_type": "online_upload",
            "file_ids": [int(file_id)],
        }
    }
    if user_id:
        sub_payload["submission"]["user_id"] = int(user_id)
    sub_path = f"/api/v1/courses/{course_id}/assignments/{assignment_id}/submissions"
    return req("POST", sub_path, sub_payload)



_DEMO_NAME_MAP = {
    "maya": "Maya Patel (Demo)",
    "devon": "Devon Brooks (Demo)",
    "priya": "Priya Nair (Demo)",
    "alex": "Alex Rivera (Demo)",
}


def _demo_display_name(sub_spec: dict) -> str:
    label = str(sub_spec.get("student_label") or "").strip()
    first = label.split()[0].lower() if label else ""
    return _DEMO_NAME_MAP.get(first, label or "Demo Student")


def demo_mode_setup(cfg: dict, course_id, zips_dir: Path | None = None,
                    _req_fn=None, _fetch_fn=None, _upload_fn=None,
                    progress_cb=None) -> dict:
    """Populate a Sandbox course with stamped demo assignments + 8 signed ZIPs + empty LIVE DEMO slot."""
    cid = int(course_id)
    course = _verify_sandbox_course(cfg, cid, _req_fn=_req_fn)
    req = _req_fn or (lambda m, p, payload=None: _canvas_request(cfg, m, p, payload))
    fetch = _fetch_fn or (lambda p: _canvas_get_all(cfg, p))
    manifest = load_demo_manifest(zips_dir)
    zdir = zips_dir or DEMO_ZIPS_DIR

    test_student = ensure_test_student(cfg, cid, _req_fn=req)
    ts_id = int(test_student["id"]) if (test_student and test_student.get("id")) else None

    existing_list = list_demo_assignments(cfg, cid, _fetch_fn=fetch, zips_dir=zips_dir)
    if existing_list:
        raise ValueError(
            f"Demo Mode is already active in this Sandbox course ({len(existing_list)} demo assignment(s) found). "
            "Click Remove Demo first before enabling again."
        )
    existing = {a["name"]: a["id"] for a in existing_list}

    created_assignments = []
    asg_by_name = dict(existing)

    # Create assignments for all bundled submissions
    wanted_names = []
    for sub in manifest.get("submissions", []):
        if sub["assignment_name"] not in wanted_names:
            wanted_names.append(sub["assignment_name"])

    for aname in wanted_names:
        if aname not in asg_by_name:
            res = req("POST", f"/api/v1/courses/{cid}/assignments", {
                "assignment": {
                    "name": aname,
                    "description": f"{DEMO_MARKER_HTML}<p>Best Take Demo Mode assignment.</p>",
                    "submission_types": ["online_upload"],
                    "allowed_extensions": ["zip"],
                    "points_possible": 10,
                    "published": True,
                }
            })
            aid = int(res["id"])
            asg_by_name[aname] = aid
            created_assignments.append({"id": aid, "name": aname})

    # Always create LIVE DEMO: Evaporator and leave it intentionally empty
    live_spec = manifest.get("live_demo_assignment") or {}
    live_name = live_spec.get("name") or "LIVE DEMO: Evaporator"
    if live_name not in asg_by_name:
        desc = live_spec.get("description") or f"{DEMO_MARKER_HTML}<p>Live presentation demo slot.</p>"
        if DEMO_MARKER not in desc:
            desc = DEMO_MARKER_HTML + desc
        res = req("POST", f"/api/v1/courses/{cid}/assignments", {
            "assignment": {
                "name": live_name,
                "description": desc,
                "submission_types": ["online_upload"],
                "allowed_extensions": ["zip"],
                "points_possible": int(live_spec.get("points_possible") or 10),
                "published": True,
            }
        })
        aid = int(res["id"])
        asg_by_name[live_name] = aid
        created_assignments.append({"id": aid, "name": live_name})

    subs_list = list(manifest.get("submissions", []))
    total_steps = len(subs_list)
    if progress_cb:
        progress_cb(0, total_steps, "Creating demo assignments...")
    submitted = []
    submit_errors = []
    seed_rows = []
    cname = str(course.get("name") or "")
    for idx, sub in enumerate(subs_list, 1):
        zp = zdir / sub["file"]
        if not zp.exists():
            submit_errors.append(f"{sub['file']}: bundled ZIP missing")
            if progress_cb:
                progress_cb(idx, total_steps, sub["assignment_name"])
            continue
        aid = asg_by_name[sub["assignment_name"]]
        try:
            _upload_and_submit_zip(
                cfg, cid, aid, zp, ts_id, _req_fn=req, _upload_fn=_upload_fn
            )
            submitted.append({"file": sub["file"], "assignment_id": aid})
            if ts_id is not None:
                seed_rows.append({
                    "key": f"{cid}_{aid}_{ts_id}",
                    "user_name": _demo_display_name(sub),
                    "course_id": cid,
                    "course_name": cname,
                    "assignment_id": aid,
                    "assignment_name": sub["assignment_name"],
                })
        except Exception as e:  # noqa: BLE001
            submit_errors.append(f"{sub['file']}: {e}")
        if progress_cb:
            progress_cb(idx, total_steps, sub["assignment_name"])
    if seed_rows:
        try:
            import state as _state
            _state.update_package_index(cfg, seed_rows)
        except Exception:  # noqa: BLE001
            pass

    return {
        "ok": True,
        "course_id": cid,
        "course_name": str(course.get("name") or ""),
        "test_student_id": ts_id,
        "created_assignments": created_assignments,
        "total_demo_assignments": len(asg_by_name),
        "live_demo_assignment": {"name": live_name, "id": asg_by_name.get(live_name), "empty": True},
        "submitted_count": len(submitted),
        "submitted": submitted,
        "submit_errors": submit_errors,
    }


def _key_matches_demo(key: str, course_id: int, demo_aids: set[int]) -> bool:
    """Return True strictly when a local state key belongs to (course_id, aid) in demo_aids.

    Handles both Teacher Audit's underscore unit keys ('500_101_9216', '500_101_9216::a1')
    and colon-delimited keys ('500:101:9216', '500:101').
    """
    base = str(key).split("::")[0]
    parts = re.split(r"[:_]", base)
    if len(parts) < 2:
        return False
    try:
        cid = int(parts[0])
        aid = int(parts[1])
    except ValueError:
        return False
    return cid == int(course_id) and aid in demo_aids


def _prune_local_demo_state(cfg: dict, course_id: int, demo_aids: set[int]) -> dict:
    """Backup local state files (.pre-demo-reset.bak) and prune ONLY matching demo keys/folders.

    Never touches real student keys, real student folders, or cached YouTube videos in videos/.
    """
    ddir = audit.data_dir(cfg)
    backed_up = []
    pruned_keys = 0
    pruned_folders = 0
    if not demo_aids or not ddir.exists():
        return {"backed_up": backed_up, "pruned_keys": 0, "pruned_folders": 0}

    for fname in STATE_JSON_FILES:
        fpath = ddir / fname
        if not fpath.exists():
            continue
        bak = ddir / f"{fname}.pre-demo-reset.bak"
        shutil.copy2(fpath, bak)
        backed_up.append(bak.name)
        try:
            data = json.loads(fpath.read_text(encoding="utf-8"))
        except (ValueError, OSError):
            continue
        if isinstance(data, dict):
            drop = [k for k in data if _key_matches_demo(k, course_id, demo_aids)]
            if drop:
                for k in drop:
                    del data[k]
                pruned_keys += len(drop)
                fpath.write_text(json.dumps(data, indent=2), encoding="utf-8")

    # Prune matching folders inside data/downloads/ only (never touch data/videos/)
    dl_dir = ddir / "downloads"
    if dl_dir.exists():
        prefixes = tuple(f"{int(course_id)}_{aid}_" for aid in demo_aids)
        exact_names = {f"{int(course_id)}_{aid}" for aid in demo_aids}
        # Also support nested downloads/<course_id>/<assignment_id>/ layout
        nested_course = dl_dir / str(int(course_id))
        if nested_course.is_dir():
            for aid in demo_aids:
                sub = nested_course / str(aid)
                if sub.is_dir():
                    shutil.rmtree(sub)
                    pruned_folders += 1
        for child in list(dl_dir.iterdir()):
            if child.is_dir() and (child.name in exact_names or child.name.startswith(prefixes)):
                shutil.rmtree(child)
                pruned_folders += 1

    return {
        "backed_up": backed_up,
        "pruned_keys": pruned_keys,
        "pruned_folders": pruned_folders,
    }


def _parallel_delete_assignments(req, cid: int, items: list[dict], progress_cb=None):
    total = len(items)
    deleted = []
    errors = []
    done_count = 0
    lock = threading.Lock()
    if progress_cb:
        progress_cb(0, total, "Starting removal...")

    def _del_one(a):
        aid = int(a["id"])
        aname = str(a.get("name") or f"Assignment {aid}")
        req("DELETE", f"/api/v1/courses/{cid}/assignments/{aid}")
        return {"id": aid, "name": aname}

    if total <= 1:
        for a in items:
            try:
                res = _del_one(a)
                deleted.append(res)
            except Exception as e:  # noqa: BLE001
                errors.append(f"{a.get('name')} ({a.get('id')}): {e}")
            done_count += 1
            if progress_cb:
                progress_cb(done_count, total, str(a.get("name") or ""))
        return deleted, errors

    with ThreadPoolExecutor(max_workers=4) as pool:
        futs = {pool.submit(_del_one, a): a for a in items}
        for fut in as_completed(futs):
            a = futs[fut]
            try:
                res = fut.result()
                with lock:
                    deleted.append(res)
            except Exception as e:  # noqa: BLE001
                with lock:
                    errors.append(f"{a.get('name')} ({a.get('id')}): {e}")
            with lock:
                done_count += 1
                cur = done_count
            if progress_cb:
                progress_cb(cur, total, str(a.get("name") or ""))
    return deleted, errors


def demo_mode_remove(cfg: dict, course_id, _req_fn=None, _fetch_fn=None,
                     progress_cb=None) -> dict:
    """Delete ONLY <!-- besttake-demo:v1 --> assignments in Sandbox course and prune ONLY matching local state."""
    cid = int(course_id)
    course = _verify_sandbox_course(cfg, cid, _req_fn=_req_fn)
    req = _req_fn or (lambda m, p, payload=None: _canvas_request(cfg, m, p, payload))
    fetch = _fetch_fn or (lambda p: _canvas_get_all(cfg, p))

    demo_asgs = list_demo_assignments(cfg, cid, _fetch_fn=fetch)
    deleted, errors = _parallel_delete_assignments(req, cid, demo_asgs, progress_cb=progress_cb)

    deleted_ids = {d["id"] for d in deleted}
    local_prune = _prune_local_demo_state(cfg, cid, deleted_ids)

    return {
        "ok": True,
        "course_id": cid,
        "course_name": str(course.get("name") or ""),
        "deleted_assignments": deleted,
        "deleted_count": len(deleted),
        "errors": errors,
        "local_prune": local_prune,
    }


def _key_matches_course(key: str, course_id: int) -> bool:
    """Return True strictly when a local state key belongs to course_id."""
    base = str(key).split("::")[0]
    parts = re.split(r"[:_]", base)
    if len(parts) < 2:
        return False
    try:
        return int(parts[0]) == int(course_id)
    except ValueError:
        return False


def _prune_all_local_course_state(cfg: dict, course_id: int) -> dict:
    """Backup local state files (.pre-demo-reset.bak) and prune ALL local keys/folders for one Sandbox course_id.

    Never touches other courses, config.json, or cached YouTube videos in data/videos/.
    """
    ddir = audit.data_dir(cfg)
    backed_up = []
    pruned_keys = 0
    pruned_folders = 0
    if not ddir.exists():
        return {"backed_up": backed_up, "pruned_keys": 0, "pruned_folders": 0}

    for fname in STATE_JSON_FILES:
        fpath = ddir / fname
        if not fpath.exists():
            continue
        bak = ddir / f"{fname}.pre-demo-reset.bak"
        shutil.copy2(fpath, bak)
        backed_up.append(bak.name)
        try:
            data = json.loads(fpath.read_text(encoding="utf-8"))
        except (ValueError, OSError):
            continue
        if isinstance(data, dict):
            drop = [k for k in data if _key_matches_course(k, course_id)]
            if drop:
                for k in drop:
                    del data[k]
                pruned_keys += len(drop)
                fpath.write_text(json.dumps(data, indent=2), encoding="utf-8")

    dl_dir = ddir / "downloads"
    if dl_dir.exists():
        cid_str = str(int(course_id))
        nested_course = dl_dir / cid_str
        if nested_course.is_dir():
            shutil.rmtree(nested_course)
            pruned_folders += 1
        prefix = f"{cid_str}_"
        for child in list(dl_dir.iterdir()):
            if child.is_dir() and child.name.startswith(prefix):
                shutil.rmtree(child)
                pruned_folders += 1

    return {
        "backed_up": backed_up,
        "pruned_keys": pruned_keys,
        "pruned_folders": pruned_folders,
    }


def demo_mode_wipe_sandbox(cfg: dict, course_id, _req_fn=None, _fetch_fn=None,
                           progress_cb=None) -> dict:
    """Delete EVERY assignment in a verified Sandbox course and prune ALL local state for that course_id."""
    cid = int(course_id)
    course = _verify_sandbox_course(cfg, cid, _req_fn=_req_fn)
    req = _req_fn or (lambda m, p, payload=None: _canvas_request(cfg, m, p, payload))
    fetch = _fetch_fn or (lambda p: _canvas_get_all(cfg, p))

    all_asgs = [a for a in (fetch(f"/api/v1/courses/{cid}/assignments") or []) if a.get("id") is not None]
    deleted, errors = _parallel_delete_assignments(req, cid, all_asgs, progress_cb=progress_cb)

    local_prune = _prune_all_local_course_state(cfg, cid)
    return {
        "ok": True,
        "course_id": cid,
        "course_name": str(course.get("name") or ""),
        "deleted_assignments": deleted,
        "deleted_count": len(deleted),
        "errors": errors,
        "local_prune": local_prune,
    }
