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
  counts: { monitors: number; settings: number; channels: number };
  monitors: Array<Record<string, unknown>>;
  settings: Array<Record<string, unknown>>;
  channels: Array<Record<string, unknown>>;
}

export async function exportPulseWorkspaceSnapshot(
  db: D1Database,
  rawWorkspaceId: unknown,
): Promise<{
  workspaceId: string;
  hasData: boolean;
  sizeBytes: number;
  checksum: string;
  counts: { monitors: number; settings: number; channels: number };
  snapshot: PulseWorkspaceSnapshot;
}> {
  const workspaceId = assertDestructibleWorkspaceId(rawWorkspaceId);
  const [monitors, settings, channels] = await Promise.all([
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
  ]);

  const counts = {
    monitors: monitors.length,
    settings: settings.length,
    channels: channels.length,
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
  const nowIso = new Date().toISOString();

  await safeRun(db, "DELETE FROM pulse_monitor_configs WHERE workspace_id = ?", [workspaceId]);
  await safeRun(db, "DELETE FROM pulse_workspace_settings WHERE workspace_id = ?", [workspaceId]);
  await safeRun(db, "DELETE FROM pulse_notification_channels WHERE workspace_id = ?", [workspaceId]);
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

  return {
    workspaceId,
    restoredCounts: {
      monitors: monitors.filter((m) => Boolean(m.monitor_id)).length,
      settings: settings.length,
      channels: channels.filter((c) => Boolean(c.channel_id)).length,
    },
  };
}
