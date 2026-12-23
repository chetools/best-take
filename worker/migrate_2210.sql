-- Additive migration for hw-grading 2.21.0 (Phase 0 billing and
-- multi-device teacher sign-in).
--
-- Apply ONCE to the primary database (binding DB, hw-grading)
-- before deploying Worker 2.21.0:
--   wrangler d1 execute hw-grading --remote --file=migrate_2210.sql
-- When the current semester database is not the primary database,
-- apply ONLY the final grading_telemetry statement to it (the
-- teachers statements belong to the primary database and fail
-- where no teachers table exists); the Worker also tolerates a
-- semester database without that column.
-- Teachers and teacher_tokens live only in the primary database.
--
-- Additive only: no column is dropped, renamed, or narrowed, and
-- existing teacher rows keep working (email and password columns
-- stay NULL until the teacher registers an email sign-in).
-- Re-run safety: CREATE TABLE/INDEX use IF NOT EXISTS. The ALTER
-- statements have no IF NOT EXISTS form in SQLite, so re-running
-- this file fails at the first ALTER whose column already exists;
-- statements already applied stay applied. To resume after a
-- partial application, delete the ALTER lines already applied.
-- The unique index on lower(email) is partial (email IS NOT NULL),
-- so legacy rows without an email never clash.

ALTER TABLE teachers ADD COLUMN email TEXT;
ALTER TABLE teachers ADD COLUMN password_hash TEXT;
ALTER TABLE teachers ADD COLUMN password_salt TEXT;
ALTER TABLE teachers ADD COLUMN failed_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE teachers ADD COLUMN locked_until TEXT;
ALTER TABLE teachers ADD COLUMN reset_code_hash TEXT;
ALTER TABLE teachers ADD COLUMN reset_code_expires_at TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS teachers_email_lower
  ON teachers (lower(email)) WHERE email IS NOT NULL;

-- One row per signed-in device. Only the SHA-256 hash of the
-- device token is stored, matching teachers.token_sha256.
CREATE TABLE IF NOT EXISTS teacher_tokens (
  token_sha256 TEXT PRIMARY KEY,
  teacher_id TEXT NOT NULL,
  device_label TEXT,
  created_at TEXT,
  last_used_at TEXT
);
CREATE INDEX IF NOT EXISTS teacher_tokens_teacher
  ON teacher_tokens (teacher_id);

-- Who was billed for a grading or trial call (nullable: rows
-- written before 2.21.0 and ownerless failures stay NULL).
ALTER TABLE grading_telemetry ADD COLUMN owner_id TEXT;
