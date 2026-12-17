# Best Take (HW Signing v2) — Failure-Mode Ledger

Shared ledger for Best Take / HW Signing v2 (Cloudflare Worker + D1, student
webapp, teacher audit app). Seeded 2026-12-14 from the verified incidents of
Waves BT-1 through BT-5 (best-take-wave-bt6 turn 01).

**How to use this file**

- Read it before any Best Take change. Check the change against every entry
  whose boundary it touches, not only the newest entries.
- When a new failure occurs: append one entry in the same change that fixes
  it, with a regression test that fails on the old code and passes on the new
  code. Do not wait for deploy.
- Keep entries factual: symptom as observed, root cause as verified against
  code, logs, or live state — not as first hypothesised.
- Dates, where known, are EST (America/New_York).

---

## 1. schema.sql drift from worker.js — five columns

- **Boundary:** Worker / D1 schema (`worker/schema.sql` vs `worker/worker.js`).
- **Symptom:** Fresh D1 databases created from `schema.sql` behaved
  differently from the production database: Worker INSERT/UPDATE statements
  referenced five columns that `schema.sql` did not define (production had
  acquired them through ad-hoc migrations), so a from-scratch deploy failed
  or silently diverged from production.
- **Root Cause:** `schema.sql` was not kept as the single source of truth;
  migrations were applied to production without back-porting the resulting
  columns into `schema.sql`, and no check compared the two.
- **Prevention / Regression Test:** `schema.sql` is canonical; every
  migration lands in `schema.sql` in the same change. Regression check:
  extract every column named in `worker.js` INSERT/UPDATE statements and
  assert each one exists in the `schema.sql` table definition; a fresh
  database built from `schema.sql` alone must accept the Worker's full
  write path in `worker/test.mjs`.

## 2. D1 full-table SCAN on jobs — missing package filter and indexes

- **Boundary:** Worker / D1 query plans (`worker/worker.js`, `jobs` table).
- **Symptom:** Job-list and job-lookup queries performed full-table `SCAN`
  operations on `jobs`, growing slower with every submitted job and risking
  D1 limits at class scale.
- **Root Cause:** Queries did not constrain on the package column (`pkg = ?`)
  and the supporting indexes on the filtered columns were missing, so D1
  could not use an index even where a selective filter existed.
- **Prevention / Regression Test:** Every `jobs` query carries its most
  selective filter (package first) and the indexes it needs are declared in
  `schema.sql`. Regression check: run `EXPLAIN QUERY PLAN` for each Worker
  query against `jobs` in the test harness and assert no bare `SCAN jobs`
  remains; `worker/apply_indexes_281.py` reflects the index set production
  required.

## 3. Unsigned `injection_flags` bypass

- **Boundary:** Worker result-submission integrity (`worker/worker.js`).
- **Symptom:** A grading result submitted without a valid signature could
  still carry `injection_flags`, letting an unsigned (untrusted) bundle
  influence how a transcript's prompt-injection flags were recorded —
  bypassing the rule that only signed, verified bundles may assert them.
- **Root Cause:** `injection_flags` were accepted from the submitted body
  on a path that did not first verify the bundle signature; the field was
  trusted because it was present, not because it was authenticated.
- **Prevention / Regression Test:** Strip or reject `injection_flags` from
  any bundle whose signature has not verified; flags are recorded only from
  the verified payload. Regression tests in `worker/test.mjs` assert that
  an unsigned submission's result contains no `injection_flags` while a
  signed submission's flags are preserved verbatim.

## 4. Wi-Fi drop lost `retrieval_code` before `fetch('/jobs')`

- **Boundary:** Student webapp job creation (`webapp/js/jobs.js`,
  `webapp/js/cache.js`).
- **Symptom:** If the network dropped after a recording was finalised but
  before the `fetch('/jobs')` job-creation call completed, the student's
  `retrieval_code` was lost; the job could not be retrieved or matched to
  the student afterwards.
- **Root Cause:** The `retrieval_code` existed only in page memory until
  the server acknowledged job creation; nothing durable was written
  locally before the network call.
- **Prevention / Regression Test:** Persist the `retrieval_code` (with the
  package and sketch metadata) to the local cache **before** issuing
  `fetch('/jobs')`, and reconcile the cached entry with the server
  response on reconnect. Regression test: simulate a failed/aborted job
  creation in the webapp tests and assert the code is recoverable from
  local cache and the job can be resumed or re-submitted without a new
  code.

## 5. web.py concurrent JSON writes — lock/truncation race

- **Boundary:** Teacher audit app persistence (`audit-app/web.py`).
- **Symptom:** Concurrent requests in the audit app's web server
  intermittently produced truncated or corrupt JSON state files, losing
  the tail of the file.
- **Root Cause:** Multiple request handlers wrote the same JSON file
  without serialisation: interleaved open/truncate/write sequences let a
  shorter write land inside a longer one, and readers could observe a
  partially written file.
- **Prevention / Regression Test:** All writes to a shared JSON file go
  through one lock and an atomic replace (write to a temporary file, then
  rename over the target); no handler writes the file directly.
  Regression test: hammer the affected endpoint with concurrent writes
  in `audit-app/tests/` and assert the file parses as JSON and contains
  every committed record after the run.

## 6. Test suites coupled to the working directory

- **Boundary:** Audit-app / webapp test harness (`audit-app/tests/`).
- **Symptom:** Two distinct failures of the same class: (a)
  `test_web.py` passed or failed depending on a `/tmp` working directory
  (the v65-era failure — the test assumed paths relative to the caller's
  cwd); (b) `test_export_critiques.py` failed with an import error when
  run from the repository root because the module under test was resolved
  relative to cwd rather than to the test file.
- **Root Cause:** Tests (and the imports they exercise) resolved paths
  against the process working directory instead of anchoring to
  `__file__` / the package root, so the suite's result depended on where
  the runner happened to stand.
- **Prevention / Regression Test:** Tests anchor every path and import to
  the file location, never to cwd. Regression rule: the full audit-app
  suite must pass when invoked from the repository root **and** from an
  unrelated directory (for example `/tmp`); both invocations are part of
  the acceptance run for any test-harness change.

## 7. Parakeet WASM/ONNX blocked by COOP/COEP and CORS constraints

- **Boundary:** Student webapp transcription runtime (Parakeet WASM/ONNX
  in `webapp/`).
- **Symptom:** The in-browser Parakeet transcription model failed to load
  or run when the page was not served with cross-origin isolation:
  `SharedArrayBuffer` was unavailable, and credentialless cross-origin
  fetches of the ONNX model/wasm assets were blocked or failed CORS.
- **Root Cause:** WASM threads require COOP/COEP headers
  (`Cross-Origin-Opener-Policy: same-origin`,
  `Cross-Origin-Embedder-Policy: credentialless` or `require-corp`), and
  every subresource — model, wasm, worker scripts — must then be
  same-origin or carry compatible CORP/CORS headers; a single
  non-compliant asset breaks the whole load.
- **Prevention / Regression Test:** Serve the webapp with the COOP/COEP
  credentialless header set and keep all Parakeet assets same-origin (or
  CORP-served). Regression check: load the transcription page in the
  webapp test harness, assert `crossOriginIsolated === true`, and run a
  real short transcription before any change to headers, hosting, or
  asset layout is accepted.

## 8. Audit-app modular split — bare-global `NameError`

- **Boundary:** Teacher audit app module structure (`audit-app/web.py`
  split into `server.py` / `media.py`; fixed in Wave BT-5).
- **Symptom:** After `web.py` was split into modules, the coded-export
  path crashed with `NameError`: `server.py` referenced `audit` (and
  `sys`) and `media.py` referenced `audit`, `os`, and `shutil` as bare
  globals that no longer existed in the new modules' namespaces.
- **Root Cause:** The original monolith relied on module-level names
  being visible everywhere; the split moved functions into modules whose
  `__getattr__`/global namespace does not resolve names defined only in
  the sibling or parent module. The code was moved, its imports were not.
- **Prevention / Regression Test:** Every module imports every name it
  uses, directly; no module relies on another module's globals.
  Regression tests (BT-5): the coded-export path is exercised end to end
  in `audit-app/tests/test_web.py` — after the fix the full suites
  passed (test_web 485, test_audit 133 checks, webapp 176). Any future
  split or move runs the full suite, not only the moved module's tests.

## 9. YouTube preview `<iframe>` blocked by `COEP: credentialless`

- **Boundary:** Student webapp (`webapp/_headers` COOP/COEP isolation <->
  YouTube IFrame Player API in `webapp/js/main.js` / `ytapi.js`).
- **Symptom:** Valid, embeddable YouTube links rendered a grey sad-page
  broken frame in Section 5 (`#ytPreviewSlot`) on `best-take.pages.dev`,
  and `YT.Player`'s `onError` never fired.
- **Root Cause:** `COEP: credentialless` relaxes subresources, not
  cross-origin `<iframe>` documents. YouTube `/embed/*` sends only
  `cross-origin-embedder-policy-report-only: require-corp` (not enforced),
  and `new YT.Player('ytPreviewPlayer', ...)` injected a plain `<iframe>`
  without the `credentialless` attribute.
- **Prevention / Regression Test:** Keep `COOP`/`COEP` intact; pre-create
  `<iframe id="ytPreviewPlayer" credentialless>` (setting `credentialless`
  strictly before `src`) with `enablejsapi=1` before attaching `YT.Player`,
  guard Firefox (`crossOriginIsolated && !('credentialless' in HTMLIFrameElement.prototype)`)
  with a plain-text fallback, and arm a 10 s `onReady` watchdog. Covered in
  `webapp/tests/run-tests.mjs` (`2.9.8` suite).

---

## Standing rules promoted from this ledger

1. `schema.sql` is the only schema truth; code, migrations, and production
   must all be checkable against it in one command.
2. No D1 query ships without an `EXPLAIN QUERY PLAN` check for `SCAN` on
   its main table.
3. No field from an unsigned or unverified payload is ever trusted —
   presence is not authentication.
4. Any value the user would need after a network failure is persisted
   locally before the network call that depends on it.
5. Shared-file writes are locked and atomic (temp file + rename), always.
6. Tests must pass from any working directory; cwd is never an input.
7. Cross-origin isolation headers and asset origins are part of the
   transcription feature's contract and are regression-tested with it.
8. A module split is not done until every moved module imports its own
   names and the full suite — not the moved part alone — passes.
9. Any cross-origin `<iframe>` embedded inside a `COEP`-isolated page must
   be created with `credentialless` before `src`, guarded for unsupported
   browsers, and paired with an `onReady` watchdog.
