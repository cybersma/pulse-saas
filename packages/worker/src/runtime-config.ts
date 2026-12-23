import {
  DEFAULTS,
  type BrandConfig,
  type ChannelConfig,
  type ChannelPublicSettings,
  type ChannelRecord,
  type ChannelSecretHints,
  type ChannelSecretInput,
  type ChannelType,
  type EngineDefaults,
  type EventType,
  type GroupConfig,
  type MonitorRecord,
  type SiteConfig,
  type WorkspaceAccessSettings,
  type WorkspaceSettings,
} from "@blip/shared";
import { CONFIG } from "./config.js";
import type { ResolvedConfig, ResolvedSite } from "./config-types.js";
import { decryptJson, encryptJson, maskSecret } from "./crypto.js";
import type { Env } from "./env.js";
import type { ValidatedChannelInput } from "./validation.js";

interface MonitorRow {
  workspace_id: string;
  deployment_id: string;
  monitor_id: string;
  config_json: string;
  enabled: number;
  created_at?: string;
  updated_at?: string;
}

interface WorkspaceSettingsRow {
  workspace_id: string;
  brand_json: string;
  defaults_json: string;
  groups_json: string;
  access_json: string;
  updated_at: string;
}

interface ChannelRow {
  workspace_id: string;
  channel_id: string;
  type: string;
  name: string;
  config_json: string;
  secrets_enc: string | null;
  enabled: number;
  created_at: string;
  updated_at: string;
}

interface StoredChannelConfig {
  events?: EventType[];
  sites?: string[];
  groups?: string[];
  minDownMinutes?: number;
  settings?: ChannelPublicSettings;
}

export interface WorkspaceRuntime {
  workspaceId: string;
  deploymentId?: string;
  config: ResolvedConfig;
}

export function configEncryptionKey(env: Env): string {
  return (
    env.PULSE_CONFIG_ENCRYPTION_KEY ||
    env.PULSE_SESSION_SECRET ||
    env.BLIP_SESSION_SECRET ||
    "pulse-local-dev-key"
  );
}

export function workspaceMonitorLimit(env: Env): number | null {
  const raw = env.PULSE_MAX_MONITORS;
  if (!raw) return 10;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

export function normalizeSite(
  raw: SiteConfig,
  fallbackId: string,
  defaults: Required<EngineDefaults> = CONFIG.defaults,
): ResolvedSite {
  return {
    ...raw,
    id: raw.id?.trim() || fallbackId,
    type: raw.type ?? "http",
    public: raw.public ?? true,
    paused: raw.paused ?? false,
    ssl: raw.type === "ssl" ? true : !!raw.ssl,
    domain: raw.type === "domain" ? true : !!raw.domain,
    sslWarnDays:
      typeof raw.ssl === "object"
        ? raw.ssl.warnDays ?? defaults.sslWarnDays
        : raw.ssl || raw.type === "ssl"
          ? defaults.sslWarnDays
          : undefined,
    domainWarnDays:
      typeof raw.domain === "object"
        ? raw.domain.warnDays ?? defaults.domainWarnDays
        : raw.domain || raw.type === "domain"
          ? defaults.domainWarnDays
          : undefined,
  };
}

function safeParse<T>(json: string | null | undefined, fallback: T): T {
  if (!json) return fallback;
  try {
    return JSON.parse(json) as T;
  } catch {
    return fallback;
  }
}

function mergeDefaults(overrides?: EngineDefaults): Required<EngineDefaults> {
  return {
    ...DEFAULTS,
    ...CONFIG.defaults,
    ...(overrides ?? {}),
  };
}

/**
 * Ensure workspace settings & channel tables exist before writes so fresh or
 * partially-migrated D1 instances work smoothly out of the box.
 */
async function ensureWorkspaceConfigTables(db: D1Database): Promise<void> {
  await db.batch([
    db.prepare(
      `CREATE TABLE IF NOT EXISTS pulse_workspace_settings (
        workspace_id TEXT PRIMARY KEY,
        brand_json TEXT NOT NULL DEFAULT '{}',
        defaults_json TEXT NOT NULL DEFAULT '{}',
        groups_json TEXT NOT NULL DEFAULT '[]',
        access_json TEXT NOT NULL DEFAULT '{}',
        updated_at TEXT NOT NULL
      )`,
    ),
    db.prepare(
      `CREATE TABLE IF NOT EXISTS pulse_notification_channels (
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
      )`,
    ),
  ]);
}

// ---------------------------------------------------------------------------
// Monitors CRUD
// ---------------------------------------------------------------------------

export async function listWorkspaceMonitors(db: D1Database, workspaceId: string): Promise<MonitorRecord[]> {
  const rows = await db
    .prepare(
      `SELECT workspace_id, deployment_id, monitor_id, config_json, enabled, created_at, updated_at
       FROM pulse_monitor_configs
       WHERE workspace_id = ?
       ORDER BY created_at ASC, monitor_id ASC`,
    )
    .bind(workspaceId)
    .all<MonitorRow>();

  const out: MonitorRecord[] = [];
  for (const row of rows.results ?? []) {
    const parsed = safeParse<SiteConfig | null>(row.config_json, null);
    if (!parsed) continue;
    out.push({
      id: row.monitor_id,
      config: { ...parsed, id: row.monitor_id },
      enabled: row.enabled === 1,
      createdAt: row.created_at ?? row.updated_at ?? "",
      updatedAt: row.updated_at ?? row.created_at ?? "",
    });
  }
  return out;
}

export async function getWorkspaceMonitor(
  db: D1Database,
  workspaceId: string,
  monitorId: string,
): Promise<MonitorRecord | null> {
  const row = await db
    .prepare(
      `SELECT workspace_id, deployment_id, monitor_id, config_json, enabled, created_at, updated_at
       FROM pulse_monitor_configs
       WHERE workspace_id = ? AND monitor_id = ?
       LIMIT 1`,
    )
    .bind(workspaceId, monitorId)
    .first<MonitorRow>();
  if (!row) return null;
  const parsed = safeParse<SiteConfig | null>(row.config_json, null);
  if (!parsed) return null;
  return {
    id: row.monitor_id,
    config: { ...parsed, id: row.monitor_id },
    enabled: row.enabled === 1,
    createdAt: row.created_at ?? row.updated_at ?? "",
    updatedAt: row.updated_at ?? row.created_at ?? "",
  };
}

export async function upsertMonitor(
  db: D1Database,
  input: { workspaceId: string; deploymentId: string; monitorId: string; config: SiteConfig },
): Promise<MonitorRecord> {
  const now = new Date().toISOString();
  const normalized: SiteConfig = { ...input.config, id: input.monitorId };
  await db
    .prepare(
      `INSERT INTO pulse_monitor_configs (workspace_id, deployment_id, monitor_id, config_json, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, 1, ?, ?)
       ON CONFLICT(workspace_id, monitor_id) DO UPDATE SET
         deployment_id = excluded.deployment_id,
         config_json = excluded.config_json,
         enabled = 1,
         updated_at = excluded.updated_at`,
    )
    .bind(input.workspaceId, input.deploymentId, input.monitorId, JSON.stringify(normalized), now, now)
    .run();

  return (
    (await getWorkspaceMonitor(db, input.workspaceId, input.monitorId)) ?? {
      id: input.monitorId,
      config: normalized,
      enabled: true,
      createdAt: now,
      updatedAt: now,
    }
  );
}

export async function deleteMonitor(db: D1Database, workspaceId: string, monitorId: string): Promise<boolean> {
  const res = await db
    .prepare("DELETE FROM pulse_monitor_configs WHERE workspace_id = ? AND monitor_id = ?")
    .bind(workspaceId, monitorId)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

// ---------------------------------------------------------------------------
// Workspace Settings CRUD
// ---------------------------------------------------------------------------

export function defaultWorkspaceSettings(): WorkspaceSettings {
  return {
    brand: { ...CONFIG.brand },
    defaults: { ...CONFIG.defaults },
    groups: [...CONFIG.groups],
    access: {
      publicStatusPage: CONFIG.access.publicStatusPage,
      publicDashboard: CONFIG.access.publicDashboard,
    },
  };
}

export async function getWorkspaceSettings(db: D1Database, workspaceId: string): Promise<WorkspaceSettings> {
  const fallback = defaultWorkspaceSettings();
  try {
    const row = await db
      .prepare(
        `SELECT workspace_id, brand_json, defaults_json, groups_json, access_json, updated_at
         FROM pulse_workspace_settings
         WHERE workspace_id = ?
         LIMIT 1`,
      )
      .bind(workspaceId)
      .first<WorkspaceSettingsRow>();
    if (!row) return fallback;
    const brand = { ...fallback.brand, ...safeParse<BrandConfig>(row.brand_json, {}) };
    const defaults = { ...fallback.defaults, ...safeParse<EngineDefaults>(row.defaults_json, {}) };
    const groups = safeParse<GroupConfig[]>(row.groups_json, fallback.groups);
    const access: WorkspaceAccessSettings = {
      ...fallback.access,
      ...safeParse<Partial<WorkspaceAccessSettings>>(row.access_json, {}),
    };
    return { brand, defaults, groups, access, updatedAt: row.updated_at };
  } catch {
    // Table may not exist yet before migration — gracefully fall back to defaults.
    return fallback;
  }
}

export async function saveWorkspaceSettings(
  db: D1Database,
  workspaceId: string,
  settings: WorkspaceSettings,
): Promise<WorkspaceSettings> {
  await ensureWorkspaceConfigTables(db);
  const now = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO pulse_workspace_settings (workspace_id, brand_json, defaults_json, groups_json, access_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(workspace_id) DO UPDATE SET
         brand_json = excluded.brand_json,
         defaults_json = excluded.defaults_json,
         groups_json = excluded.groups_json,
         access_json = excluded.access_json,
         updated_at = excluded.updated_at`,
    )
    .bind(
      workspaceId,
      JSON.stringify(settings.brand ?? {}),
      JSON.stringify(settings.defaults ?? {}),
      JSON.stringify(settings.groups ?? []),
      JSON.stringify(settings.access ?? {}),
      now,
    )
    .run();
  return { ...settings, updatedAt: now };
}

// ---------------------------------------------------------------------------
// Notification Channels CRUD
// ---------------------------------------------------------------------------

function buildSecretHints(secrets: ChannelSecretInput): ChannelSecretHints {
  const hints: ChannelSecretHints = {};
  const botToken = maskSecret(secrets.botToken);
  if (botToken) hints.botToken = botToken;
  const apiKey = maskSecret(secrets.apiKey);
  if (apiKey) hints.apiKey = apiKey;
  const webhookUrl = maskSecret(secrets.webhookUrl);
  if (webhookUrl) hints.webhookUrl = webhookUrl;
  const url = maskSecret(secrets.url);
  if (url) hints.url = url;
  return hints;
}

function toResolvedChannel(
  id: string,
  type: ChannelType,
  meta: StoredChannelConfig,
  secrets: ChannelSecretInput,
): ChannelConfig | null {
  const routing = {
    ...(meta.events ? { events: meta.events } : {}),
    ...(meta.sites ? { sites: meta.sites } : {}),
    ...(meta.groups ? { groups: meta.groups } : {}),
    ...(meta.minDownMinutes !== undefined ? { minDownMinutes: meta.minDownMinutes } : {}),
  };
  const settings = meta.settings ?? {};

  switch (type) {
    case "telegram":
      if (!secrets.botToken || !settings.chatId) return null;
      return { id, type: "telegram", botToken: secrets.botToken, chatId: settings.chatId, ...routing };
    case "email":
      if (!secrets.apiKey || !settings.from || !settings.to?.length) return null;
      return { id, type: "email", apiKey: secrets.apiKey, from: settings.from, to: settings.to, ...routing };
    case "discord":
      if (!secrets.webhookUrl) return null;
      return { id, type: "discord", webhookUrl: secrets.webhookUrl, ...routing };
    case "slack":
      if (!secrets.webhookUrl) return null;
      return { id, type: "slack", webhookUrl: secrets.webhookUrl, ...routing };
    case "webhook":
      if (!secrets.url) return null;
      return {
        id,
        type: "webhook",
        url: secrets.url,
        ...(settings.method ? { method: settings.method } : {}),
        ...(settings.headers ? { headers: settings.headers } : {}),
        ...routing,
      };
  }
}

export async function listWorkspaceChannels(
  db: D1Database,
  workspaceId: string,
  encryptionKey: string,
): Promise<{ records: ChannelRecord[]; resolved: ChannelConfig[] }> {
  try {
    const rows = await db
      .prepare(
        `SELECT workspace_id, channel_id, type, name, config_json, secrets_enc, enabled, created_at, updated_at
         FROM pulse_notification_channels
         WHERE workspace_id = ?
         ORDER BY created_at ASC, channel_id ASC`,
      )
      .bind(workspaceId)
      .all<ChannelRow>();

    const records: ChannelRecord[] = [];
    const resolved: ChannelConfig[] = [];

    for (const row of rows.results ?? []) {
      const type = row.type as ChannelType;
      const meta = safeParse<StoredChannelConfig>(row.config_json, {});
      const secrets = (await decryptJson<ChannelSecretInput>(row.secrets_enc, encryptionKey)) ?? {};
      const enabled = row.enabled === 1;
      records.push({
        id: row.channel_id,
        type,
        name: row.name,
        enabled,
        ...(meta.events ? { events: meta.events } : {}),
        ...(meta.sites ? { sites: meta.sites } : {}),
        ...(meta.groups ? { groups: meta.groups } : {}),
        ...(meta.minDownMinutes !== undefined ? { minDownMinutes: meta.minDownMinutes } : {}),
        settings: meta.settings ?? {},
        secretHints: buildSecretHints(secrets),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      });
      if (enabled) {
        const channel = toResolvedChannel(row.channel_id, type, meta, secrets);
        if (channel) resolved.push(channel);
      }
    }

    return { records, resolved };
  } catch {
    return { records: [], resolved: [] };
  }
}

export async function getWorkspaceChannelSecrets(
  db: D1Database,
  workspaceId: string,
  channelId: string,
  encryptionKey: string,
): Promise<{ row: ChannelRow; secrets: ChannelSecretInput } | null> {
  try {
    const row = await db
      .prepare(
        `SELECT workspace_id, channel_id, type, name, config_json, secrets_enc, enabled, created_at, updated_at
         FROM pulse_notification_channels
         WHERE workspace_id = ? AND channel_id = ?
         LIMIT 1`,
      )
      .bind(workspaceId, channelId)
      .first<ChannelRow>();
    if (!row) return null;
    const secrets = (await decryptJson<ChannelSecretInput>(row.secrets_enc, encryptionKey)) ?? {};
    return { row, secrets };
  } catch {
    return null;
  }
}

export async function getResolvedChannelById(
  db: D1Database,
  workspaceId: string,
  channelId: string,
  encryptionKey: string,
): Promise<ChannelConfig | null> {
  const found = await getWorkspaceChannelSecrets(db, workspaceId, channelId, encryptionKey);
  if (!found) return null;
  const meta = safeParse<StoredChannelConfig>(found.row.config_json, {});
  return toResolvedChannel(found.row.channel_id, found.row.type as ChannelType, meta, found.secrets);
}

export async function upsertWorkspaceChannel(
  db: D1Database,
  workspaceId: string,
  channelId: string,
  input: ValidatedChannelInput,
  encryptionKey: string,
): Promise<ChannelRecord> {
  await ensureWorkspaceConfigTables(db);
  const now = new Date().toISOString();
  const meta: StoredChannelConfig = {
    ...(input.events ? { events: input.events } : {}),
    ...(input.sites ? { sites: input.sites } : {}),
    ...(input.groups ? { groups: input.groups } : {}),
    ...(input.minDownMinutes !== undefined ? { minDownMinutes: input.minDownMinutes } : {}),
    settings: input.settings,
  };
  const secretsEnc = await encryptJson(input.secrets, encryptionKey);

  await db
    .prepare(
      `INSERT INTO pulse_notification_channels (workspace_id, channel_id, type, name, config_json, secrets_enc, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(workspace_id, channel_id) DO UPDATE SET
         type = excluded.type,
         name = excluded.name,
         config_json = excluded.config_json,
         secrets_enc = excluded.secrets_enc,
         enabled = excluded.enabled,
         updated_at = excluded.updated_at`,
    )
    .bind(
      workspaceId,
      channelId,
      input.type,
      input.name,
      JSON.stringify(meta),
      secretsEnc,
      input.enabled ? 1 : 0,
      now,
      now,
    )
    .run();

  const existing = await getWorkspaceChannelSecrets(db, workspaceId, channelId, encryptionKey);
  return {
    id: channelId,
    type: input.type,
    name: input.name,
    enabled: input.enabled,
    ...(input.events ? { events: input.events } : {}),
    ...(input.sites ? { sites: input.sites } : {}),
    ...(input.groups ? { groups: input.groups } : {}),
    ...(input.minDownMinutes !== undefined ? { minDownMinutes: input.minDownMinutes } : {}),
    settings: input.settings,
    secretHints: buildSecretHints(input.secrets),
    createdAt: existing?.row.created_at ?? now,
    updatedAt: now,
  };
}

export async function deleteWorkspaceChannel(
  db: D1Database,
  workspaceId: string,
  channelId: string,
): Promise<boolean> {
  try {
    const res = await db
      .prepare("DELETE FROM pulse_notification_channels WHERE workspace_id = ? AND channel_id = ?")
      .bind(workspaceId, channelId)
      .run();
    return (res.meta?.changes ?? 0) > 0;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Workspace Runtime Loader (scheduler + immediate sync)
// ---------------------------------------------------------------------------

export async function listActiveWorkspaceIds(db: D1Database): Promise<string[]> {
  const rows = await db
    .prepare(
      `SELECT DISTINCT workspace_id
       FROM pulse_monitor_configs
       WHERE enabled = 1
       ORDER BY workspace_id`,
    )
    .all<{ workspace_id: string }>();
  return (rows.results ?? []).map((r) => r.workspace_id);
}

/**
 * Load all config for ONE workspace using a single `db.batch()` call
 * (= 1 D1 query against Cloudflare Workers Free Plan's 50-query limit).
 */
export async function loadWorkspaceRuntime(
  db: D1Database,
  workspaceId: string,
  encryptionKey: string,
): Promise<WorkspaceRuntime> {
  let monitorRows: MonitorRow[] = [];
  let settingsRow: WorkspaceSettingsRow | null = null;
  let channelRows: ChannelRow[] = [];

  try {
    const [mRes, sRes, cRes] = await db.batch([
      db
        .prepare(
          `SELECT workspace_id, deployment_id, monitor_id, config_json, enabled
           FROM pulse_monitor_configs
           WHERE workspace_id = ? AND enabled = 1
           ORDER BY created_at ASC, monitor_id ASC`,
        )
        .bind(workspaceId),
      db
        .prepare(
          `SELECT workspace_id, brand_json, defaults_json, groups_json, access_json, updated_at
           FROM pulse_workspace_settings
           WHERE workspace_id = ?
           LIMIT 1`,
        )
        .bind(workspaceId),
      db
        .prepare(
          `SELECT workspace_id, channel_id, type, name, config_json, secrets_enc, enabled, created_at, updated_at
           FROM pulse_notification_channels
           WHERE workspace_id = ? AND enabled = 1
           ORDER BY created_at ASC, channel_id ASC`,
        )
        .bind(workspaceId),
    ]);
    monitorRows = ((mRes?.results ?? []) as MonitorRow[]);
    settingsRow = ((sRes?.results ?? [])[0] as WorkspaceSettingsRow | undefined) ?? null;
    channelRows = ((cRes?.results ?? []) as ChannelRow[]);
  } catch {
    // Graceful fallback when settings/channels tables have not been migrated yet.
    const mRes = await db
      .prepare(
        `SELECT workspace_id, deployment_id, monitor_id, config_json, enabled
         FROM pulse_monitor_configs
         WHERE workspace_id = ? AND enabled = 1
         ORDER BY created_at ASC, monitor_id ASC`,
      )
      .bind(workspaceId)
      .all<MonitorRow>();
    monitorRows = mRes.results ?? [];
  }

  const fallback = defaultWorkspaceSettings();
  const settings: WorkspaceSettings = settingsRow
    ? {
        brand: { ...fallback.brand, ...safeParse<BrandConfig>(settingsRow.brand_json, {}) },
        defaults: { ...fallback.defaults, ...safeParse<EngineDefaults>(settingsRow.defaults_json, {}) },
        groups: safeParse<GroupConfig[]>(settingsRow.groups_json, fallback.groups),
        access: {
          ...fallback.access,
          ...safeParse<Partial<WorkspaceAccessSettings>>(settingsRow.access_json, {}),
        },
        updatedAt: settingsRow.updated_at,
      }
    : fallback;

  const resolvedChannels: ChannelConfig[] = [];
  for (const row of channelRows) {
    const type = row.type as ChannelType;
    const meta = safeParse<StoredChannelConfig>(row.config_json, {});
    const secrets = (await decryptJson<ChannelSecretInput>(row.secrets_enc, encryptionKey)) ?? {};
    const channel = toResolvedChannel(row.channel_id, type, meta, secrets);
    if (channel) resolvedChannels.push(channel);
  }

  const defaults = mergeDefaults(settings.defaults);
  const sites: ResolvedSite[] = [];
  let deploymentId: string | undefined;

  for (const row of monitorRows) {
    const parsed = safeParse<SiteConfig | null>(row.config_json, null);
    if (!parsed) continue;
    if (!deploymentId && row.deployment_id) deploymentId = row.deployment_id;
    sites.push(normalizeSite(parsed, row.monitor_id, defaults));
  }

  const effectiveChannels = resolvedChannels.length > 0 ? resolvedChannels : CONFIG.channels;

  return {
    workspaceId,
    ...(deploymentId ? { deploymentId } : {}),
    config: {
      brand: settings.brand,
      defaults,
      groups: settings.groups,
      sites,
      access: {
        ...CONFIG.access,
        publicStatusPage: settings.access.publicStatusPage,
        publicDashboard: settings.access.publicDashboard,
      },
      channels: effectiveChannels,
    },
  };
}

/**
 * Load workspace-owned monitors from D1. The embedded legacy config is opt-in
 * for an explicit local standalone run; an empty production table means there
 * is no work to execute.
 */
export async function loadWorkspaceRuntimes(
  db: D1Database,
  allowLegacyConfig = false,
  encryptionKey = "pulse-local-dev-key",
): Promise<WorkspaceRuntime[]> {
  const workspaceIds = await listActiveWorkspaceIds(db);
  if (workspaceIds.length === 0 && allowLegacyConfig) {
    return [{ workspaceId: "legacy", config: CONFIG }];
  }

  const runtimes: WorkspaceRuntime[] = [];
  for (const workspaceId of workspaceIds) {
    const rt = await loadWorkspaceRuntime(db, workspaceId, encryptionKey);
    if (rt.config.sites.length > 0) runtimes.push(rt);
  }
  return runtimes;
}
