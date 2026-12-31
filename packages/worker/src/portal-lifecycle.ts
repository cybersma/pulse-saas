import type { Incident, Summary } from "@blip/shared";

const NON_DESTRUCTIBLE_WORKSPACES = new Set([
  "",
  "legacy",
  "cybersma-demo",
  "cybersma-status",
]);

export const PULSE_BACKUP_FORMAT = "cybersma-pulse-workspace-backup";
export const PULSE_BACKUP_FORMAT_VERSION = 1;

export class PulseLifecycleError extends Error {
  constructor(message: string, readonly statusCode = 400) {
    super(message);
    this.name = "PulseLifecycleError";
  }
}

export function assertDestructibleWorkspaceId(workspaceId: unknown): string {
  const value = typeof workspaceId === "string" ? workspaceId.trim() : "";
  if (!value || NON_DESTRUCTIBLE_WORKSPACES.has(value.toLowerCase())) {
    throw new PulseLifecycleError("workspaceId không hợp lệ hoặc được bảo vệ", 400);
  }
  return value;
}

async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function isMissingTableError(error: unknown): boolean {
  return error instanceof Error && /no such table/i.test(error.message);
}

async function safeAll<T>(
  db: D1Database,
  sql: string,
  values: unknown[],
): Promise<T[]> {
  try {
    const result = await db.prepare(sql).bind(...values).all<T>();
    return result?.results ?? [];
  } catch (error) {
    if (isMissingTableError(error)) return [];
    throw error;
  }
}

async function safeRun(
  db: D1Database,
  sql: string,
  values: unknown[],
): Promise<number> {
  try {
    const result = await db.prepare(sql).bind(...values).run();
    return Number(result?.meta?.changes ?? 0);
  } catch (error) {
    if (isMissingTableError(error)) return 0;
    throw error;
  }
}

export interface PulseWorkspaceSnapshot {
  format: typeof PULSE_BACKUP_FORMAT;
  formatVersion: typeof PULSE_BACKUP_FORMAT_VERSION;
  product: "website-monitoring";
  workspaceId: string;
  exportedAt: string;
  counts: { monitors: number; settings: number; channels: number; heartbeatTokens?: number };
  monitors: Array<Record<string, unknown>>;
  settings: Array<Record<string, unknown>>;
  channels: Array<Record<string, unknown>>;
  heartbeatTokens?: Array<Record<string, unknown>>;
}

export async function exportPulseWorkspaceSnapshot(
  db: D1Database,
  rawWorkspaceId: unknown,
): Promise<{
  workspaceId: string;
  hasData: boolean;
  sizeBytes: number;
  checksum: string;
  counts: { monitors: number; settings: number; channels: number; heartbeatTokens?: number };
  snapshot: PulseWorkspaceSnapshot;
}> {
  const workspaceId = assertDestructibleWorkspaceId(rawWorkspaceId);
  const [monitors, settings, channels, heartbeatTokens] = await Promise.all([
    safeAll<Record<string, unknown>>(
      db,
      `SELECT deployment_id, monitor_id, config_json, enabled, created_at, updated_at
       FROM pulse_monitor_configs WHERE workspace_id = ?`,
      [workspaceId],
    ),
    safeAll<Record<string, unknown>>(
      db,
      `SELECT brand_json, defaults_json, groups_json, access_json, updated_at
       FROM pulse_workspace_settings WHERE workspace_id = ?`,
      [workspaceId],
    ),
    safeAll<Record<string, unknown>>(
      db,
      `SELECT channel_id, type, name, config_json, secrets_enc, enabled, created_at, updated_at
       FROM pulse_notification_channels WHERE workspace_id = ?`,
      [workspaceId],
    ),
    safeAll<Record<string, unknown>>(
      db,
      `SELECT token_hash, monitor_id, token_enc, created_at, updated_at
       FROM pulse_heartbeat_tokens WHERE workspace_id = ?`,
      [workspaceId],
    ),
  ]);

  const counts = {
    monitors: monitors.length,
    settings: settings.length,
    channels: channels.length,
    ...(heartbeatTokens.length > 0 ? { heartbeatTokens: heartbeatTokens.length } : {}),
  };
  const snapshot: PulseWorkspaceSnapshot = {
    format: PULSE_BACKUP_FORMAT,
    formatVersion: PULSE_BACKUP_FORMAT_VERSION,
    product: "website-monitoring",
    workspaceId,
    exportedAt: new Date().toISOString(),
    counts,
    monitors,
    settings,
    channels,
    ...(heartbeatTokens.length > 0 ? { heartbeatTokens } : {}),
  };
  const json = JSON.stringify(snapshot);
  const sizeBytes = new TextEncoder().encode(json).byteLength;
  const checksum = await sha256Hex(json);
  return {
    workspaceId,
    hasData: monitors.length > 0 || settings.length > 0 || channels.length > 0,
    sizeBytes,
    checksum,
    counts,
    snapshot,
  };
}

export async function destroyPulseWorkspaceData(
  db: D1Database,
  rawWorkspaceId: unknown,
): Promise<{ workspaceId: string; deletedRows: number }> {
  const workspaceId = assertDestructibleWorkspaceId(rawWorkspaceId);
  let deletedRows = 0;
  deletedRows += await safeRun(db, "DELETE FROM points WHERE workspace_id = ?", [workspaceId]);
  deletedRows += await safeRun(db, "DELETE FROM kv WHERE k LIKE ?", [`${workspaceId}:%`]);
  deletedRows += await safeRun(db, "DELETE FROM pulse_monitor_configs WHERE workspace_id = ?", [workspaceId]);
  deletedRows += await safeRun(db, "DELETE FROM pulse_workspace_settings WHERE workspace_id = ?", [workspaceId]);
  deletedRows += await safeRun(db, "DELETE FROM pulse_notification_channels WHERE workspace_id = ?", [workspaceId]);
  deletedRows += await safeRun(db, "DELETE FROM pulse_heartbeat_tokens WHERE workspace_id = ?", [workspaceId]);
  return { workspaceId, deletedRows };
}

export async function restorePulseWorkspaceSnapshot(
  db: D1Database,
  rawWorkspaceId: unknown,
  rawSnapshot: unknown,
): Promise<{
  workspaceId: string;
  restoredCounts: { monitors: number; settings: number; channels: number };
}> {
  const workspaceId = assertDestructibleWorkspaceId(rawWorkspaceId);
  const parsed = typeof rawSnapshot === "string" ? JSON.parse(rawSnapshot) : rawSnapshot;
  if (!parsed || typeof parsed !== "object" || (parsed as { format?: unknown }).format !== PULSE_BACKUP_FORMAT) {
    throw new PulseLifecycleError("Định dạng snapshot Pulse không hợp lệ", 400);
  }
  const snapshot = parsed as Partial<PulseWorkspaceSnapshot>;
  const monitors = Array.isArray(snapshot.monitors) ? snapshot.monitors : [];
  const settings = Array.isArray(snapshot.settings) ? snapshot.settings : [];
  const channels = Array.isArray(snapshot.channels) ? snapshot.channels : [];
  const heartbeatTokens = Array.isArray(snapshot.heartbeatTokens) ? snapshot.heartbeatTokens : [];
  const nowIso = new Date().toISOString();

  await safeRun(db, "DELETE FROM pulse_monitor_configs WHERE workspace_id = ?", [workspaceId]);
  await safeRun(db, "DELETE FROM pulse_workspace_settings WHERE workspace_id = ?", [workspaceId]);
  await safeRun(db, "DELETE FROM pulse_notification_channels WHERE workspace_id = ?", [workspaceId]);
  await safeRun(db, "DELETE FROM pulse_heartbeat_tokens WHERE workspace_id = ?", [workspaceId]);
  await safeRun(db, "DELETE FROM kv WHERE k LIKE ?", [`${workspaceId}:%`]);

  for (const row of settings) {
    await db
      .prepare(
        `INSERT INTO pulse_workspace_settings
         (workspace_id, brand_json, defaults_json, groups_json, access_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        workspaceId,
        String(row.brand_json ?? "{}"),
        String(row.defaults_json ?? "{}"),
        String(row.groups_json ?? "[]"),
        String(row.access_json ?? "{}"),
        String(row.updated_at ?? nowIso),
      )
      .run();
  }

  for (const row of monitors) {
    if (!row.monitor_id) continue;
    await db
      .prepare(
        `INSERT INTO pulse_monitor_configs
         (workspace_id, deployment_id, monitor_id, config_json, enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        workspaceId,
        String(row.deployment_id ?? workspaceId),
        String(row.monitor_id),
        String(row.config_json ?? "{}"),
        Number(row.enabled ?? 1) ? 1 : 0,
        String(row.created_at ?? nowIso),
        String(row.updated_at ?? nowIso),
      )
      .run();
  }

  for (const row of channels) {
    if (!row.channel_id) continue;
    await db
      .prepare(
        `INSERT INTO pulse_notification_channels
         (workspace_id, channel_id, type, name, config_json, secrets_enc, enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        workspaceId,
        String(row.channel_id),
        String(row.type ?? "webhook"),
        String(row.name ?? "Channel"),
        String(row.config_json ?? "{}"),
        row.secrets_enc === null || row.secrets_enc === undefined ? null : String(row.secrets_enc),
        Number(row.enabled ?? 1) ? 1 : 0,
        String(row.created_at ?? nowIso),
        String(row.updated_at ?? nowIso),
      )
      .run();
  }

  for (const row of heartbeatTokens) {
    if (!row.token_hash || !row.monitor_id || !row.token_enc) continue;
    await db
      .prepare(
        `INSERT OR REPLACE INTO pulse_heartbeat_tokens
         (token_hash, workspace_id, monitor_id, token_enc, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        String(row.token_hash),
        workspaceId,
        String(row.monitor_id),
        String(row.token_enc),
        String(row.created_at ?? nowIso),
        String(row.updated_at ?? nowIso),
      )
      .run();
  }

  return {
    workspaceId,
    restoredCounts: {
      monitors: monitors.filter((m) => Boolean(m.monitor_id)).length,
      settings: settings.length,
      channels: channels.filter((c) => Boolean(c.channel_id)).length,
    },
  };
}

function parseJsonSafe<T>(raw: string | undefined | null): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export async function getPulseWorkspaceSummary(
  db: D1Database,
  rawWorkspaceId: unknown,
): Promise<{
  workspaceId: string;
  total: number;
  up: number;
  degraded: number;
  down: number;
  paused: number;
  unknown: number;
  openIncidents: number;
  lastCheckedAt: number | null;
}> {
  const workspaceId = typeof rawWorkspaceId === "string" ? rawWorkspaceId.trim() : "";
  if (!workspaceId) {
    throw new PulseLifecycleError("Thiếu workspaceId hợp lệ", 400);
  }
  const summaryKey = `${workspaceId}:blob:summary`;
  const incidentsKey = `${workspaceId}:blob:incidents`;

  const [kvRows, configRows] = await Promise.all([
    safeAll<{ k: string; v: string }>(
      db,
      "SELECT k, v FROM kv WHERE k IN (?, ?)",
      [summaryKey, incidentsKey],
    ),
    safeAll<{ count: number }>(
      db,
      "SELECT COUNT(*) AS count FROM pulse_monitor_configs WHERE workspace_id = ?",
      [workspaceId],
    ),
  ]);

  const kvMap = new Map(kvRows.map((row) => [row.k, row.v]));
  const summary = parseJsonSafe<Summary>(kvMap.get(summaryKey));
  const incidents = parseJsonSafe<Incident[]>(kvMap.get(incidentsKey));
  const configTotal = Number(configRows[0]?.count || 0);

  const up = Number(summary?.totals?.up || 0);
  const degraded = Number(summary?.totals?.degraded || 0);
  const down = Number(summary?.totals?.down || 0);
  const paused = Number(summary?.totals?.paused || 0);
  const summaryTotal = Number(summary?.totals?.sites || 0);
  const total = Math.max(configTotal, summaryTotal);
  const unknown = Math.max(0, total - (up + degraded + down + paused));

  const incidentList = Array.isArray(incidents)
    ? incidents
    : Array.isArray(summary?.incidents)
      ? summary.incidents
      : [];
  const openIncidents = incidentList.filter((item) => item?.state === "open").length;
  const parsedTime = summary?.generatedAt ? Date.parse(summary.generatedAt) : Number.NaN;
  const lastCheckedAt = Number.isFinite(parsedTime) ? Math.floor(parsedTime / 1000) : null;

  return {
    workspaceId,
    total,
    up,
    degraded,
    down,
    paused,
    unknown,
    openIncidents,
    lastCheckedAt,
  };
}
