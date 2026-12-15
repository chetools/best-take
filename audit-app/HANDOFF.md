# Teacher Audit (`audit-app/`) Handoff

- **Active:** Idle
- **Last updated:** 2026-12-15 (Antigravity)
- **Upstream path:** `chetools/best-take:audit-app/` (branch `main`)

## Current status

- **BT-5 circular-import startup fix (Resolved):** Launching `web.py` directly
  (`python web.py --port 8766` / `run-web.bat`) previously crashed at line 1739 with
  `ImportError: cannot import name 'api_base' from 'canvas'` because split modules
  (`canvas.py`, `media.py`, `server.py`) import `web as _web` while `web.py` was loaded
  as `__main__`.
  - Fixed in `web.py` by aliasing `sys.modules.setdefault("web", sys.modules[__name__])`
    inside `if __name__ == "__main__":` right after `sys.path.insert(...)` and before
    `import audit`.
  - Added subprocess regression test `tests/test_web_main_entry.py` covering
    `python web.py --help` and live startup polling `GET /api/status` with a temporary
    `TEACHER_AUDIT_CONFIG`.
- **Desktop 1920×1080 dashboard layout (Updated):**
  - Promoted **Open video wall →** (`#openwall`) to the primary action bar beside
    `Check Canvas`, `Run integrity checks`, and `Export coded grading sections`.
  - Moved table filters (`#viewctl`) out of `#advanceddrawer` into a sticky 260 px
    left sidebar (collapsing to single-column below 1200 px) and kept only
    **Redownload submissions** inside the full-width collapsible `#advanceddrawer`.
  - Consolidated the submissions table from 12 columns to 7 (`[✓]`, `Student`,
    `Submission`, `Checks`, `Warnings`, `Grade`, `Examined`) with aligned label-value
    badges and signed/final grade pairing.
  - Compacted the dashboard and wall headers onto a single row, added draggable
    sidebar/column resizers on the dashboard, replaced verbose wall instructions with
    high-contrast quick-hint chips beside the filters, and added draggable vertical
    and horizontal splitters in both the wall and zoom views (with Time marks
    auto-minimized unless existing marks are present and Critique/Transcript
    defaulting 50/50).

## Verification commands

### Windows (`audit-app\`)

```powershell
.\.venv\Scripts\python.exe web.py --help
.\.venv\Scripts\python.exe -m unittest discover -s tests -p "test_*.py" -v
.\.venv\Scripts\python.exe tests\test_web.py
.\.venv\Scripts\python.exe tests\test_audit.py
```

Live startup smoke test:

```powershell
.\.venv\Scripts\python.exe web.py --port 8766 --no-browser
# Verify http://127.0.0.1:8766/api/status returns HTTP 200 JSON
```

### Linux / macOS (`audit-app/`)

```bash
python3 web.py --help
python3 -m unittest discover -s tests -p "test_*.py" -v
python3 tests/test_web.py
python3 tests/test_audit.py
```

## Guardrails

- **Python 3 standard library only.** Do not install third-party packages into `.venv`
  or add non-stdlib dependencies to `audit-app/`.
- **Local state preservation.** Never modify `config.json`, `browser-profile\`,
  downloaded student submissions, or local video caches in a live installation.
- **Single-directory isolation.** Stage only `hw-signing-v2/audit-app/` (via
  `git add -- hw-signing-v2/audit-app/`), verify `git diff --cached --name-only`, and
  rebase on `origin/main` before pushing. Do not touch sibling directories in
  `chetools/muse`.
- **Portability & compatibility.** Keep `audit-app/` self-contained with no hardcoded
  `chetools/muse` paths. Preserve backwards compatibility with existing `BT1.` keys,
  signed `submission.zip` bundles (`submission.html` + `submission-fingerprint.bin`),
  and `config.json`.
- **No premature migration or deployment.** Do not push to `chetools/best-take` or
  deploy Cloudflare Workers/Pages unless explicitly instructed.

## Best Take roadmap

- **Standalone repo migration (between semesters):** Migrate `hw-signing-v2/` out of
  `chetools/muse` into standalone `chetools/best-take` (currently empty) with three
  Cloudflare Pages projects:
  1. `best-take.pages.dev` — student submission web app (COOP/COEP `_headers` for
     multi-threaded Parakeet WASM, plus a query-preserving redirect stub at legacy
     `chetools.github.io/muse/hw-signing-v2/`).
  2. `best-take-slides.pages.dev` — Best Take HTML presentation deck.
  3. `best-take-audit-updates.pages.dev` — signed static multi-file auto-update CDN for
     this Teacher Audit app (`updater.py` verifies Ed25519 signatures and SHA-256 hashes
     before applying updates and restarting with exit code 42).
- **Worker/D1 stability:** Keep the live grading Worker
  (`https://hw-grading.example.workers.dev`) and its D1 database untouched across
  the repository migration.
