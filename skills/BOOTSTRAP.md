# Best Take Fresh-Account Bootstrap Runbook

This guide covers bootstrapping a fresh account for Best Take homework grading and package creation. It supports three tracks: an **isolated staging drill** (`hw-grading-staging`), **production failover**, and a **60-second overflow / hot-standby grader** (grader-only).

## Cold-Start Quick-Start

Brand-new account, zero prior history? One step: attach the config file(s) you were given (`pkg-config.json` and/or `grade-config.json`) to the chat — never paste token values into chat — then tell the agent:

> Clone `chetools/best-take`, run `bash skills/bootstrap.sh`, then validate with `node skills/doctor.mjs` (or `node skills/doctor.mjs --grader-only` if you only attached `grade-config.json`). Register the `grading-poll` hook on `~/hooks/scripts/grading-poll.sh` at the interval I specify (15 s primary, 60 s overflow), dry-run it, then enable it. Never print or commit any token, config file, Sheet ID, or personal `workers.dev` subdomain.

Muse chat file attachments land in `~/workspace/user/files/`; `bootstrap.sh` checks both `~/workspace/user/files/` and `~/workspace/user/`, moves configs into `~/workspace/custom-skills/.../config.json` at mode `0600`, and leaves no plaintext copy behind in either directory.

For full background, architecture, and disaster recovery procedures, see [TAKEOVER-RUNBOOK.md](../TAKEOVER-RUNBOOK.md).

---

## Security Invariants & Rules

1. **Zero Secret Leakage:** Never print, log, paste in chat, or commit tokens, secrets, Google Sheet IDs, or personal `workers.dev` subdomains.
2. **Never Rotate `SIGNING_SECRET`:** Rotate `ADMIN_TOKEN` and `GRADING_TOKEN` only. Every historical signed student grade verifies against `SIGNING_SECRET`. Rotating it breaks verification across all previous semesters.
3. **Keep Staging Drills Outside Git:** Keep `~/tmp/best-take-staging-drill/` and all temporary files completely outside any git repository. Never stage or commit any `config.json`.
4. **Config Protection:** `bootstrap.sh` enforces mode `0600` on all `config.json` files and will never overwrite existing `config.json` files in `~/workspace/custom-skills/`.
5. **Fail Closed:** `doctor.mjs` fails closed if configs are missing, have permissions wider than `0600`, hold `REDACTED`, or fail live checks.

---

## Track A: Isolated Staging Drill (`hw-grading-staging`)

Use this drill to test bootstrapping end-to-end without touching production workers or grading state.

### 1. Set Up Isolated Drill Directory
Run in an ephemeral location outside git:
```bash
mkdir -p ~/tmp/best-take-staging-drill
cd ~/tmp/best-take-staging-drill
```

### 2. Stage Config Files
Write staging configs to `~/workspace/user/` (mode 0600):
```bash
mkdir -p ~/workspace/user
cat <<'EOF' > ~/workspace/user/pkg-config.json
{"worker":"https://hw-grading-staging.<staging-account>.workers.dev","adminToken":"<staging-admin-token>"}
EOF
cat <<'EOF' > ~/workspace/user/grade-config.json
{"worker":"https://hw-grading-staging.<staging-account>.workers.dev","gradingToken":"<staging-grading-token>"}
EOF
chmod 600 ~/workspace/user/pkg-config.json ~/workspace/user/grade-config.json
```

### 3. Run Bootstrap
From the `chetools/best-take` repository:
```bash
./skills/bootstrap.sh
```
`bootstrap.sh` will:
- Verify `node` (>= 18), `jq`, and `curl`.
- Copy skills to `~/workspace/custom-skills/` without overwriting existing configs.
- Move `pkg-config.json` / `grade-config.json` from `~/workspace/user/files/` or `~/workspace/user/` (chat attachments land in `files/`) to their skill directories, enforce `chmod 600`, and leave no plaintext copy in either directory.
- Create `~/hooks/state/` and `~/hooks/state/grading-work/`.
- Render `~/hooks/scripts/grading-poll.sh` (mode 0700).
- Run and pass `pkg_admin.test.mjs` and `grade_jobs.test.mjs`.

### 4. Validate with Doctor
```bash
node skills/doctor.mjs
```
Confirms config modes (<= 0600), live worker listing (exit 0), poll script paths, and dry-run execution.

### 5. Drill Teardown
Clean up drill configs and temporary files from `~/tmp/best-take-staging-drill`.

---

## Track B: Production Failover

When a new account must take over live production grading:

### 1. Revocation & Token Rotation (Production Worker)
On Cloudflare Worker `hw-grading`, generate fresh 64-character tokens and update secrets via the Cloudflare API or dashboard:
- Set `ADMIN_TOKEN` to new fresh token.
- Set `GRADING_TOKEN` to new fresh token.
- **CRITICAL:** DO NOT touch or rotate `SIGNING_SECRET`.

### 2. Stage Production Configs
Write the new credentials into `~/workspace/user/`:
```bash
mkdir -p ~/workspace/user
cat <<'EOF' > ~/workspace/user/pkg-config.json
{"worker":"https://hw-grading.<account>.workers.dev","adminToken":"<new-admin-token>"}
EOF
cat <<'EOF' > ~/workspace/user/grade-config.json
{"worker":"https://hw-grading.<account>.workers.dev","gradingToken":"<new-grading-token>","sheetId":"<optional-sheet-id>","sheetTab":"<optional-tab>","gradedBy":"<account-slug>"}
EOF
chmod 600 ~/workspace/user/pkg-config.json ~/workspace/user/grade-config.json
```

### 3. Run Bootstrap & Doctor
```bash
./skills/bootstrap.sh
node skills/doctor.mjs
```
Ensure both exit code 0.

### 4. Activate Poller & Retire Old Grader
1. Register `~/hooks/scripts/grading-poll.sh` at a 15-second interval in Hatch/Muse.
2. Disable the grading hook on the retired account.
3. Observe the first live grading wake to confirm proper grading report generation and log append.

---

## Track C: 60-Second Overflow / Hot-Standby Grader (Grader-Only)

Use this track to add a second account that grades only when the primary grader is busy or down. The overflow account holds **no** `adminToken` and no package-builder config.

### 1. Export a Grader-Only Config (No Token Rotation)
From the primary grader's existing grading config, export a `grade-config.json` with the **same** `worker` and `gradingToken` — do **not** rotate `GRADING_TOKEN`, or the primary grader's config stops authenticating — but with a **distinct `gradedBy` slug** for this account (so sheet/log rows show which grader graded each job), plus the same `sheetId`/`sheetTab` if sheet logging is used. Attach the file to the new account's chat; never paste its contents.

### 2. Run Bootstrap
```bash
bash skills/bootstrap.sh
```
Chat attachments land in `~/workspace/user/files/`; `bootstrap.sh` checks both `~/workspace/user/files/` and `~/workspace/user/`, moves `grade-config.json` to `~/workspace/custom-skills/local-grading-poll/config.json` at mode `0600`, leaves no plaintext copy behind, renders `~/hooks/scripts/grading-poll.sh`, and runs both unit test suites.

### 3. Validate Grader-Only
```bash
node skills/doctor.mjs --grader-only
```
`--grader-only` skips the package-builder config and `pkg_admin.mjs list` checks, and still fails closed on the grading config (mode <= `0600`, non-`REDACTED`), `grade_jobs.mjs list` (exit 0), poll-script alignment, and the `HATCH_HOOK_DRY_RUN=1` dry-run. Confirm exit code 0.

### 4. Register the Overflow Hook at 60 Seconds
Register `~/hooks/scripts/grading-poll.sh` as the `grading-poll` hook with a **60-second** polling interval and the standard `local-grading-poll` wake instruction, dry-run it, then enable it. Keep the primary grader at **15 seconds**: the primary claims first, and the overflow account only picks up jobs the primary has not claimed within a minute. Job claiming is atomic, so the two graders cannot grade the same job twice.
