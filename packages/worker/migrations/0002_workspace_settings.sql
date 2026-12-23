-- Workspace-scoped UI configuration tables for brand, defaults, groups,
-- access toggles, and encrypted notification channels.

CREATE TABLE IF NOT EXISTS pulse_workspace_settings (
  workspace_id TEXT PRIMARY KEY,
  brand_json TEXT NOT NULL DEFAULT '{}',
  defaults_json TEXT NOT NULL DEFAULT '{}',
  groups_json TEXT NOT NULL DEFAULT '[]',
  access_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL
);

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
