-- Migration 0003: Add composite and case-folded indexes for hot vault queries
-- Strictly idempotent (IF NOT EXISTS) so it applies cleanly on both fresh and runtime-initialized DBs.

CREATE INDEX IF NOT EXISTS idx_files_deleted_updated ON files (deleted, updated_at DESC, path ASC);
CREATE INDEX IF NOT EXISTS idx_files_lower_path ON files (deleted, lower(path));
CREATE INDEX IF NOT EXISTS idx_revisions_path_version_id ON revisions (path, version DESC, id DESC);
