-- Apply to an existing Blip/Pulse D1 before enabling workspace runtime data.
ALTER TABLE points ADD COLUMN workspace_id TEXT NOT NULL DEFAULT 'legacy';
ALTER TABLE points ADD COLUMN deployment_id TEXT;
CREATE INDEX IF NOT EXISTS idx_points_workspace_site_t ON points (workspace_id, site_id, t);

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
