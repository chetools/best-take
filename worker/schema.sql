-- HW Signing v2 (hw-grading) D1 schema.
-- Apply once per teacher database:
--   wrangler d1 execute hw-grading --remote --file=schema.sql
-- (or paste into the D1 console). Safe to re-run: IF NOT EXISTS.

-- One row per package version. pkg stores the package NAME; the
-- identifier used in links and jobs is "<name> v<version>".
-- text is the frozen package text; content_sha256 is the SHA-256 hex
-- of text exactly as stored. status: draft / trialled / open /
-- closed / retired. trial_json holds {"completeness":n,"accuracy":n}
-- once trialled; override_reason records a teacher override of the
-- 5/5 trial gate.
CREATE TABLE IF NOT EXISTS packages (
  pkg TEXT,
  version INTEGER,
  text TEXT,
  content_sha256 TEXT,
  status TEXT,
  trial_json TEXT,
  override_reason TEXT,
  created_at TEXT,
  owner_id TEXT,
  PRIMARY KEY (pkg, version)
);

-- One row per grading job. pkg is the package version the job is
-- graded under: the version its link hash resolves to (2.8.0 —
-- there is no upgrade to a newer open version; a job whose link
-- version is not open is refused at creation). The transcript is
-- the student's scrubbed transcript; no name, Canvas identity or
-- YouTube link is stored. kind is "practice" for every job at
-- creation (2.8.0); /jobs/finalize marks a job "final".
-- youtube_video_sha256 is a legacy column, kept so finalize can
-- strip a legacy video hash from a graded bundle by re-signing it
-- in the no-video form; new jobs store NULL there. Retrieval is
-- by code only: code_lookup is the SHA-256 hex of "<pkg>\n<code>"
-- and is the lookup and uniqueness key (one job per code per
-- package, jobs_code_lookup index). Status: queued / claimed /
-- ready / expired. An ungraded job expires 7 days after
-- created_at; a graded job expires 180 days after graded_at
-- (expires_at is also set to that time at grading, and at
-- creation to created_at + 7 days); on expiry transcript,
-- critique, result_json and push_json are nulled. chromaprint is
-- the base64 of the raw fingerprint bytes (little-endian uint32
-- per item), or NULL when the page did not send one; it is used
-- only for the signed bundle's chromaprint_sha256 (dedup, since
-- 2.9.0, is by package, audio SHA-256, transcript SHA-256 and
-- run_id together; see the jobs_one_per_recording index below). The transcript text is kept at
-- grading for the graded job's 180 days, alongside
-- transcript_sha256, and is removed only on expiry. run_id
-- (2.9.0) is the page's per-transcription run identifier, or the
-- empty string when the submitting page sent none; it is part
-- of the dedup key.
-- Legacy columns dropped from use in 2.8.0 remain in the table as
-- inert columns: the Worker's INSERT still lists them with constant
-- values (retrieval_name '', code_salt/code_hash NULL,
-- youtube_status 'none', retrieved_at NULL) so it runs against live
-- databases, so a fresh database must carry them too or job
-- creation fails on the INSERT.
CREATE TABLE IF NOT EXISTS jobs (
  job_id TEXT PRIMARY KEY,
  pkg TEXT,
  retrieval_name TEXT DEFAULT '',
  code_lookup TEXT,
  code_salt TEXT,
  code_hash TEXT,
  kind TEXT,
  status TEXT,
  transcript TEXT,
  audio_sha256 TEXT,
  transcript_sha256 TEXT,
  chromaprint TEXT,
  versions_json TEXT,
  youtube_status TEXT DEFAULT 'none',
  youtube_video_sha256 TEXT,
  completeness INTEGER,
  accuracy INTEGER,
  critique TEXT,
  result_json TEXT,
  receipt TEXT,
  push_json TEXT,
  claimed_at TEXT,
  claim_expires TEXT,
  created_at TEXT,
  graded_at TEXT,
  retrieved_at TEXT,
  expires_at TEXT,
  run_id TEXT
);

-- One job per retrieval code per package. NULL code_lookup rows
-- (pre-code-only jobs) never clash under a unique index.
CREATE UNIQUE INDEX IF NOT EXISTS jobs_code_lookup
  ON jobs (pkg, code_lookup);

-- The one-final-per-(package, recording) rule is eliminated in
-- 2.9.0: there is no jobs_one_final index. "Final" is a per-job
-- state only; any number of jobs for one recording may be final.

-- One live job per (package, audio fingerprint, transcript hash,
-- transcription run identifier) (2.9.0, replacing the 2.6.0
-- (package, audio) index): the dedup backstop. A submission is a
-- duplicate only when all four values match a live job — a
-- byte-identical resubmission of one transcription. The same
-- recording re-transcribed is a new job. Expired jobs fall
-- outside the index: an expired job does not block a fresh job.
CREATE UNIQUE INDEX IF NOT EXISTS jobs_one_per_recording
  ON jobs (pkg, audio_sha256, transcript_sha256, run_id)
  WHERE status <> 'expired';

-- Spent proof-of-work records (created 2.9.0 for the single-shot
-- token; since 2.10.0 the only proof is the per-chunk chain):
-- one row per created job, keyed by the chain's binding-link
-- digest, so the insert that records a spend is the atomic
-- replay check and a chain is single-use. A chain has no bucket:
-- the bucket column is a legacy of the 2.9.0 token, chains store
-- a sentinel value in it, and spent rows are retired by the
-- sweep's age rule.
CREATE TABLE IF NOT EXISTS spent_tokens (
  token_key TEXT PRIMARY KEY,
  bucket INTEGER,
  created_at TEXT
);

-- Per-package daily creation ceiling (2.9.0): one row per
-- package and UTC day, conditionally incremented at creation;
-- counts creations only.
CREATE TABLE IF NOT EXISTS job_creation_counts (
  pkg TEXT,
  day TEXT,
  n INTEGER,
  PRIMARY KEY (pkg, day)
);

-- Semester databases: one database per semester. This schema is
-- applied to every semester database. db_meta is read only in the
-- primary database (binding DB, the Fall 2026 semester database),
-- where it holds just the current pointer: current_binding (the
-- binding of the current semester database — "DB" for the
-- primary, "DB_<TERM>", e.g. DB_2027SP, for later semesters) and
-- current_semester (its label, e.g. "2026fa"). Since 2.8.0 every
-- operation routes to the current semester database only; other
-- semester databases are not queried.
CREATE TABLE IF NOT EXISTS db_meta (
  key TEXT PRIMARY KEY,
  value TEXT
);

-- Status indexes (2.8.1). D1 counts rows_read as rows scanned, not
-- rows returned, and until 2.8.1 the jobs table had no index on
-- status: every /grading/pending poll ran the sweep's five
-- full-table UPDATEs plus its own full-table SELECT, so a
-- 30-second poll by several graders read the whole retained job
-- history (180 days of graded jobs) many times per minute and
-- exhausted the free-tier daily limit of 5,000,000 rows read on
-- 2026-11-27. These indexes cover the pending query and every
-- sweep filter.
CREATE INDEX IF NOT EXISTS jobs_status_created
  ON jobs (status, created_at);
CREATE INDEX IF NOT EXISTS jobs_status_claim_expires
  ON jobs (status, claim_expires);
CREATE INDEX IF NOT EXISTS jobs_status_graded_at
  ON jobs (status, graded_at);
CREATE INDEX IF NOT EXISTS jobs_expires_at
  ON jobs (expires_at);

-- Housekeeping pruning indexes (2.14.2, audit M2).
CREATE INDEX IF NOT EXISTS spent_tokens_created_at
  ON spent_tokens (created_at);
CREATE INDEX IF NOT EXISTS job_creation_counts_day
  ON job_creation_counts (day);

-- OpenRouter grading telemetry (2.17.0, additive — untouched in muse mode).
CREATE TABLE IF NOT EXISTS grading_telemetry (
  job_id TEXT PRIMARY KEY,
  pkg TEXT,
  model TEXT,
  prompt_tokens INTEGER,
  completion_tokens INTEGER,
  cached_tokens INTEGER,
  cost REAL,
  latency_ms INTEGER,
  status TEXT,
  error_code TEXT,
  created_at TEXT,
  owner_id TEXT
);

-- Multi-professor accounts (2.18.0, additive).
-- One row per activated colleague. Personal admin tokens are stored
-- only as SHA-256 hashes; OpenRouter keys are stored AES-GCM encrypted
-- with the Worker-only KEY_ENCRYPTION_SECRET and never returned by any API.
CREATE TABLE IF NOT EXISTS teachers (
  teacher_id TEXT PRIMARY KEY,
  label TEXT,
  token_sha256 TEXT UNIQUE NOT NULL,
  openrouter_key_enc TEXT,
  revoked_at TEXT,
  created_at TEXT,
  updated_at TEXT,
  email TEXT,
  password_hash TEXT,
  password_salt TEXT,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until TEXT,
  reset_code_hash TEXT,
  reset_code_expires_at TEXT
);

-- Email sign-in (2.21.0): one account per email address, compared
-- case-insensitively; legacy rows without an email never clash.
CREATE UNIQUE INDEX IF NOT EXISTS teachers_email_lower
  ON teachers (lower(email)) WHERE email IS NOT NULL;

-- One row per signed-in device (2.21.0); only token hashes stored.
CREATE TABLE IF NOT EXISTS teacher_tokens (
  token_sha256 TEXT PRIMARY KEY,
  teacher_id TEXT NOT NULL,
  device_label TEXT,
  created_at TEXT,
  last_used_at TEXT
);
CREATE INDEX IF NOT EXISTS teacher_tokens_teacher
  ON teacher_tokens (teacher_id);
