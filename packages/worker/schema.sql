-- ============================================================================
--  Blip Worker — D1 (SQLite) schema
--
--  Runtime tables:
--    points : workspace-scoped raw history, one row per check per monitor.
--    kv     : workspace-prefixed JSON documents for state/incidents/blobs.
--    pulse_monitor_configs : workspace-owned monitor definitions.
--
--  Apply with:  npm run db:schema
--  (remote:     wrangler d1 execute blip-db --remote --file=schema.sql)
-- ============================================================================

-- Raw history points. One row per (site, check).
--   site_id : ResolvedSite.id
--   t       : epoch milliseconds (check time)
--   s       : status — 'up' | 'down' | 'degraded'
--   ms      : response time in ms (NULL when no response)
--   c       : HTTP status code (NULL when not applicable)
--   e       : error message (NULL when status = 'up')
CREATE TABLE IF NOT EXISTS points (
  workspace_id TEXT    NOT NULL DEFAULT 'legacy',
  deployment_id TEXT,
  site_id TEXT    NOT NULL,
  t       INTEGER NOT NULL,
  s       TEXT    NOT NULL,
  ms      INTEGER,
  c       INTEGER,
  e       TEXT
);

-- Range/window queries are always (site_id, time-ordered).
CREATE INDEX IF NOT EXISTS idx_points_workspace_site_t ON points (workspace_id, site_id, t);

-- JSON document store.
--   k : 'state' | 'incidents' | 'blob:summary' | 'blob:incidents'
--       | 'blob:history:<site_id>'
--   v : serialized JSON
CREATE TABLE IF NOT EXISTS kv (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);

-- Runtime monitor definitions. The Portal owns deployment/license records;
-- Pulse owns this workspace-scoped monitor configuration.
CREATE TABLE IF NOT EXISTS pulse_monitor_configs (
  workspace_id TEXT NOT NULL,
  deployment_id TEXT NOT NULL,
  monitor_id TEXT NOT NULL,
  config_json TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, monitor_id)
);
CREATE INDEX IF NOT EXISTS idx_pulse_monitor_deployment
  ON pulse_monitor_configs (workspace_id, deployment_id, enabled);

-- Workspace-scoped settings (brand, defaults, groups, access).
CREATE TABLE IF NOT EXISTS pulse_workspace_settings (
  workspace_id TEXT PRIMARY KEY,
  brand_json TEXT NOT NULL DEFAULT '{}',
  defaults_json TEXT NOT NULL DEFAULT '{}',
  groups_json TEXT NOT NULL DEFAULT '[]',
  access_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL
);

-- Workspace-scoped notification channels with AES-GCM encrypted secrets.
CREATE TABLE IF NOT EXISTS pulse_notification_channels (
  workspace_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  type TEXT NOT NULL,
  name TEXT NOT NULL,
  config_json TEXT NOT NULL DEFAULT '{}',
  secrets_enc TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, channel_id)
);
CREATE INDEX IF NOT EXISTS idx_pulse_channels_workspace
  ON pulse_notification_channels (workspace_id, enabled);

-- Workspace-scoped Local Agents (Windows Service / Linux systemd LAN probe runners).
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

-- Backup Heartbeat opaque token lookup table.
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
