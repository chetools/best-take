-- Additive migration for hw-grading 2.18.0 (multi-professor accounts).
-- Safe to run on live databases while 2.17.0 or 2.18.0 is serving.
CREATE TABLE IF NOT EXISTS teachers (
  teacher_id TEXT PRIMARY KEY,
  label TEXT,
  token_sha256 TEXT UNIQUE NOT NULL,
  openrouter_key_enc TEXT,
  created_at TEXT,
  updated_at TEXT
);

ALTER TABLE packages ADD COLUMN owner_id TEXT;
