import type { SiteConfig } from "@blip/shared";
import { CONFIG } from "./config.js";
import type { ResolvedConfig, ResolvedSite } from "./config-types.js";

interface MonitorRow {
  workspace_id: string;
  deployment_id: string;
  monitor_id: string;
  config_json: string;
  enabled: number;
}

export interface WorkspaceRuntime {
  workspaceId: string;
  deploymentId?: string;
  config: ResolvedConfig;
}

function normalizeSite(raw: SiteConfig, fallbackId: string): ResolvedSite {
  return {
    ...raw,
    id: raw.id?.trim() || fallbackId,
    type: raw.type ?? "http",
    public: raw.public ?? false,
    paused: raw.paused ?? false,
    ssl: !!raw.ssl,
    domain: !!raw.domain,
    sslWarnDays: typeof raw.ssl === "object" ? raw.ssl.warnDays ?? CONFIG.defaults.sslWarnDays : raw.ssl ? CONFIG.defaults.sslWarnDays : undefined,
    domainWarnDays: typeof raw.domain === "object" ? raw.domain.warnDays ?? CONFIG.defaults.domainWarnDays : raw.domain ? CONFIG.defaults.domainWarnDays : undefined,
  };
}

/**
 * Load workspace-owned monitors from D1. The legacy config is used only when
 * no runtime rows exist, which keeps local development and first migration
 * safe while all production rows remain explicitly workspace-scoped.
 */
export async function loadWorkspaceRuntimes(db: D1Database): Promise<WorkspaceRuntime[]> {
  const rows = await db.prepare(
    "SELECT workspace_id, deployment_id, monitor_id, config_json, enabled FROM pulse_monitor_configs WHERE enabled = 1 ORDER BY workspace_id, monitor_id",
  ).all<MonitorRow>();
  const grouped = new Map<string, { deploymentId: string; sites: ResolvedSite[] }>();
  for (const row of rows.results ?? []) {
    try {
      const parsed = JSON.parse(row.config_json) as SiteConfig;
      const entry = grouped.get(row.workspace_id) ?? { deploymentId: row.deployment_id, sites: [] };
      entry.sites.push(normalizeSite(parsed, row.monitor_id));
      grouped.set(row.workspace_id, entry);
    } catch {
      console.error(`pulse: invalid monitor config ${row.workspace_id}/${row.monitor_id}`);
    }
  }
  if (grouped.size === 0) {
    return [{ workspaceId: "legacy", config: CONFIG }];
  }
  return [...grouped].map(([workspaceId, runtime]) => ({
    workspaceId,
    deploymentId: runtime.deploymentId,
    config: { ...CONFIG, sites: runtime.sites, groups: CONFIG.groups.filter((g) => runtime.sites.some((s) => s.group === g.id)) },
  }));
}

export async function upsertMonitor(
  db: D1Database,
  input: { workspaceId: string; deploymentId: string; monitorId: string; config: SiteConfig },
): Promise<void> {
  const now = new Date().toISOString();
  await db.prepare(
    `INSERT INTO pulse_monitor_configs (workspace_id, deployment_id, monitor_id, config_json, enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, 1, ?, ?)
     ON CONFLICT(workspace_id, monitor_id) DO UPDATE SET deployment_id = excluded.deployment_id,
       config_json = excluded.config_json, enabled = 1, updated_at = excluded.updated_at`,
  ).bind(input.workspaceId, input.deploymentId, input.monitorId, JSON.stringify(input.config), now, now).run();
}
