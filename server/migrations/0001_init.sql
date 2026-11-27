-- Obsidian Cloud Sync D1 Schema
-- Tracks authoritative vault metadata, monotonic change sequence numbers,
-- soft-delete tombstones, and historical revision snapshots in R2.

CREATE TABLE IF NOT EXISTS sync_meta (
  key TEXT PRIMARY KEY,
  value INTEGER NOT NULL
);

INSERT OR IGNORE INTO sync_meta (key, value) VALUES ('last_seq', 0);

CREATE TABLE IF NOT EXISTS files (
  path TEXT PRIMARY KEY,
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL,
  content_type TEXT NOT NULL DEFAULT 'text/markdown; charset=utf-8',
  version INTEGER NOT NULL DEFAULT 1,
  seq INTEGER NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_files_seq ON files (seq);
CREATE INDEX IF NOT EXISTS idx_files_deleted ON files (deleted, path);

CREATE TABLE IF NOT EXISTS revisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  path TEXT NOT NULL,
  version INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL,
  r2_key TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  created_by TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_revisions_path ON revisions (path, version DESC);
