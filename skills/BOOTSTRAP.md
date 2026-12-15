# Best Take Fresh-Account Bootstrap Runbook

This guide covers bootstrapping a fresh account for Best Take homework grading and package creation. It supports two tracks: an **isolated staging drill** (`hw-grading-staging`) and **production failover**.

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
- Move `~/workspace/user/*-config.json` to their skill directories and enforce `chmod 600`.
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
