-- Backup Heartbeat opaque token lookup table.
-- Tokens are looked up by SHA-256 hash; encrypted copy allows authenticated
-- workspace admins to retrieve/copy their fixed ping URL on demand.
CREATE TABLE IF NOT EXISTS pulse_heartbeat_tokens (
  token_hash TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  monitor_id TEXT NOT NULL,
  token_enc TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_pulse_heartbeat_workspace_monitor
  ON pulse_heartbeat_tokens (workspace_id, monitor_id);
