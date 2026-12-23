-- Additive P17 Auth Hardening migration (env.DB + semester DBs).
-- Run against primary env.DB first; run the grading_telemetry statement
-- against each active semester DB as well.

-- 1. Teacher UC email + PBKDF2-SHA256 password auth, 5-strike lockout,
--    and 24h single-use password reset code.
ALTER TABLE teachers ADD COLUMN email TEXT;
ALTER TABLE teachers ADD COLUMN password_hash TEXT;
ALTER TABLE teachers ADD COLUMN password_salt TEXT;
ALTER TABLE teachers ADD COLUMN failed_login_count INTEGER DEFAULT 0;
ALTER TABLE teachers ADD COLUMN locked_until TEXT;
ALTER TABLE teachers ADD COLUMN reset_code_hash TEXT;
ALTER TABLE teachers ADD COLUMN reset_code_expires_at TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS teachers_email_lower
  ON teachers (lower(email))
  WHERE email IS NOT NULL;

-- 2. Multi-device teacher tokens (each sign-in mints a revocable device token).
CREATE TABLE IF NOT EXISTS teacher_tokens (
  token_sha256 TEXT PRIMARY KEY,
  teacher_id TEXT NOT NULL,
  device_label TEXT,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT
);

CREATE INDEX IF NOT EXISTS teacher_tokens_teacher_id
  ON teacher_tokens (teacher_id);

-- 3. Nullable owner_id on grading_telemetry for per-instructor cost attribution.
ALTER TABLE grading_telemetry ADD COLUMN owner_id TEXT;
