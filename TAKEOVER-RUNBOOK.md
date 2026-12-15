# Fresh-Account Takeover Runbook — Best Take Grading

Written 2026-12-15 at the single-grader cutover. Purpose: a fresh Muse
account (or a rebuilt one) takes over Best Take homework grading and
package creation from Muse Wonder, with no secret ever printed, pasted
in chat, or committed.

## What exists

- Worker: `hw-grading` on Cloudflare (the account's Workers service).
  Live version reported at its root endpoint on 2026-12-15: **2.16.1**.
  The newest Worker source in this repo (`worker/worker.js`) is
  **2.13.0** — versions 2.14–2.16 are deployed but not in this repo.
  Diff grading-behaviour statements against the deployed Worker, not
  only against this repo, before relying on them.
- Databases: Worker D1 bindings (current semester + next semester).
  Historical packages and jobs are never modified by a takeover.
- Secrets on the Worker (names only; values are never readable through
  the API): `GRADING_TOKEN`, `ADMIN_TOKEN`, `SIGNING_SECRET`,
  `VAPID_PRIVATE_KEY`, `VAPID_PUBLIC_KEY`. **Never rotate or replace
  `SIGNING_SECRET`** — every historical signed grade depends on it.
- Skills (secret-free copies in this repo, under `skills/`):
  `local-grading-poll` (grading) and `local-prompt-package-builder`
  (package creation). Their live `config.json` files are never in a
  repo; each skill ships only `config.example.json`.

## Takeover steps

1. **Install the skills.** Copy `skills/local-grading-poll` and
   `skills/local-prompt-package-builder` from this repo into the new
   account's `~/workspace/custom-skills/`.
2. **Rotate the tokens (this is the revocation step).** In one script
   run, with the teacher's approval: generate a fresh 64-character
   `GRADING_TOKEN` and a fresh `ADMIN_TOKEN` inside the script, PUT
   each as a Worker secret through the Cloudflare API (connector
   `custom.cloudflare`, `PUT /accounts/<account>/workers/scripts/hw-grading/secrets`),
   and write them into the two skills' `config.json` files in the same
   run (grading token → `local-grading-poll/config.json` key
   `gradingToken`; admin token → `local-prompt-package-builder/config.json`
   key `adminToken`). Print only HTTP status and token lengths. Set
   each `config.json` to mode 0600. Leave `SIGNING_SECRET` untouched.
   The old account's copies stop working the moment the PUT lands.
3. **Fill the rest of the grading config.** In
   `local-grading-poll/config.json`, set `worker` to the Worker URL and,
   optionally, `sheetId`, `sheetTab`, and `gradedBy` (the new account's
   slug) for the gradings sheet rows. These three keys are settings,
   not secrets, and are the only place the sheet ID may live.
4. **Verify before enabling anything.**
   - `node scripts/grade_jobs.mjs test` equivalent: run
     `node scripts/grade_jobs.test.mjs` in `local-grading-poll`
     (all tests must pass; the suite never touches the live config).
   - `node scripts/grade_jobs.mjs list` must return the pending list
     (an empty list is a pass). A 401 means the rotation in step 2 did
     not land in this config — stop and redo step 2, never guess a token.
   - `node scripts/pkg_admin.mjs list` in `local-prompt-package-builder`
     must return the package list.
5. **Install the poll.** Copy
   `local-grading-poll/scripts/poll.sh.template` to
   `~/hooks/scripts/grading-poll.sh`, replacing `__CONFIG_PATH__` with
   the absolute path of the grading `config.json`, make it executable,
   and register the `grading-poll` hook at a **15-second** interval
   with the wake prompt from the skill. Dry-run the hook: silent with
   pending 0 is a pass; a 401 in the dry run means do not enable.
   Then enable it. Muse on this account is the **sole grader**:
   15-second poll, at most **7** jobs in flight (ledger at
   `~/hooks/state/grading-active.json`, maintained by
   `grade_jobs.mjs` in that shared state directory).
6. **Retire the old account.** Disable its `grading-poll` hook. Its
   tokens are already revoked by step 2. Archive, do not delete, its
   local grading log (`~/workspace/goals/hw-signing/hidden_files/grading-log.md`).
7. **First graded job check.** After the first real wake, confirm the
   job's report appears in chat, one line is appended to the local
   grading log, and (if the sheet keys are set) one row is appended to
   the sheet. If any of the three is missing, the takeover is not done.

## Disaster recovery (account lost, no rotation possible first)

1. Do not attempt to recover token values from the old account; they
   are not stored anywhere readable.
2. Follow the takeover steps from step 1. The rotation in step 2 works
   from any account with Cloudflare connector access to the Worker,
   and is what re-establishes grading.
3. Jobs that were claimed by the lost account expire on their own after
   the 15-minute claim lease and return to the pending list; they are
   graded again from scratch. No job is lost.
4. Historical packages, jobs, and signed grades in D1 are unaffected:
   nothing in this runbook writes to D1, and `SIGNING_SECRET` is never
   touched, so the Teacher Audit App keeps verifying past semesters.

## Invariants

- No token or secret is ever printed, logged, pasted in chat, or
  committed. Config files are mode 0600 and stay out of every repo.
- The frozen `chetools/muse` repo receives no commits or pushes.
- One grader only. A second polling account is added only by a fresh
  decision that also re-staggers the poll intervals (the 2026-11-27
  D1 rows-read incident was a multi-poller failure).
