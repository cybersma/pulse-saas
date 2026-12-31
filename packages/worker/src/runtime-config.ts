import {
  DEFAULTS,
  slugify,
  type AgentRecord,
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
  if (!raw) return 20;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

export function workspaceAgentLimit(env: Env): number | null {
  const raw = env.PULSE_MAX_AGENTS;
  if (!raw) return 3;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

export function normalizeSite(
  raw: SiteConfig,
  fallbackId: string,
  defaults: Required<EngineDefaults> = CONFIG.defaults,
): ResolvedSite {
  const type = raw.type ?? "http";
  const runner = type === "heartbeat" ? "cloud" : raw.runner === "agent" || type === "snmp" ? "agent" : "cloud";
  const agentId = runner === "agent" && raw.agentId?.trim() ? raw.agentId.trim() : undefined;
  return {
    ...raw,
    id: raw.id?.trim() || fallbackId,
    type,
    runner,
    ...(agentId ? { agentId } : {}),
    public: raw.public ?? true,
    paused: raw.paused ?? false,
    ssl: type === "ssl" ? true : type === "heartbeat" || type === "snmp" ? false : !!raw.ssl,
    domain: type === "domain" ? true : type === "heartbeat" || type === "snmp" ? false : !!raw.domain,
    sslWarnDays:
      typeof raw.ssl === "object"
        ? raw.ssl.warnDays ?? defaults.sslWarnDays
        : raw.ssl || type === "ssl"
          ? defaults.sslWarnDays
          : undefined,
    domainWarnDays:
      typeof raw.domain === "object"
        ? raw.domain.warnDays ?? defaults.domainWarnDays
        : raw.domain || type === "domain"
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

export function sanitizeMonitorForClient(
  record: MonitorRecord,
  pingToken?: string,
): MonitorRecord {
  const cfg: SiteConfig = { ...record.config };
  if (cfg.snmp) {
    const { community: _c, communityEnc: _enc, ...safeSnmp } = cfg.snmp;
    cfg.snmp = safeSnmp;
  }
  if (cfg.heartbeat) {
    const { pingToken: _t, ...safeHb } = cfg.heartbeat;
    cfg.heartbeat = pingToken ? { ...safeHb, pingToken } : safeHb;
  }
  return { ...record, config: cfg };
}

export async function upsertMonitor(
  db: D1Database,
  input: { workspaceId: string; deploymentId: string; monitorId: string; config: SiteConfig },
  encryptionKey = "pulse-local-dev-key",
): Promise<MonitorRecord> {
  const now = new Date().toISOString();
  const normalized: SiteConfig = { ...input.config, id: input.monitorId };

  // Encrypt SNMP community string at rest in D1; never persist plaintext.
  if (normalized.type === "snmp" && normalized.snmp) {
    const rawCommunity = normalized.snmp.community?.trim();
    let communityEnc = normalized.snmp.communityEnc;
    let communityHint = normalized.snmp.communityHint;
    if (rawCommunity) {
      communityEnc = await encryptJson({ community: rawCommunity }, encryptionKey);
      communityHint = maskSecret(rawCommunity);
    } else {
      const existing = await getWorkspaceMonitor(db, input.workspaceId, input.monitorId);
      if (existing?.config.snmp?.communityEnc) {
        communityEnc = existing.config.snmp.communityEnc;
        communityHint = existing.config.snmp.communityHint;
      } else {
        communityEnc = await encryptJson({ community: "public" }, encryptionKey);
        communityHint = maskSecret("public");
      }
    }
    const { community: _strip, ...restSnmp } = normalized.snmp;
    normalized.snmp = {
      ...restSnmp,
      ...(communityEnc ? { communityEnc } : {}),
      ...(communityHint ? { communityHint } : {}),
    };
  }

  // Never persist plaintext pingToken inside config_json.
  if (normalized.heartbeat?.pingToken) {
    const { pingToken: _strip, ...restHb } = normalized.heartbeat;
    normalized.heartbeat = restHb;
  }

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

  if (normalized.type === "heartbeat") {
    await ensureMonitorHeartbeatToken(db, input.workspaceId, input.monitorId, encryptionKey);
  }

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
  await deleteMonitorHeartbeatToken(db, workspaceId, monitorId);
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

// ---------------------------------------------------------------------------
// Local Agents CRUD & Token Auth
// ---------------------------------------------------------------------------

interface AgentRow {
  workspace_id: string;
  agent_id: string;
  name: string;
  token_hash: string;
  token_prefix: string;
  hostname: string | null;
  os: string | null;
  version: string | null;
  last_seen_at: string | null;
  last_ip: string | null;
  enabled: number;
  created_at: string;
  updated_at: string;
}

export const AGENT_ONLINE_WINDOW_MS = 10 * 60 * 1000;

export async function ensureAgentsTable(db: D1Database): Promise<void> {
  await db.batch([
    db.prepare(
      `CREATE TABLE IF NOT EXISTS pulse_agents (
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
      )`,
    ),
    db.prepare(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_pulse_agents_token_hash
       ON pulse_agents (token_hash)`,
    ),
    db.prepare(
      `CREATE INDEX IF NOT EXISTS idx_pulse_agents_workspace
       ON pulse_agents (workspace_id, enabled)`,
    ),
  ]);
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return bytesToHex(new Uint8Array(digest));
}

export function generateAgentToken(): { raw: string; prefix: string } {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  const raw = `pla_${bytesToHex(bytes)}`;
  const prefix = `${raw.slice(0, 10)}…${raw.slice(-4)}`;
  return { raw, prefix };
}

function toAgentRecord(
  row: AgentRow,
  monitors: MonitorRecord[] = [],
  nowMs: number = Date.now(),
): AgentRecord {
  const lastSeenMs = row.last_seen_at ? Date.parse(row.last_seen_at) : NaN;
  const enabled = row.enabled === 1;
  const online =
    enabled && Number.isFinite(lastSeenMs) && nowMs - lastSeenMs <= AGENT_ONLINE_WINDOW_MS;
  const monitorCount = monitors.filter(
    (m) =>
      m.enabled &&
      m.config.runner === "agent" &&
      (!m.config.agentId || m.config.agentId === row.agent_id),
  ).length;

  return {
    id: row.agent_id,
    name: row.name,
    tokenPrefix: row.token_prefix,
    ...(row.hostname ? { hostname: row.hostname } : {}),
    ...(row.os ? { os: row.os } : {}),
    ...(row.version ? { version: row.version } : {}),
    ...(row.last_seen_at ? { lastSeenAt: row.last_seen_at } : {}),
    online,
    enabled,
    monitorCount,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function listWorkspaceAgents(
  db: D1Database,
  workspaceId: string,
  monitors?: MonitorRecord[],
): Promise<AgentRecord[]> {
  let rows: AgentRow[] = [];
  try {
    const res = await db
      .prepare(
        `SELECT workspace_id, agent_id, name, token_hash, token_prefix, hostname, os, version, last_seen_at, last_ip, enabled, created_at, updated_at
         FROM pulse_agents
         WHERE workspace_id = ?
         ORDER BY created_at ASC, agent_id ASC`,
      )
      .bind(workspaceId)
      .all<AgentRow>();
    rows = res.results ?? [];
  } catch {
    return [];
  }
  const effectiveMonitors = monitors ?? (await listWorkspaceMonitors(db, workspaceId));
  const nowMs = Date.now();
  return rows.map((r) => toAgentRecord(r, effectiveMonitors, nowMs));
}

export async function getWorkspaceAgent(
  db: D1Database,
  workspaceId: string,
  agentId: string,
): Promise<AgentRecord | null> {
  try {
    const row = await db
      .prepare(
        `SELECT workspace_id, agent_id, name, token_hash, token_prefix, hostname, os, version, last_seen_at, last_ip, enabled, created_at, updated_at
         FROM pulse_agents
         WHERE workspace_id = ? AND agent_id = ?
         LIMIT 1`,
      )
      .bind(workspaceId, agentId)
      .first<AgentRow>();
    if (!row) return null;
    const monitors = await listWorkspaceMonitors(db, workspaceId);
    return toAgentRecord(row, monitors);
  } catch {
    return null;
  }
}

export async function createWorkspaceAgent(
  db: D1Database,
  workspaceId: string,
  name: string,
): Promise<{ agent: AgentRecord; token: string }> {
  await ensureAgentsTable(db);
  const existing = await listWorkspaceAgents(db, workspaceId, []);
  const existingIds = new Set(existing.map((a) => a.id));
  let agentId = slugify(name);
  if (existingIds.has(agentId)) {
    for (let i = 2; i < 1000; i++) {
      const candidate = `${agentId}-${i}`;
      if (!existingIds.has(candidate)) {
        agentId = candidate;
        break;
      }
    }
  }
  const { raw, prefix } = generateAgentToken();
  const tokenHash = await sha256Hex(raw);
  const now = new Date().toISOString();

  await db
    .prepare(
      `INSERT INTO pulse_agents (workspace_id, agent_id, name, token_hash, token_prefix, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
    )
    .bind(workspaceId, agentId, name, tokenHash, prefix, now, now)
    .run();

  const monitors = await listWorkspaceMonitors(db, workspaceId);
  const agent =
    (await getWorkspaceAgent(db, workspaceId, agentId)) ??
    toAgentRecord(
      {
        workspace_id: workspaceId,
        agent_id: agentId,
        name,
        token_hash: tokenHash,
        token_prefix: prefix,
        hostname: null,
        os: null,
        version: null,
        last_seen_at: null,
        last_ip: null,
        enabled: 1,
        created_at: now,
        updated_at: now,
      },
      monitors,
    );
  return { agent, token: raw };
}

export async function rotateWorkspaceAgentToken(
  db: D1Database,
  workspaceId: string,
  agentId: string,
): Promise<{ agent: AgentRecord; token: string } | null> {
  await ensureAgentsTable(db);
  const existing = await getWorkspaceAgent(db, workspaceId, agentId);
  if (!existing) return null;
  const { raw, prefix } = generateAgentToken();
  const tokenHash = await sha256Hex(raw);
  const now = new Date().toISOString();
  await db
    .prepare(
      `UPDATE pulse_agents
       SET token_hash = ?, token_prefix = ?, updated_at = ?
       WHERE workspace_id = ? AND agent_id = ?`,
    )
    .bind(tokenHash, prefix, now, workspaceId, agentId)
    .run();
  const updated = await getWorkspaceAgent(db, workspaceId, agentId);
  if (!updated) return null;
  return { agent: updated, token: raw };
}

export async function updateWorkspaceAgent(
  db: D1Database,
  workspaceId: string,
  agentId: string,
  patch: { name?: string; enabled?: boolean },
): Promise<AgentRecord | null> {
  await ensureAgentsTable(db);
  const existing = await getWorkspaceAgent(db, workspaceId, agentId);
  if (!existing) return null;
  const name = patch.name ?? existing.name;
  const enabled = patch.enabled === undefined ? existing.enabled : patch.enabled;
  const now = new Date().toISOString();
  await db
    .prepare(
      `UPDATE pulse_agents
       SET name = ?, enabled = ?, updated_at = ?
       WHERE workspace_id = ? AND agent_id = ?`,
    )
    .bind(name, enabled ? 1 : 0, now, workspaceId, agentId)
    .run();
  return getWorkspaceAgent(db, workspaceId, agentId);
}

export async function deleteWorkspaceAgent(
  db: D1Database,
  workspaceId: string,
  agentId: string,
): Promise<boolean> {
  await ensureAgentsTable(db);
  const res = await db
    .prepare("DELETE FROM pulse_agents WHERE workspace_id = ? AND agent_id = ?")
    .bind(workspaceId, agentId)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

export async function authenticateAgentToken(
  db: D1Database,
  rawToken: string,
): Promise<{ workspaceId: string; agentId: string; name: string } | null> {
  if (!rawToken || !rawToken.startsWith("pla_")) return null;
  const tokenHash = await sha256Hex(rawToken);
  try {
    const row = await db
      .prepare(
        `SELECT workspace_id, agent_id, name
         FROM pulse_agents
         WHERE token_hash = ? AND enabled = 1
         LIMIT 1`,
      )
      .bind(tokenHash)
      .first<{ workspace_id: string; agent_id: string; name: string }>();
    if (!row) return null;
    return {
      workspaceId: row.workspace_id,
      agentId: row.agent_id,
      name: row.name,
    };
  } catch {
    return null;
  }
}

export async function touchAgentHeartbeat(
  db: D1Database,
  workspaceId: string,
  agentId: string,
  meta: { hostname?: string; os?: string; version?: string; ip?: string },
): Promise<void> {
  const now = new Date().toISOString();
  await db
    .prepare(
      `UPDATE pulse_agents
       SET last_seen_at = ?,
           hostname = COALESCE(?, hostname),
           os = COALESCE(?, os),
           version = COALESCE(?, version),
           last_ip = COALESCE(?, last_ip),
           updated_at = ?
       WHERE workspace_id = ? AND agent_id = ?`,
    )
    .bind(
      now,
      meta.hostname ?? null,
      meta.os ?? null,
      meta.version ?? null,
      meta.ip ?? null,
      now,
      workspaceId,
      agentId,
    )
    .run();
}

// ---------------------------------------------------------------------------
// Backup Heartbeat opaque token storage (SHA-256 lookup + AES-GCM encrypted copy)
// ---------------------------------------------------------------------------

const BASE62_ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

interface HeartbeatTokenRow {
  token_hash: string;
  workspace_id: string;
  monitor_id: string;
  token_enc: string;
  created_at: string;
  updated_at: string;
}

export async function ensureHeartbeatTokensTable(db: D1Database): Promise<void> {
  await db.batch([
    db.prepare(
      `CREATE TABLE IF NOT EXISTS pulse_heartbeat_tokens (
        token_hash TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        monitor_id TEXT NOT NULL,
        token_enc TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
    ),
    db.prepare(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_pulse_heartbeat_workspace_monitor
       ON pulse_heartbeat_tokens (workspace_id, monitor_id)`,
    ),
  ]);
}

export function generateHeartbeatToken(): string {
  const bytes = new Uint8Array(20);
  crypto.getRandomValues(bytes);
  let suffix = "";
  for (const b of bytes) {
    suffix += BASE62_ALPHABET[b % BASE62_ALPHABET.length];
  }
  return `phb_${suffix}`;
}

export async function ensureMonitorHeartbeatToken(
  db: D1Database,
  workspaceId: string,
  monitorId: string,
  encryptionKey: string,
): Promise<string> {
  await ensureHeartbeatTokensTable(db);
  const existing = await db
    .prepare(
      `SELECT token_enc FROM pulse_heartbeat_tokens
       WHERE workspace_id = ? AND monitor_id = ?
       LIMIT 1`,
    )
    .bind(workspaceId, monitorId)
    .first<{ token_enc: string }>();
  if (existing?.token_enc) {
    const decrypted = await decryptJson<{ token?: string }>(existing.token_enc, encryptionKey);
    if (decrypted?.token) return decrypted.token;
  }

  const rawToken = generateHeartbeatToken();
  const tokenHash = await sha256Hex(rawToken);
  const tokenEnc = await encryptJson({ token: rawToken }, encryptionKey);
  const now = new Date().toISOString();

  await db
    .prepare("DELETE FROM pulse_heartbeat_tokens WHERE workspace_id = ? AND monitor_id = ?")
    .bind(workspaceId, monitorId)
    .run();
  await db
    .prepare(
      `INSERT INTO pulse_heartbeat_tokens (token_hash, workspace_id, monitor_id, token_enc, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .bind(tokenHash, workspaceId, monitorId, tokenEnc, now, now)
    .run();

  return rawToken;
}

export async function getWorkspaceHeartbeatTokenMap(
  db: D1Database,
  workspaceId: string,
  encryptionKey: string,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  try {
    const rows = await db
      .prepare(
        `SELECT monitor_id, token_enc FROM pulse_heartbeat_tokens
         WHERE workspace_id = ?`,
      )
      .bind(workspaceId)
      .all<Pick<HeartbeatTokenRow, "monitor_id" | "token_enc">>();
    for (const row of rows.results ?? []) {
      const decrypted = await decryptJson<{ token?: string }>(row.token_enc, encryptionKey);
      if (decrypted?.token) out.set(row.monitor_id, decrypted.token);
    }
  } catch {
    return out;
  }
  return out;
}

export async function lookupHeartbeatToken(
  db: D1Database,
  rawToken: string,
): Promise<{ workspaceId: string; monitorId: string } | null> {
  if (!rawToken || rawToken.length < 8 || rawToken.length > 80) return null;
  const tokenHash = await sha256Hex(rawToken);
  try {
    const row = await db
      .prepare(
        `SELECT workspace_id, monitor_id FROM pulse_heartbeat_tokens
         WHERE token_hash = ?
         LIMIT 1`,
      )
      .bind(tokenHash)
      .first<{ workspace_id: string; monitor_id: string }>();
    if (!row) return null;
    return { workspaceId: row.workspace_id, monitorId: row.monitor_id };
  } catch {
    return null;
  }
}

export async function deleteMonitorHeartbeatToken(
  db: D1Database,
  workspaceId: string,
  monitorId: string,
): Promise<void> {
  try {
    await db
      .prepare("DELETE FROM pulse_heartbeat_tokens WHERE workspace_id = ? AND monitor_id = ?")
      .bind(workspaceId, monitorId)
      .run();
  } catch {
    // Table may not exist yet before migration.
  }
}
