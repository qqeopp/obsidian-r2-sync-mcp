-- Migration 0002: Add nullable r2_key to files, full-text search index table, and multipart upload tracking
-- Safe for existing live databases that already ran 0001_init.sql and/or runtime ensureSchema()

ALTER TABLE files ADD COLUMN r2_key TEXT;

CREATE INDEX IF NOT EXISTS idx_files_sha256 ON files (deleted, sha256);
CREATE INDEX IF NOT EXISTS idx_revisions_sha256 ON revisions (sha256);

CREATE TABLE IF NOT EXISTS note_search_index (
  path TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  content TEXT NOT NULL,
  path_lower TEXT,
  content_lower TEXT
);

CREATE INDEX IF NOT EXISTS idx_note_search_updated ON note_search_index (updated_at DESC);

CREATE TABLE IF NOT EXISTS multipart_uploads (
  upload_id TEXT PRIMARY KEY,
  path TEXT NOT NULL,
  r2_key TEXT NOT NULL,
  expected_sha256 TEXT,
  expected_size INTEGER,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_multipart_uploads_created ON multipart_uploads (created_at);
