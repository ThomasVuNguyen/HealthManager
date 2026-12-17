-- Adds notes, API keys for MCP agents, and time-limited upload/download links.
-- Additive only. Apply with:
--   npx wrangler d1 execute health-manager-db --remote --file=migrations/0002_mcp_and_viewer.sql
ALTER TABLE people ADD COLUMN notes TEXT NOT NULL DEFAULT '';
ALTER TABLE files ADD COLUMN notes TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  prefix TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_used_at TEXT
);

CREATE TABLE IF NOT EXISTS links (
  token TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('download', 'upload')),
  file_id TEXT,
  person_id TEXT,
  filename TEXT,
  content_type TEXT,
  notes TEXT,
  created_by TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_files_person ON files(person_id);
CREATE INDEX IF NOT EXISTS idx_api_keys_user ON api_keys(user_id);
