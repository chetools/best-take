# Best Take Operations

Secret-free operations map for cold-start recovery. This file names every
component, host, command, and secret **by name and purpose only** — it contains
no token values, keys, Sheet IDs, or personal `workers.dev` subdomains, and
none may ever be added. For account bootstrap see
[skills/BOOTSTRAP.md](skills/BOOTSTRAP.md); for disaster recovery see
[TAKEOVER-RUNBOOK.md](TAKEOVER-RUNBOOK.md).

## Recommended 1-click path for new instructors: Setup Wizard

Double-click `Start-Setup.bat` (Windows) or `Start-Setup.command` (macOS) at the repo root, or run `node scripts/setup-wizard.mjs`. The zero-dependency wizard binds strictly to `127.0.0.1`, requires a per-session CSRF token on every POST, signs the instructor in to their own Cloudflare account (`wrangler login`), creates D1 `hw-grading`, applies `worker/schema.sql`, deploys the Worker with a temporary `wrangler.local.toml`, generates and sets `ADMIN_TOKEN` / `GRADING_TOKEN` / `SIGNING_SECRET` without ever printing them, smoke-tests the Worker, writes `pkg-config.json` + `grade-config.json` (mode `0600`) to `~/best-take-secrets/` outside git, with a copyable Muse bootstrap prompt, and only then optionally deploys `webapp/` to Pages under a unique `best-take-<6-char-hex>` project name (checkbox default off — the shared `best-take.pages.dev` app works with any private Worker via `?w=`), so a Pages failure can never leave a deployed Worker without local configs. Live Step 2 progress is served at `GET /api/progress` (secret-free). If an `hw-grading` Worker already exists it refuses to overwrite `SIGNING_SECRET`; `--rotate-tokens-only` rotates only `ADMIN_TOKEN`/`GRADING_TOKEN`. Tests: `node scripts/setup-wizard.test.mjs`.

## Component & hosting map

| Path | What it is | Hosted where |
|---|---|---|
| `webapp/` | Student submission app: static page, no build step, plain JS modules; in-browser transcription, grading-job send/retrieval, submission ZIP; links students to BestTake Record at `./record/` | Cloudflare Pages at `best-take.pages.dev` (root of the combined bundle); `webapp/_headers` sets COOP `same-origin` + COEP `credentialless` (required for the transcription runtime) |
| `clickrec/` | **BestTake Record**: browser two-camera recorder (laptop webcam = board view, phone paired via QR code = room view), pause/resume, Cut & Export smart rendering; React + Vite + TypeScript | Served at `best-take.pages.dev/record/` from the combined bundle (`clickrec/dist/` built with `VITE_BASE_PATH=/record/`, service worker scoped to `/record/`); no installation for students |
| `worker/` | Grading API Worker `hw-grading` (`worker/worker.js`) + D1 database(s): prompt packages, grading jobs, signed grade receipts; `worker/schema.sql` is the fresh-database schema | Cloudflare Workers + D1, bound as `DB` (see `worker/wrangler.toml`, placeholder `database_id` only) |
| `audit-app/` | Teacher Audit: local review app (Windows-first; `run-web.bat` / `run-web.sh`, port 8766), Canvas download + cross-checks, signed-receipt verification | Runs locally on the teacher's machine; auto-updates from the Ed25519-signed static feed at `best-take-audit-updates.pages.dev` (Cloudflare Pages) |
| `scripts/` | Release tooling: `scripts/build_audit_feed.py` builds and Ed25519-signs the Teacher Audit update feed; `scripts/build-pages-bundle.mjs` builds the combined `best-take.pages.dev` bundle (`webapp/` + `clickrec/` at `record/`) | Run locally at release time; audit feed deployed to the audit-updates Pages project, Pages bundle deployed to the `best-take` Pages project |
| `skills/` | Muse skills + fresh-account bootstrap kit: `local-prompt-package-builder` (teacher package creation), `local-grading-poll` (grading poll/claim/post), `bootstrap.sh`, `doctor.mjs` | Installed into a Muse account at `~/workspace/custom-skills/`; primary grader polls every 15 s, overflow/hot-standby grader every 60 s |

## Build / deploy / release commands

Verified from the scripts and manifests in this repo. Deploy commands that
publish to Cloudflare require the operator's own Cloudflare/Wrangler auth
(see Bring-Your-Own-Secrets); nothing here embeds credentials.

### Student webapp + BestTake Record (`webapp/` + `clickrec/` → `best-take.pages.dev`)
Students use one link only: `https://best-take.pages.dev/` (the homework link
in Canvas). The submission page links to BestTake Record at `./record/`, which
opens in a new tab. Build and deploy both together as one Pages bundle —
never deploy `webapp/` alone, or `/record/` will 404:
```bash
node scripts/build-pages-bundle.mjs            # build + assemble .pages-bundle/ (gitignored)
node scripts/build-pages-bundle.mjs --deploy   # + wrangler pages deploy .pages-bundle --project-name best-take
```
The script builds `clickrec/` with `VITE_BASE_PATH=/record/`, copies all of
`webapp/` (including `_headers`) into `.pages-bundle/`, and copies
`clickrec/dist/` to `.pages-bundle/record/`. Never commit `clickrec/dist/`
or `.pages-bundle/`.

### BestTake Record (`clickrec/`) — development
```bash
cd clickrec
npm install
npm run test     # vitest run
npm run build    # tsc -b && vite build -> dist/
npm run dev      # local development (vite)
npm run preview  # preview the production build
```
For a subpath deployment, build with `VITE_BASE_PATH=/your/subpath/ npm run build`
(see `clickrec/vite.config.ts`); the manifest (`start_url: "./"`) and the
service worker (registered as `./sw.js`, fetch handler limited to its own
registration scope) follow the base path, so under `/record/` they stay
strictly inside `/record/` and never interfere with the root `webapp/` scope.

### Grading Worker + D1 (`worker/` → `hw-grading`)
```bash
node worker/test.mjs                                   # worker test suite
npx wrangler d1 create hw-grading                      # once, fresh account
npx wrangler d1 execute hw-grading --remote --file=worker/schema.sql
cd worker && python3 deploy.py                         # upload preserving bindings/secrets
# or, with the real database_id filled into a local wrangler.toml:
npx wrangler deploy --config worker/wrangler.toml
```
Set Worker secrets with `wrangler secret put <NAME>` or the Cloudflare
dashboard (names below; never values in files). Verify with `GET /` on the
Worker address: it reports service, version, and `storage: "d1"`.

### Teacher Audit (`audit-app/`, local) + signed update feed
Run locally (standard library only):
```bat
audit-app\run-web.bat        :: Windows
```
```bash
bash audit-app/run-web.sh    # macOS/Linux, http://127.0.0.1:8766
```
Build and sign a release feed, then deploy it:
```bash
AUDIT_UPDATE_ED25519_PRIVKEY_HEX=<operator-supplied> \
  python3 scripts/build_audit_feed.py --out dist/audit-feed
# or: python3 scripts/build_audit_feed.py --privkey-file <path-outside-git>
npx wrangler pages deploy dist/audit-feed --project-name best-take-audit-updates
```
The feed builder self-verifies the manifest against the Ed25519 public key
pinned in `audit-app/updater.py` and refuses to build if the private key does
not match it.

### Muse skills / graders (`skills/`)
```bash
bash skills/bootstrap.sh                 # install skills, migrate configs, render poll hook, run unit tests
node skills/doctor.mjs                   # full validation (package builder + grader)
node skills/doctor.mjs --grader-only     # overflow/hot-standby grader validation
```
Then register `~/hooks/scripts/grading-poll.sh` as the `grading-poll` hook:
15 s interval for the primary grader, 60 s for the overflow grader. Full
procedure: [skills/BOOTSTRAP.md](skills/BOOTSTRAP.md).

## Bring-Your-Own-Secrets inventory

Names and purpose only. Every value is supplied by the operator at setup time,
stored only in Cloudflare secret storage, a mode-`0600` config file outside
git, or the operator's password manager — never in this repo, chat, or logs.

| Secret / credential | Purpose | Where it lives |
|---|---|---|
| Cloudflare / Wrangler auth | Deploy Workers/Pages, manage D1, set Worker secrets | Operator's Cloudflare account login / API token, outside git |
| `ADMIN_TOKEN` | Teacher package-admin API on the `hw-grading` Worker | Worker secret; copy in package-builder `config.json` (mode `0600`) |
| `GRADING_TOKEN` | Grading poll/claim/result API on the `hw-grading` Worker | Worker secret; copy in each grader's `config.json` (mode `0600`) |
| `SIGNING_SECRET` | HMAC key signing every grade receipt — **immutable**: rotating it breaks verification of all historical grades | Worker secret only; never rotate, never copy into configs |
| Ed25519 private signing key (`AUDIT_UPDATE_ED25519_PRIVKEY_HEX` or `--privkey-file`) | Signs Teacher Audit auto-update feed manifests; matching public key is pinned in `audit-app/updater.py` | Operator's password manager / file outside git, supplied only at release-build time |
| Google Sheet ID + tab (optional) | Durable cross-semester grading log appended by graders (`sheetId`, `sheetTab`, `gradedBy` config keys) | Grader `config.json` (mode `0600`) only |

## Cold-start AI + Muse recovery checklist

For a brand-new AI account and/or fresh Muse account with zero prior history:

1. Clone `chetools/best-take` and read this file, then
   [skills/BOOTSTRAP.md](skills/BOOTSTRAP.md) (Cold-Start Quick-Start) and
   [TAKEOVER-RUNBOOK.md](TAKEOVER-RUNBOOK.md).
2. Decide the track: isolated staging drill, production failover (rotate
   `ADMIN_TOKEN`/`GRADING_TOKEN`, **never** `SIGNING_SECRET`), or 60 s
   overflow grader (no rotation, distinct `gradedBy` slug).
3. Attach the config file(s) to the chat — never paste token values. Muse
   chat attachments land in `~/workspace/user/files/`; `bootstrap.sh` checks
   both that directory and `~/workspace/user/`.
4. Run `bash skills/bootstrap.sh`; confirm both unit suites pass (52/52) and
   no plaintext config copy remains in either upload directory.
5. Validate: `node skills/doctor.mjs` (full) or
   `node skills/doctor.mjs --grader-only` (overflow). Confirm exit 0.
6. Register the `grading-poll` hook on `~/hooks/scripts/grading-poll.sh`
   (15 s primary / 60 s overflow), dry-run it, then enable it. Retire the old
   grader's hook on failover so exactly one primary polls.
7. Observe the first live grading wake: package, Completeness/Accuracy,
   injection flags reported in chat; grading log (and sheet row, if
   configured) appended.
8. Before committing anything, secret-scan the diff: zero tokens, zero
   config files, zero Sheet IDs, zero personal `workers.dev` subdomains.
