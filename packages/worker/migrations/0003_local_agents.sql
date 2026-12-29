-- Workspace-scoped Local Agents (Windows Service / Linux systemd LAN probe runners).
-- Tokens are stored solely as SHA-256 hashes; raw tokens are returned once on create/rotate.

CREATE TABLE IF NOT EXISTS pulse_agents (
  workspace_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  token_prefix TEXT NOT NULL,
  hostname TEXT,
  os TEXT,
  version TEXT,
  last_seen_at TEXT,
  last_ip TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, agent_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_pulse_agents_token_hash
  ON pulse_agents (token_hash);

CREATE INDEX IF NOT EXISTS idx_pulse_agents_workspace
  ON pulse_agents (workspace_id, enabled);
