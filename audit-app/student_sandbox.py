#!/usr/bin/env python3
"""One-click local Student Test Sandbox + Mock Grading Worker (Workstream B).

Spins up a deterministic 15-homework, 3-course student dataset locally inside
<data_dir>/student-sandbox/ with zero Gemini API cost and zero risk to live
Canvas or the production Cloudflare Worker. Python 3 standard library only.
"""

import base64
import hashlib
import json
import os
import re
import shutil
import threading
import time
import urllib.parse
from datetime import datetime, timedelta, timezone
from pathlib import Path

import audit

_LOCK = threading.Lock()

# Hardcoded MIME map for serving webapp/ locally (Windows mimetypes maps .mjs
# to text/plain, which Chrome hard-rejects for ES module imports).
SANDBOX_MIME_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".wasm": "application/wasm",
    ".onnx": "application/octet-stream",
    ".bin": "application/octet-stream",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".ico": "image/x-icon",
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".wav": "audio/wav",
    ".txt": "text/plain; charset=utf-8",
}

COURSES_SPEC = [
    ("CHE 3025", "Fluid Mechanics", [
        ("HW 1", "Hydrostatic pressure and U-tube manometer force balance on an inclined gate."),
        ("HW 2", "Control-volume linear momentum balance on a 90-degree reducing pipe elbow."),
        ("HW 3", "Mechanical energy balance with pump work and friction losses in turbulent pipe flow."),
        ("HW 4", "Dimensional analysis using Buckingham Pi theorem for drag on a submerged sphere."),
        ("HW 5", "Laminar Hagen-Poiseuille velocity profile and wall shear stress derivation."),
        ("HW 6", "Packed-bed pressure drop using the Ergun equation and incipient fluidization velocity."),
    ]),
    ("CHE 4061", "Separations", [
        ("HW 1", "Flash drum isothermal vapor-liquid equilibrium using Rachford-Rice iteration."),
        ("HW 2", "McCabe-Thiele stage construction for a binary ethanol-water distillation column."),
        ("HW 3", "Minimum reflux ratio and Underwood pinch analysis for a multicomponent feed."),
        ("HW 4", "Countercurrent packed gas absorber sizing via Kremser equation and HTU/NTU."),
        ("HW 5", "Liquid-liquid extraction ternary diagram and minimum solvent-to-feed ratio."),
    ]),
    ("CHE 4071", "Process Dynamics", [
        ("HW 1", "First-order stirred-tank heater transfer function and time-constant derivation."),
        ("HW 2", "Second-order underdamped response: overshoot, decay ratio, and damping factor."),
        ("HW 3", "Routh-Hurwitz stability criterion and ultimate controller gain for a CSTR loop."),
        ("HW 4", "Bode plot gain/phase margins and Cohen-Coon PID tuning with dead time."),
    ]),
]

SAMPLE_YT_VIDEOS = [
    ("M7lc1UVf-VE", "YouTube Developers Demo — Fluid Mechanics Explanation"),
    ("aqz-KE-bpKQ", "Big Buck Bunny — Separations Walkthrough"),
    ("dQw4w9WgXcQ", "Process Dynamics Practice Recording"),
]


def webapp_dir() -> Path:
    return Path(__file__).resolve().parent.parent / "webapp"


def sandbox_available() -> bool:
    return (webapp_dir() / "index.html").is_file()


def sandbox_dir(cfg) -> Path:
    return audit.data_dir(cfg) / "student-sandbox"


def _state_path(cfg) -> Path:
    return sandbox_dir(cfg) / "mock-worker.json"


def _write_json_atomic(path: Path, obj) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.{os.getpid()}.{threading.get_ident()}.tmp")
    tmp.write_text(json.dumps(obj, indent=2), encoding="utf-8")
    os.replace(tmp, path)


def _sha256_hex(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _fake_chromaprint_b64(seed_str: str) -> tuple[str, str]:
    raw = hashlib.sha256(seed_str.encode("utf-8")).digest() * 4  # 128 bytes (32 uint32 items)
    return base64.b64encode(raw).decode("ascii"), hashlib.sha256(raw).hexdigest()


def _copy_sample_videos(cfg) -> Path:
    out_dir = sandbox_dir(cfg) / "sample-videos"
    out_dir.mkdir(parents=True, exist_ok=True)
    fixtures = webapp_dir() / "tests" / "fixtures"
    for name in ("tone-flat.mp4", "tone-fragmented.mp4"):
        src = fixtures / name
        dst = out_dir / name
        if src.is_file() and not dst.exists():
            shutil.copy2(src, dst)
    return out_dir


def _webapp_versions() -> tuple[str, str]:
    """Read exact VERSIONS.model and VERSIONS.glossary from webapp/js/package.js
    so seeded sandbox recordings always pass cacheHit() without version drift."""
    default_model = "parakeet-tdt-0.6b-v2-int8"
    default_glossary = "chemescribe-glossary-bundle ea2807d2"
    pkg_js = webapp_dir() / "js" / "package.js"
    try:
        text = pkg_js.read_text(encoding="utf-8")
        m_mod = re.search(r"model:\s*'([^']+)'", text)
        m_glo = re.search(r"glossary:\s*'([^']+)'", text)
        return (
            m_mod.group(1) if m_mod else default_model,
            m_glo.group(1) if m_glo else default_glossary,
        )
    except OSError:
        return default_model, default_glossary


def _build_initial_state(worker_base: str) -> dict:
    now = datetime.now(timezone.utc)
    model_ver, glossary_ver = _webapp_versions()
    packages = {}
    visited_homeworks = {}
    jobs = []
    worker_jobs = {}
    job_results = {}
    recordings = []

    idx = 0
    for c_idx, (course, _title, hws) in enumerate(COURSES_SPEC):
        for h_idx, (asg, desc) in enumerate(hws):
            slug = f"{course.lower().replace(' ', '')}-{asg.lower().replace(' ', '')} v1"
            hw_text = f"{course} {asg}\n\n{desc}\n\nExplain your governing equations, assumptions, boundary conditions, and physical units clearly on the board."
            ph = _sha256_hex(hw_text)
            packages[slug] = {
                "pkg": slug,
                "ph": ph,
                "course": course,
                "asg": asg,
                "homework": hw_text,
                "status": "open",
            }
            opened_at = (now - timedelta(days=30 - idx)).isoformat()
            visited_homeworks[slug] = {
                "worker": worker_base,
                "pkg": slug,
                "ph": ph,
                "course": course,
                "asg": asg,
                "last_opened_at": opened_at,
            }

            # Create 2–3 mock jobs per homework (~35 total)
            n_takes = 3 if (course == "CHE 3025" and asg == "HW 6") else 2
            for take in range(1, n_takes + 1):
                code = f"SBX{c_idx + 1}{h_idx + 1}{take:02d}K9"
                job_id = f"sbx-job-{c_idx + 1}-{h_idx + 1}-{take}"
                created_dt = now - timedelta(days=max(0, 20 - idx), hours=4 - take)
                expires_dt = now + timedelta(days=180)
                audio_sha = _sha256_hex(f"sandbox-audio-{slug}-{take}")
                fp_b64, fp_sha = _fake_chromaprint_b64(f"fp-{slug}-{take}")
                yt_id, yt_title = SAMPLE_YT_VIDEOS[(idx + take) % len(SAMPLE_YT_VIDEOS)]
                yt_url = f"https://www.youtube.com/watch?v={yt_id}"

                # Make the newest take on CHE 3025 HW 6 actively queued -> ready across polls
                is_live_queued = (course == "CHE 3025" and asg == "HW 6" and take == 3)
                is_finalised = (take == n_takes and not is_live_queued and h_idx < len(hws) - 1)
                comp = min(5, 3 + take)
                acc = min(5, 3 + ((idx + take) % 3))
                critique = (
                    f"1. State the control-volume boundary explicitly before writing the balance for {course} {asg}.\n"
                    f"2. Replace 'pressure drops linearly' with 'pressure gradient balances viscous and inertial losses per the Ergun/momentum terms.'\n"
                    f"3. Physical check: How does doubling superficial velocity change the dominant loss regime?"
                )
                transcript = f"[00:00] For {course} {asg}, we start from the governing conservation law. [00:25] Substituting the boundary conditions and checking SI units gives the final expression."

                bundle = {
                    "job_id": job_id,
                    "pkg": slug,
                    "pkg_content_sha256": ph,
                    "audio_sha256": audio_sha,
                    "chromaprint_sha256": fp_sha,
                    "completeness": comp,
                    "accuracy": acc,
                    "critique": critique,
                    "receipt": f"SBX-RCPT-{code}",
                    "graded_at": created_dt.isoformat(),
                }

                status = "queued" if is_live_queued else "ready"
                job_entry = {
                    "worker": worker_base,
                    "pkg": slug,
                    "course": course,
                    "asg": asg,
                    "audio_sha256": audio_sha,
                    "retrieval_code": code,
                    "job_id": job_id,
                    "status": status,
                    "finalised": is_finalised,
                    "finalised_at": (created_dt + timedelta(minutes=15)).isoformat() if is_finalised else "",
                    "youtube_link": yt_url if (is_finalised or take == 2) else "",
                    "youtube_title": yt_title if (is_finalised or take == 2) else "",
                    "youtube_checked_at": created_dt.isoformat() if (is_finalised or take == 2) else "",
                    "created_at": created_dt.isoformat(),
                    "expires_at": expires_dt.isoformat(),
                    "summary": None if is_live_queued else {
                        "completeness": comp,
                        "accuracy": acc,
                        "receipt": bundle["receipt"],
                    },
                }
                jobs.append(job_entry)

                key = f"{slug}|{code}"
                worker_jobs[key] = {
                    "pkg": slug,
                    "retrieval_code": code,
                    "job_id": job_id,
                    "status": status,
                    "poll_count": 0,
                    "created_at": created_dt.isoformat(),
                    "created_epoch": time.time() if is_live_queued else (time.time() - 3600),
                    "expires_at": expires_dt.isoformat(),
                    "finalised": is_finalised,
                    "result": bundle,
                    "transcript": transcript,
                    "chromaprint": fp_b64,
                    "injection_flags": [],
                }
                if not is_live_queued:
                    job_results[key] = {
                        "bundle": bundle,
                        "extras": {
                            "transcript": transcript,
                            "chromaprint": fp_b64,
                            "injection_flags": [],
                        },
                        "updated_at": created_dt.isoformat(),
                    }

                # Create ~16 sent recordings (1 per homework + extra on HW 6)
                if take == 1 or (course == "CHE 3025" and asg == "HW 6" and take == 2):
                    recordings.append({
                        "audio_sha256": audio_sha,
                        "model": model_ver,
                        "glossary": glossary_ver,
                        "wavBlob": None,
                        "chromaprint": fp_b64,
                        "chromaprint_sha256": fp_sha,
                        "chunks": [
                            {"start_s": 0, "end_s": 25, "raw": f"For {course} {asg} we start from the governing conservation law.", "corrected": f"For {course} {asg}, we start from the governing conservation law."},
                            {"start_s": 25, "end_s": 50, "raw": "Substituting the boundary conditions and checking SI units gives the final expression.", "corrected": "Substituting the boundary conditions and checking SI units gives the final expression."},
                        ],
                        "duration_s": 52.0,
                        "source_name": f"{course.replace(' ', '_')}_{asg.replace(' ', '')}_take{take}.mp4",
                        "created_at": created_dt.isoformat(),
                        "windows_done": 2,
                        "complete": True,
                        "transcription_run_id": _sha256_hex(f"run-{audio_sha}")[:32],
                        "sent_sketches": [{
                            "pkg": slug,
                            "worker": worker_base,
                            "job_id": job_id,
                            "retrieval_code": code,
                            "count": 24,
                            "words": {},
                            "expires_at": expires_dt.isoformat(),
                        }],
                        "pow_chain": None,
                    })
            idx += 1

    # Add 2 unsent recordings + 1 partial untranscribed recording
    for u in (1, 2):
        usha = _sha256_hex(f"sandbox-unsent-{u}")
        fp_b64, fp_sha = _fake_chromaprint_b64(f"fp-unsent-{u}")
        recordings.append({
            "audio_sha256": usha,
            "model": model_ver,
            "glossary": glossary_ver,
            "wavBlob": None,
            "chromaprint": fp_b64,
            "chromaprint_sha256": fp_sha,
            "chunks": [
                {"start_s": 0, "end_s": 25, "raw": f"Unsent practice take {u} explaining packed bed pressure drop.", "corrected": f"Unsent practice take {u} explaining packed-bed pressure drop."},
            ],
            "duration_s": 28.0,
            "source_name": f"unsent_practice_take_{u}.mp4",
            "created_at": (now - timedelta(minutes=20 - u * 5)).isoformat(),
            "windows_done": 1,
            "complete": True,
            "transcription_run_id": _sha256_hex(f"run-{usha}")[:32],
            "sent_sketches": [],
            "pow_chain": None,
        })

    partial_sha = _sha256_hex("sandbox-partial-untranscribed")
    recordings.append({
        "audio_sha256": partial_sha,
        "model": model_ver,
        "glossary": glossary_ver,
        "wavBlob": None,
        "chunks": [
            {"start_s": 0, "end_s": 25, "raw": "First window of an interrupted recording.", "corrected": "First window of an interrupted recording."},
        ],
        "duration_s": 60.0,
        "source_name": "partial_take_resume_test.mp4",
        "created_at": (now - timedelta(minutes=5)).isoformat(),
        "windows_done": 1,
        "complete": False,
        "transcription_run_id": _sha256_hex(f"run-{partial_sha}")[:32],
        "sent_sketches": [],
        "pow_chain": None,
    })

    return {
        "seed_version": f"sbx-{int(time.time())}",
        "updated_at": now.isoformat(),
        "worker_base": worker_base,
        "packages": packages,
        "visited_homeworks": visited_homeworks,
        "jobs": jobs,
        "worker_jobs": worker_jobs,
        "job_results": job_results,
        "recordings": recordings,
        "scrub_list": "Alex Morgan\nUniversity of Cincinnati",
    }


def _load_state(cfg) -> dict | None:
    p = _state_path(cfg)
    if not p.is_file():
        return None
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except (ValueError, OSError):
        return None


def sandbox_status(cfg) -> dict:
    sdir = sandbox_dir(cfg)
    return {
        "available": sandbox_available(),
        "active": _state_path(cfg).is_file(),
        "sample_videos_dir": str(sdir / "sample-videos"),
    }


def start_sandbox(cfg, base_url: str) -> dict:
    if not sandbox_available():
        raise ValueError("Student Test Sandbox requires a repository checkout containing ../webapp/index.html.")
    worker_base = base_url.rstrip("/") + "/api/student-sandbox/worker"
    with _LOCK:
        state = _build_initial_state(worker_base)
        _write_json_atomic(_state_path(cfg), state)
        sample_dir = _copy_sample_videos(cfg)
    target = state["packages"]["che3025-hw6 v1"]
    qs = urllib.parse.urlencode({
        "w": worker_base,
        "pkg": target["pkg"],
        "ph": target["ph"],
        "course": target["course"],
        "asg": target["asg"],
        "sandbox_seed": "/api/student-sandbox/seed.json",
    })
    return {
        "ok": True,
        "url": f"{base_url.rstrip('/')}/student-sandbox/index.html?{qs}",
        "sample_videos_dir": str(sample_dir),
        "packages": len(state["packages"]),
        "jobs": len(state["jobs"]),
        "recordings": len(state["recordings"]),
    }


def reset_sandbox(cfg) -> dict:
    with _LOCK:
        sdir = sandbox_dir(cfg)
        if sdir.exists():
            shutil.rmtree(sdir)
    return {"ok": True}


def get_seed_payload(cfg) -> dict:
    with _LOCK:
        state = _load_state(cfg)
        if not state:
            raise ValueError("Student sandbox has not been started yet.")
        return {
            "seed_version": state["seed_version"],
            "updated_at": state["updated_at"],
            "jobs": state["jobs"],
            "visited_homeworks": state["visited_homeworks"],
            "scrub_list": state.get("scrub_list", ""),
            "recordings": state["recordings"],
            "job_results": state["job_results"],
        }


# ---------------- Local Mock Grading Worker ----------------

def worker_info() -> dict:
    return {
        "service": "best-take-student-sandbox-mock-worker",
        "version": "2.12.0-sandbox",
        "pow": {"chain_difficulty_bits": 0},
    }


def worker_package_homework(cfg, body: dict) -> tuple[int, dict]:
    pkg = (body or {}).get("pkg") or ""
    with _LOCK:
        state = _load_state(cfg)
        if not state:
            return 404, {"error": "sandbox not active"}
        p = state["packages"].get(pkg)
        if not p:
            return 404, {"error": f"package not found: {pkg}"}
        return 200, {"pkg": p["pkg"], "homework": p["homework"]}


def worker_submit_job(cfg, body: dict) -> tuple[int, dict]:
    b = body or {}
    pkg = b.get("pkg") or ""
    code = b.get("retrieval_code") or ""
    if not pkg or not code:
        return 400, {"error": "pkg and retrieval_code are required"}
    now = datetime.now(timezone.utc)
    expires = now + timedelta(days=180)
    job_id = f"sbx-live-{int(time.time() * 1000)}"
    fp_b64 = b.get("chromaprint") or _fake_chromaprint_b64(f"live-{code}")[0]
    try:
        fp_sha = hashlib.sha256(base64.b64decode(fp_b64)).hexdigest()
    except Exception:
        fp_b64, fp_sha = _fake_chromaprint_b64(f"live-{code}")
    bundle = {
        "job_id": job_id,
        "pkg": pkg,
        "pkg_content_sha256": b.get("pkg_content_sha256") or "",
        "audio_sha256": b.get("audio_sha256") or _sha256_hex(code),
        "chromaprint_sha256": fp_sha,
        "completeness": 5,
        "accuracy": 4,
        "critique": (
            "1. Clear step-by-step derivation and unit check on the board.\n"
            "2. Tighten the final phrasing to explicitly name the limiting assumption.\n"
            "3. Physical check: How would your result shift if viscosity doubled at constant flow rate?"
        ),
        "receipt": f"SBX-LIVE-{code[:8]}",
        "graded_at": now.isoformat(),
    }
    key = f"{pkg}|{code}"
    with _LOCK:
        state = _load_state(cfg)
        if not state:
            return 404, {"error": "sandbox not active"}
        state["worker_jobs"][key] = {
            "pkg": pkg,
            "retrieval_code": code,
            "job_id": job_id,
            "status": "queued",
            "poll_count": 0,
            "created_at": now.isoformat(),
            "created_epoch": time.time(),
            "expires_at": expires.isoformat(),
            "finalised": False,
            "result": bundle,
            "transcript": b.get("transcript") or "",
            "chromaprint": fp_b64,
            "injection_flags": [],
        }
        _write_json_atomic(_state_path(cfg), state)
    return 201, {
        "job_id": job_id,
        "status": "queued",
        "created_at": now.isoformat(),
        "expires_at": expires.isoformat(),
        "duplicate": False,
    }


def worker_job_status(cfg, body: dict) -> tuple[int, dict]:
    b = body or {}
    key = f"{b.get('pkg') or ''}|{b.get('retrieval_code') or ''}"
    with _LOCK:
        state = _load_state(cfg)
        if not state:
            return 404, {"error": "sandbox not active"}
        job = state["worker_jobs"].get(key)
        if not job:
            return 403, {"status": "forbidden", "error": "job not found"}
        if job["status"] != "ready":
            job["poll_count"] = int(job.get("poll_count") or 0) + 1
            elapsed = time.time() - float(job.get("created_epoch") or 0)
            if job["poll_count"] >= 2 or elapsed >= 3.0:
                job["status"] = "ready"
            elif job["poll_count"] == 1:
                job["status"] = "claimed"
            _write_json_atomic(_state_path(cfg), state)
        if job["status"] == "ready":
            return 200, {
                "status": "ready",
                "expires_at": job["expires_at"],
                "result": job["result"],
                "transcript": job.get("transcript", ""),
                "chromaprint": job.get("chromaprint", ""),
                "injection_flags": job.get("injection_flags", []),
            }
        return 200, {
            "status": job["status"],
            "queue_ahead": 0 if job["status"] == "claimed" else 1,
            "expires_at": job["expires_at"],
        }


def worker_job_finalize(cfg, body: dict) -> tuple[int, dict]:
    b = body or {}
    key = f"{b.get('pkg') or ''}|{b.get('retrieval_code') or ''}"
    with _LOCK:
        state = _load_state(cfg)
        if not state:
            return 404, {"error": "sandbox not active"}
        job = state["worker_jobs"].get(key)
        if not job:
            return 404, {"error": "job not found"}
        job["finalised"] = True
        _write_json_atomic(_state_path(cfg), state)
    return 200, {"ok": True, "finalised": True}


def worker_youtube_check(body: dict) -> tuple[int, dict]:
    url = (body or {}).get("url") or (body or {}).get("youtube_link") or ""
    vid = audit.youtube_video_id(url) or "M7lc1UVf-VE"
    return 200, {
        "ok": True,
        "reachable": True,
        "video_id": vid,
        "title": f"Sandbox Verified YouTube Video ({vid})",
        "checked_at": datetime.now(timezone.utc).isoformat(),
    }
