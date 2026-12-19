# hw-grading — Best Take grading Worker

The Cloudflare Worker for the HW Signing v2 flow (see
`../SPEC.md`, Current state, in the canonical tree
`~/workspace/hw-signing-simplify-2026-11-27/repo/hw-signing-v2/`).
This README describes Worker 2.12.0. It holds prompt packages and
grading jobs in a D1 database. It does not replace the v1 signing
Worker; v1 assignments keep using that Worker unchanged.

What it stores, and what it never stores:

- Packages: the frozen prompt-package text, its SHA-256 content hash,
  lifecycle status, trial grades and any trial-gate override reason.
- Jobs: the student's scrubbed transcript, the audio and transcript
  fingerprints, the signed result (grades, critique, receipt), and
  a lookup hash of the student's retrieval code (SHA-256 of
  `"<pkg>\n<code>"`; the only retrieval credential stored). An
  ungraded job expires 7 days
  after creation; a graded job expires 180 days after grading; the
  transcript is kept for the whole graded lifetime (since 2.7.0)
  and the row's fields are nulled at expiry.
- Never stored: a student's name, Canvas identity, YouTube link,
  video title or channel name.

## Multi-professor OpenRouter setup (2.18.0)

One shared Cloudflare Worker can serve multiple professors with **one shared `SIGNING_SECRET`**, **isolated personal admin tokens**, and **per-professor AES-GCM encrypted OpenRouter keys**:

1. Apply the additive migration to the active D1 database:
   `npx wrangler d1 execute hw-grading --remote --file=worker/migrate_2180.sql`
2. Set the two Worker-only secrets (never commit or put in `audit-app` updates):
   ```powershell
   npx wrangler secret put KEY_ENCRYPTION_SECRET --config worker/wrangler.toml
   npx wrangler secret put TEACHER_INVITE_CODE --config worker/wrangler.toml
   ```
3. Email the `TEACHER_INVITE_CODE` to colleagues. Each professor opens Teacher Audit (`/packages`), enters the invite code + their own OpenRouter API key, and clicks **Activate My Account** (`POST /teachers/register`). Rotating `TEACHER_INVITE_CODE` blocks only new signups; already-activated professors' personal tokens keep working.
4. Packages created with a personal token set `owner_id`, restrict `/admin/packages*` access to that owner (master `ADMIN_TOKEN` stays super-admin), and decrypt that owner's OpenRouter key during grading (`anthropic/claude-haiku-5.5` default).

## Endpoints

All JSON. CORS `*`; `OPTIONS` returns a bodyless 204.
Admin and grading routes require the configured token, sent either as
`Authorization: Bearer <token>` or as the dedicated header
(`X-Admin-Token` / `X-Grading-Token`, which the teacher skills'
scripts send), compared in constant time. A missing token
configuration fails closed (500), a wrong token gets 401.

| Route | Auth | Purpose |
|---|---|---|
| `GET /` | — | `{service, version, storage:"d1"}` |
| `POST /youtube-check` | — | `{url}` → parse the video ID (watch / youtu.be / shorts / live / embed), ask YouTube oEmbed server-side, return `{video_id, status, title, checked_at}`; status is `ok` or `private_or_missing`; no token is returned (2.8.0); the oEmbed title is returned to the caller so the student can recognise the video — nothing about the link is stored |
| `POST /package/homework` | — (the link's content hash binds the request) | `{pkg, pkg_content_sha256}` → `{pkg, homework}`: only the package text's Homework description section, for the student page's header (2.12.0). The package is resolved by hash as at job creation and must be open; the lecture portions and grading basis are never returned. A package with no Homework description section is refused (422) |
| `POST /jobs` | retrieval data | create a grading job → `{job_id, created_at, expires_at, pkg}`; `pkg` is the version the job is graded under (the version its link hash resolves to). `kind`, `youtube_*` and `push_subscription` fields are not read; a body carrying them is accepted and they are ignored. A duplicate (same package, recording, transcript hash and transcription run identifier, 2.9.0) returns `{duplicate:true, job_id, created_at, expires_at, pkg, status}` — status only, no result bundle |
| `POST /jobs/status` | retrieval code only | `{status, expires_at}` (`expires_at` is the current governing expiry: creation + 7 days while ungraded, graded_at + 180 days once graded); while queued/claimed also `queue_ahead` (jobs ahead in the global grading queue); when `ready` the signed result bundle; every wrong code returns the identical 403 |
| `POST /jobs/finalize` | retrieval code only | turn the job into the final submission job: marks the job final (the one-final-per-recording rule was eliminated in 2.9.0; finalize refuses nothing across jobs). No video is bound: a graded job's bundle is held in the no-video form (`youtube_video_sha256` `"none"`, the form a link-less job is signed in at grading), and a bundle bound under an earlier version is brought to that form and re-signed. `youtube_*` fields sent by older pages are accepted and ignored; requests without them work identically. Finalizing a job that is already final succeeds idempotently with its current receipt |
| `GET /grading/pending` | GRADING_TOKEN | queued jobs (incl. expired claims) in the current semester database: job id, package, creation time, transcript length (no `kind`, 2.8.0) |
| `POST /grading/claim` | GRADING_TOKEN | claim one job for 15 min; returns the transcript, fingerprints, versions and the full package text (no `kind`, 2.8.0) |
| `POST /grading/result` | GRADING_TOKEN | post grades + critique for a claimed job; the body must name the claim instance (`claimed_at`, issued at claim time) — a result naming no `claimed_at` is rejected (2.8.0); signs the result and stores it |
| `POST /verify-grade` | — | recompute a grade receipt from the result bundle → `{valid}` |
| `POST /admin/packages` | ADMIN_TOKEN | `{pkg_name, text}` → creates the next version as `draft` |
| `GET /admin/packages` | ADMIN_TOKEN | all package versions with metadata (no text) |
| `GET /admin/packages/<pkg>` | ADMIN_TOKEN | one full package record, including text; `<pkg>` is `"<name> v<version>"`, URL-encoded. With `?text_offset=N&text_length=M` (2.3.0), `text` holds only that slice (counted in Unicode code points, length at most 20,000) and the record adds `text_offset` and `text_total` |
| `POST /admin/packages/<pkg>/status` | ADMIN_TOKEN | lifecycle transition (see below) |

Package lifecycle: `draft → trialled → open → closed → retired`,
plus `draft → retired`. Moving to `trialled` requires
`trial: {completeness, accuracy}`; below 5/5 it also requires an
`override_reason`, which is stored on the package. Jobs are accepted
only against `open` packages, and the content hash in the job request
must match the stored package text.

Version resolution (2.8.0): at job creation the Worker verifies
the request's hash against the requested version in the current
semester database, and the job is created under that version —
there is no upgrade to a newer open version. If the resolved
version is not `open`, creation fails with a 409 error naming the
version as closed. All operations route to the current semester
database only (the `db_meta` `current_binding` pointer in the
primary database); other semester databases are not queried.

Job creation rules: every job is created as `practice`
(`/jobs/finalize` marks a job final); the transcript is non-empty
and at most 200,000 characters; the retrieval code matches
`^[A-Za-z0-9]{8,128}$` and is unique per package (by its lookup
hash, SHA-256 of `"<pkg>\n<code>"`). Dedup (2.9.0) is by
package, audio SHA-256, transcript SHA-256 and the
per-transcription run identifier together: a submission matching
a live job on all four is answered as a duplicate carrying status
only; the same recording re-transcribed, or the same transcript
from different audio, is a new job. A transcript of fewer than 10
words is refused, and creations are capped at 300 new jobs per
package per day. Every non-duplicate creation must carry the
proof-of-work chain (2.10.0; bound to the package and the as-sent
transcript in 2.11.0): one proof per transcription chunk, spent
only after the job INSERT succeeds; enforcement (POW_REQUIRED)
remains off in the permissive phase. There is no one-final rule:
any number of jobs for one recording may be final.

Grade signing (format v2): the receipt is the base64url
HMAC-SHA-256, keyed by SIGNING_SECRET, over the canonical lines
`2, job_id, audio_sha256, transcript_sha256, pkg,
pkg_content_sha256, completeness, accuracy, critique_sha256,
youtube_video_sha256-or-"none", t`. Bundles signed by Worker
2.7.0 or later carry one further line, `chromaprint_sha256`
(the SHA-256 of the job's raw fingerprint bytes, or "none"),
between `youtube_video_sha256` and `t`; `/verify-grade` chooses
the form from the bundle itself (see `../SPEC.md`, Result bundle
and grade signing). `/verify-grade` recomputes it;
any altered grade, critique, fingerprint or hash fails.

Removed in 2.8.0: Web Push (no subscriptions are accepted or
stored, no push is sent, no VAPID key is advertised), the duration
statistics endpoints (`POST /stats/duration`,
`GET /admin/duration-stats`), and `POST /jobs/retrieved` (its only
effect was stamping the write-only `retrieved_at` column).

## Setup (per teacher, own Cloudflare account)

1. Create a Worker named `hw-grading` (Workers & Pages > Create).
   Turn on two-factor sign-in for the account.
2. Create a D1 database named `hw-grading` (Storage & Databases >
   D1) and bind it to the Worker as `DB` (Worker > Settings >
   Bindings). Note the database ID if you deploy with wrangler.
3. Apply `schema.sql` to the database (D1 console, or
   `wrangler d1 execute hw-grading --remote --file=schema.sql`).
4. Set the secrets (Worker > Settings > Variables and Secrets, each
   as a Secret; use a password-manager generator, 32+ characters for
   the three tokens):
   - `SIGNING_SECRET`
   - `ADMIN_TOKEN`
   - `GRADING_TOKEN`
5. Deploy the code: `python3 deploy.py` (uploads via the /content
   endpoint, preserving all bindings and secret values), or
   `wrangler deploy` with the real `database_id` filled into
   `wrangler.toml`.
6. Check `GET /` on the Worker's `workers.dev` address: it reports
   the service, version and `storage: "d1"`.

## Limits

- One claim at a time per job; a claim lasts 15 min, after which the
  job returns to the queue.
- Jobs expire 7 days after creation if ungraded, or 180 days after
  grading once graded, retrieved or not: on expiry the row's fields
  (transcript and result included) are nulled and the row is marked
  expired, not deleted.
  Retrieval before expiry is the student's responsibility; the page
  keeps the retrieval code in the browser for that window.
- Retrieval codes are created with at least 8 characters (letters
  and numbers, at most 128). The minimum is enforced at job creation
  only; codes created before 2.4.1 with fewer characters still
  retrieve their jobs.
- Transcript at most 200,000 characters; critique at most 20,000;
  package text at most 500,000.
- Two calls per student job reach this Worker before grading (check +
  create) and one after (status); grading adds three per job. Well
  inside the Cloudflare free plan at class scale.

## Tests

`node test.mjs` — runs the Worker against an in-memory D1 shim with a
stubbed fetch (oEmbed). No network, no live account.
