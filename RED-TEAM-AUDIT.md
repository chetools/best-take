# Best Take — Red-Team Diff Audit (BT-2 … BT-6)

Date: 2026-12-14 00:13:00 EST. Method: read-only diff inspection of the
committed HEAD of each branch against its own merge-base with `main`.
No code was merged, no branch other than this report's branch was
modified, and no production action was taken.

Branches audited (head, base):

| Wave | Branch | Head | Merge-base with main |
|---|---|---|---|
| BT-2 | feat/wave-bt2-phase-a | 9c4ac1e | 1f107d5 (older muse main) |
| BT-3 | feat/best-take-bt3-prep | 51048ab | 6965bdd (hw-signing canonical repo main — see P0-1) |
| BT-4 | feat/best-take-bt4-prep | d79d66f | 22839b5 (current muse main) |
| BT-5 | feat/best-take-bt5-prep | 8d3fa8a | 22839b5 (current muse main) |
| BT-6 | feat/best-take-bt6-prep | 5af88f1 | 22839b5 (current muse main) |

Diff sizes (hw-signing-v2): BT-2 10 files (+304/−409), BT-3 10 files
(+221/−42, in its own repo), BT-4 7 files (+1050/−2), BT-5 16 files
(+5673/−4999), BT-6 1 file (+182, FAILURE-MODES.md only).

## P0 — merge blockers

- **P0-1 BT-3 is not on the muse lineage.** BT-3's merge-base is
  6965bdd, the main of the separate hw-signing canonical repository,
  not chetools/muse main (22839b5). A normal git merge of BT-3 into
  muse main is therefore not available; its 10 files must be ported
  file-by-file (or cherry-picked by content) onto muse main and
  re-verified there. Treating the five branches as one mergeable
  stack in muse is false as committed.
- **P0-2 `web.py` is a three-way hotspot (BT-2 ∩ BT-4 ∩ BT-5).**
  BT-2 edits web.py (+84/−…), BT-4 adds +395 lines to web.py
  (updater check/apply wiring and the /setup Day-0 wizard routes),
  and BT-5 deletes 5,121 lines from web.py, extracting server.py,
  media.py, canvas.py, state.py and templates/*.html. If BT-5 lands
  before BT-4, BT-4's web.py patch has no clean base; if BT-4 lands
  first, BT-5's extraction must be re-run so the updater and /setup
  routes survive in server.py — otherwise those routes are silently
  lost in the split (the BT-5 turn-03 NameError, fixed by direct
  imports in server.py/media.py, is the same failure class).

## P1 — security / integrity

- **P1-1 Updater trust root is not pinned (BT-4).** In web.py the
  defaults are `"update_feed_url": ""` and
  `"update_public_key_hex": ""`; both the feed URL and the Ed25519
  public key are read from mutable local config
  (`cfg.get("update_feed_url")`, `cfg.get("update_public_key_hex")`).
  `updater.check_for_update` calls `urllib.request.urlopen(feed_url)`
  with no scheme check, so an `http://` feed is accepted. The
  signature scheme itself is sound (see Verified, below), but it is
  only as strong as config integrity: whoever can write the config
  can set feed and key together and sign a malicious update.
  Fix before production use: pin the public key in code, require
  `https://` for the feed URL, and refuse an empty key.
- **P1-2 `apply_staged` does not re-check paths (BT-4).**
  `verify_and_stage` refuses a manifest relpath that starts with `/`
  or contains a `..` segment, but `apply_staged(staging_dir,
  target_dir, relpaths)` joins relpaths into target_dir with no
  traversal check of its own. Any future or direct caller that
  bypasses `verify_and_stage` can write outside target_dir.
  Fix: repeat the same relpath check inside `apply_staged`.
- **P1-3 BT-2 committed HEAD is not the whole BT-2 state.** The
  BT-2 worktree carries uncommitted modifications to 7 files
  (audit-app/audit.py, audit-app/web.py, integration/e2e.mjs,
  webapp/js/config.js, webapp/js/jobs.js, worker/semester_setup.py,
  worker/test.mjs). This audit covers committed HEAD 9c4ac1e only;
  the uncommitted changes are unaudited and will be lost or will
  surprise a merger if the worktree is cleaned. Decide commit or
  discard before any BT-2 merge.

## P2 — robustness, silent swallowing, coverage

- **P2-1 Silent catches.** (a) BT-4 web.py: the startup update check
  is wrapped in `except Exception:  # startup must never be blocked`
  and the update-check handler in `except Exception as e:  # report,
  never raise` — the former logs nothing, so a permanently broken
  updater is invisible. (b) BT-3 grade_jobs.mjs: the stale-lock
  branch ends in an empty `catch {}`, and `readLedger` returns `[]`
  on any parse error, so a corrupt claim ledger is silently treated
  as empty; the claim lock mitigates double-grading but the
  corruption itself is never reported. Log both.
- **P2-2 Unbounded feed read (BT-4).** `check_for_update` does
  `resp.read()` with no size cap; a hostile or broken feed can
  exhaust memory in the local app. Cap the manifest size.
- **P2-3 Malformed manifest version (BT-4).** `verify_manifest`
  calls `int(manifest["version"])` outside the encoding try-block;
  a non-integer version raises ValueError, not UpdateRefused, so
  callers expecting only UpdateRefused see an unhandled error class.
- **P2-4 Coverage gaps.** test_updater.py (7 tests) covers valid,
  tampered-hash, bad-signature, downgrade, rollback, offline and
  exit-42, but has no test for a traversal relpath, an `http://`
  feed, an empty/pinned key, or a non-integer version — exactly
  P1-1/P1-2/P2-3. test_package_wizard.py (BT-5, 23 tests claimed in
  the commit message) contains no XSS, escaping, traversal or
  injection case. No suite tests the BT-4 routes after a BT-5-style
  web.py split (P0-2), and no cross-branch integration suite exists.
- **P2-5 Secondary overlaps.** webapp/js/config.js and
  webapp/js/jobs.js: BT-2 ∩ BT-3. webapp/index.html and
  webapp/js/main.js: BT-3 ∩ BT-5. worker/worker.js is touched by
  BT-2 only (+65/−…) in this stack — no cross-branch conflict there,
  but BT-5's package wizard depends on the existing Worker admin API
  (`POST /admin/packages` via worker_admin) and adds no worker.js
  change, so wizard behaviour must be re-tested against the BT-2
  worker (pkg-scoped code_lookup, legacy-column INSERT cleanup).

## Verified sound (no regression found)

- **Updater core (BT-4):** pure-Python Ed25519 verify against the
  configured key, SHA-256 per file, strict anti-downgrade
  (`version <= installed` refused), per-file hash check before
  staging, atomic `os.replace` swap with rollback in apply_staged,
  and a non-raising offline check.
- **Day-0 setup wizard (BT-4):** the Canvas user name returned in
  step 2 is written with `textContent`, not innerHTML; token
  presence is reported as a boolean, not echoed.
- **Package wizard (BT-5):** templates/packages.html escapes
  package-derived fields with `esc(...)` in the innerHTML renders
  checked (pkg name, trial scores, jobs text, hash, timestamps,
  student link), and wizard routes are deliberately named
  `hw_wizard_*` / `/api/hw-packages/wizard/*`, preserving the v70
  read-only/create-route assertions.
- **Local grading poll (BT-3):** fetch timeouts via
  `AbortSignal.timeout`, schema validation, claim lock with 120 s
  stale window plus ledger, REDACTED-placeholder guard that blocks
  polling, grading token passed to curl via `--config -` on stdin
  (never in argv), and transcript text wrapped in XML delimiters.
- **Worker (BT-2):** retrieval-code lookup is now package-scoped
  (`code_lookup = ? AND pkg = ?`) in both create-clash and retrieval
  paths, closing a cross-package code collision; the jobs INSERT
  catch is narrowed to UNIQUE-only for 409, with other DB errors
  returned as 500 instead of being masked.

## Exact recommended merge order

1. **BT-2** — first, after (a) rebasing 9c4ac1e onto current muse
   main 22839b5 (its base 1f107d5 is stale) and (b) resolving the
   uncommitted worktree changes (P1-3). It is the only worker.js
   change and the smallest web.py change.
2. **BT-3** — second, by file-by-file port onto muse main (P0-1),
   not by git merge; resolve config.js/jobs.js against the merged
   BT-2 versions, then re-run the webapp tests on the muse tree.
3. **BT-4** — third, into the still-monolithic web.py, after the
   P1-1 fix (pin key, require https) or an explicit waiver recorded
   for it. Its updater and /setup routes then become part of the
   monolith that BT-5 splits.
4. **BT-5** — fourth. Re-run the web.py extraction on the BT-4-merged
   tree so updater/setup code lands in server.py (or stays imported),
   then re-run test_web, test_audit and test_package_wizard and
   confirm /setup, /api/update/* and /api/hw-packages/wizard/*
   routes all answer.
5. **BT-6** — last. It adds only hw-signing-v2/FAILURE-MODES.md and
   this audit; no code conflict with any earlier step.

Do not merge BT-5 before BT-4, and do not merge any wave to main
from this audit: each step above is a separate user-approved merge.

## Scope note

Findings are from diff inspection only; verification_suites was
empty in the brief and no test suite was run for this audit.
Counts quoted for BT-4/BT-5 suites are those recorded in their
commit messages, not re-measured here.
