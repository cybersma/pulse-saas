/**
 * Input validation & normalization for Pulse runtime configuration APIs
 * (monitors, workspace settings, and notification channels).
 */

import {
  slugify,
  type AgentProbeReportItem,
  type AgentReportRequest,
  type BrandConfig,
  type ChannelPublicSettings,
  type ChannelSecretInput,
  type ChannelType,
  type ChannelUpsertInput,
  type CheckType,
  type DomainOption,
  type EngineDefaults,
  type EventType,
  type GroupConfig,
  type HeartbeatConfig,
  type JsonAssertion,
  type MetricValue,
  type MonitorMetrics,
  type ProbeRunner,
  type SiteConfig,
  type SnmpConfig,
  type SnmpOidRule,
  type SnmpOperator,
  type SnmpPreset,
  type SnmpVersion,
  type SslInfo,
  type SslOption,
  type Status,
  type WorkspaceSettings,
} from "@blip/shared";

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: string };

const CHECK_TYPES = new Set<CheckType>(["http", "tcp", "ssl", "domain", "ping", "snmp", "heartbeat"]);
const SNMP_PRESETS = new Set<SnmpPreset>(["network_device", "ups", "nas_server", "printer", "custom_oid"]);
const SNMP_VERSIONS = new Set<SnmpVersion>(["2c", "1"]);
const SNMP_OPERATORS = new Set<SnmpOperator>(["gt", "gte", "lt", "lte", "eq", "neq", "contains"]);
const SNMP_OID_RE = /^\.?[0-9]+(?:\.[0-9]+){2,}$/;
const STATUS_VALUES = new Set<Status>(["up", "down", "degraded"]);
const HTTP_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
const CHANNEL_TYPES = new Set<ChannelType>(["telegram", "email", "discord", "slack", "webhook"]);
const EVENT_TYPES = new Set<EventType>(["down", "up", "degraded", "ssl", "domain"]);
const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function trimmedString(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const s = v.trim();
  return s.length > 0 ? s : undefined;
}

function boundedInt(v: unknown, min: number, max: number, label: string): ValidationResult<number | undefined> {
  if (v === undefined || v === null || v === "") return { ok: true, value: undefined };
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < min || n > max) {
    return { ok: false, error: `${label} must be an integer between ${min} and ${max}` };
  }
  return { ok: true, value: n };
}

function stringList(v: unknown, maxItems: number, maxLen: number): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: string[] = [];
  for (const item of v) {
    if (typeof item !== "string") continue;
    const s = item.trim();
    if (!s || s.length > maxLen) continue;
    if (!out.includes(s)) out.push(s);
    if (out.length >= maxItems) break;
  }
  return out.length > 0 ? out : undefined;
}

export function uniqueSlug(name: string, existingIds: Set<string>, requestedId?: string): string {
  const base = slugify(requestedId?.trim() || name);
  if (!existingIds.has(base)) return base;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${base}-${i}`;
    if (!existingIds.has(candidate)) return candidate;
  }
  return `${base}-${Date.now().toString(36)}`;
}

// ---------------------------------------------------------------------------
// Monitor validation
// ---------------------------------------------------------------------------

export function validateSiteConfig(raw: unknown): ValidationResult<SiteConfig> {
  if (!isRecord(raw)) return { ok: false, error: "Monitor configuration must be an object" };

  const name = trimmedString(raw.name);
  if (!name) return { ok: false, error: "Monitor name is required" };
  if (name.length > 100) return { ok: false, error: "Monitor name must be 100 characters or fewer" };

  const rawType = trimmedString(raw.type) ?? "http";
  if (!CHECK_TYPES.has(rawType as CheckType)) {
    return { ok: false, error: "Check type must be one of http, tcp, ssl, domain, ping, snmp, or heartbeat" };
  }
  const type = rawType as CheckType;

  const rawRunner = trimmedString(raw.runner) ?? (type === "snmp" ? "agent" : "cloud");
  if (rawRunner !== "cloud" && rawRunner !== "agent") {
    return { ok: false, error: "Probe runner must be either cloud or agent" };
  }
  const runner: ProbeRunner = type === "heartbeat" ? "cloud" : rawRunner;
  const agentId = runner === "agent" ? trimmedString(raw.agentId) : undefined;
  if (agentId && agentId.length > 80) {
    return { ok: false, error: "Agent ID must be 80 characters or fewer" };
  }

  if (type === "ping" && runner !== "agent") {
    return { ok: false, error: "Ping monitors require a Local Agent runner" };
  }
  if (type === "snmp" && runner !== "agent") {
    return { ok: false, error: "SNMP monitors require a Local Agent runner" };
  }

  const rawUrl = trimmedString(raw.url) ?? (type === "heartbeat" ? `heartbeat://${slugify(name)}` : undefined);
  if (!rawUrl) return { ok: false, error: "Target URL or host is required" };
  if (rawUrl.length > 2048) return { ok: false, error: "URL must be 2048 characters or fewer" };

  let url = rawUrl;
  let port: number | undefined;

  if (type === "heartbeat") {
    url = rawUrl.startsWith("heartbeat://") ? rawUrl : `heartbeat://${slugify(name)}`;
  } else if (type === "ping" || type === "snmp") {
    const cleaned = rawUrl.replace(/^[a-z]+:\/\//i, "").split("/")[0]?.trim() ?? "";
    if (!cleaned || /\s/.test(cleaned)) {
      return {
        ok: false,
        error: type === "snmp"
          ? "SNMP target must be a valid IP address or hostname"
          : "Ping target must be a valid IP address or hostname",
      };
    }
    url = cleaned;
  } else if (type === "tcp") {
    const portRes = boundedInt(raw.port, 1, 65535, "TCP port");
    if (!portRes.ok) return portRes;
    port = portRes.value;
    // Allow either `host` + `port`, or `host:port` embedded in `url`.
    const stripped = rawUrl.replace(/^[a-z]+:\/\//i, "").split("/")[0] ?? "";
    const colonIdx = stripped.lastIndexOf(":");
    let hostPart = stripped;
    let embeddedPort: number | undefined;
    if (colonIdx > 0 && !stripped.endsWith("]")) {
      const maybePort = Number(stripped.slice(colonIdx + 1));
      if (Number.isInteger(maybePort) && maybePort >= 1 && maybePort <= 65535) {
        hostPart = stripped.slice(0, colonIdx);
        embeddedPort = maybePort;
      }
    }
    if (!hostPart.trim()) return { ok: false, error: "TCP host is required" };
    if (port === undefined && embeddedPort === undefined) {
      return { ok: false, error: "TCP port is required (either in the Port field or as host:port)" };
    }
  } else {
    // For ssl/domain allow bare hostnames by normalizing with https:// when no scheme is present.
    if ((type === "ssl" || type === "domain") && !/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
      url = `https://${url}`;
    }
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return { ok: false, error: "URL is invalid — use a full URL such as https://example.com" };
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { ok: false, error: "URL must start with http:// or https://" };
    }
    if (!parsed.hostname) {
      return { ok: false, error: "URL must include a hostname" };
    }
  }

  const config: SiteConfig = {
    name,
    url,
    type,
    public: raw.public === undefined ? true : Boolean(raw.public),
    paused: Boolean(raw.paused),
    ...(runner === "agent" ? { runner } : {}),
    ...(agentId ? { agentId } : {}),
  };

  if (port !== undefined) config.port = port;

  const id = trimmedString(raw.id);
  if (id) config.id = slugify(id);

  const group = trimmedString(raw.group);
  if (group) config.group = group;

  const description = trimmedString(raw.description);
  if (description) {
    if (description.length > 300) return { ok: false, error: "Description must be 300 characters or fewer" };
    config.description = description;
  }

  // HTTP options
  if (raw.method !== undefined && raw.method !== "") {
    const method = String(raw.method).toUpperCase();
    if (!HTTP_METHODS.has(method)) {
      return { ok: false, error: `Unsupported HTTP method: ${method}` };
    }
    config.method = method as SiteConfig["method"];
  }

  if (raw.expectedStatus !== undefined && raw.expectedStatus !== null && raw.expectedStatus !== "") {
    if (Array.isArray(raw.expectedStatus)) {
      const codes: number[] = [];
      for (const c of raw.expectedStatus) {
        const res = boundedInt(c, 100, 599, "Expected status");
        if (!res.ok) return res;
        if (res.value !== undefined && !codes.includes(res.value)) codes.push(res.value);
      }
      if (codes.length > 0) config.expectedStatus = codes.length === 1 ? codes[0] : codes;
    } else {
      const res = boundedInt(raw.expectedStatus, 100, 599, "Expected status");
      if (!res.ok) return res;
      if (res.value !== undefined) config.expectedStatus = res.value;
    }
  }

  const keyword = trimmedString(raw.keyword);
  if (keyword) {
    if (keyword.length > 500) return { ok: false, error: "Keyword must be 500 characters or fewer" };
    config.keyword = keyword;
  }

  const keywordAbsent = trimmedString(raw.keywordAbsent);
  if (keywordAbsent) {
    if (keywordAbsent.length > 500) return { ok: false, error: "Forbidden keyword must be 500 characters or fewer" };
    config.keywordAbsent = keywordAbsent;
  }

  if (isRecord(raw.headers)) {
    const headers: Record<string, string> = {};
    let count = 0;
    for (const [k, v] of Object.entries(raw.headers)) {
      const key = k.trim();
      if (!key || typeof v !== "string") continue;
      if (count >= 20) return { ok: false, error: "At most 20 custom headers are supported" };
      headers[key] = v;
      count += 1;
    }
    if (count > 0) config.headers = headers;
  }

  if (typeof raw.body === "string" && raw.body.length > 0) {
    if (raw.body.length > 32_768) return { ok: false, error: "Request body must be 32 KB or smaller" };
    config.body = raw.body;
  }

  if (Array.isArray(raw.expectJson)) {
    const assertions: JsonAssertion[] = [];
    for (const item of raw.expectJson) {
      if (!isRecord(item)) continue;
      const path = trimmedString(item.path);
      if (!path) continue;
      if (assertions.length >= 15) return { ok: false, error: "At most 15 JSON assertions are supported" };
      const assertion: JsonAssertion = { path };
      if (item.equals !== undefined) {
        if (
          typeof item.equals === "string" ||
          typeof item.equals === "number" ||
          typeof item.equals === "boolean" ||
          item.equals === null
        ) {
          assertion.equals = item.equals;
        }
      }
      const contains = trimmedString(item.contains);
      if (contains !== undefined) assertion.contains = contains;
      if (assertion.equals === undefined && assertion.contains === undefined) {
        return { ok: false, error: `JSON assertion "${path}" requires either an equals or contains value` };
      }
      assertions.push(assertion);
    }
    if (assertions.length > 0) config.expectJson = assertions;
  }

  if (raw.followRedirects !== undefined) config.followRedirects = Boolean(raw.followRedirects);
  if (raw.verifyTls !== undefined) config.verifyTls = Boolean(raw.verifyTls);

  // Thresholds
  const timeoutRes = boundedInt(raw.timeoutMs, 1000, 30_000, "Timeout (ms)");
  if (!timeoutRes.ok) return timeoutRes;
  if (timeoutRes.value !== undefined) config.timeoutMs = timeoutRes.value;

  const degradedRes = boundedInt(raw.degradedThresholdMs, 0, 60_000, "Degraded threshold (ms)");
  if (!degradedRes.ok) return degradedRes;
  if (degradedRes.value !== undefined) config.degradedThresholdMs = degradedRes.value;

  const retriesRes = boundedInt(raw.retries, 0, 5, "Retries");
  if (!retriesRes.ok) return retriesRes;
  if (retriesRes.value !== undefined) config.retries = retriesRes.value;

  // Layered SSL / Domain probes
  if (raw.ssl !== undefined && raw.ssl !== false) {
    if (raw.ssl === true) {
      config.ssl = true;
    } else if (isRecord(raw.ssl)) {
      const warnRes = boundedInt(raw.ssl.warnDays, 1, 365, "SSL warning days");
      if (!warnRes.ok) return warnRes;
      config.ssl = warnRes.value !== undefined ? { warnDays: warnRes.value } : true;
    }
  } else if (type === "ssl") {
    config.ssl = true;
  }

  if (raw.domain !== undefined && raw.domain !== false) {
    if (raw.domain === true) {
      config.domain = true;
    } else if (isRecord(raw.domain)) {
      const days: number[] = [];
      if (Array.isArray(raw.domain.warnDays)) {
        for (const d of raw.domain.warnDays) {
          const r = boundedInt(d, 1, 365, "Domain warning days");
          if (!r.ok) return r;
          if (r.value !== undefined && !days.includes(r.value)) days.push(r.value);
        }
      }
      config.domain = days.length > 0 ? { warnDays: days } : true;
    }
  } else if (type === "domain") {
    config.domain = true;
  }

  const tags = stringList(raw.tags, 20, 40);
  if (tags) config.tags = tags;

  if (type === "snmp") {
    const rawSnmp = isRecord(raw.snmp) ? raw.snmp : {};
    const rawVersion = trimmedString(rawSnmp.version) ?? "2c";
    if (!SNMP_VERSIONS.has(rawVersion as SnmpVersion)) {
      return { ok: false, error: "SNMP version must be 2c or 1" };
    }
    const snmpPortRes = boundedInt(rawSnmp.port, 1, 65535, "SNMP port");
    if (!snmpPortRes.ok) return snmpPortRes;

    const rawPreset = trimmedString(rawSnmp.preset) ?? "network_device";
    if (!SNMP_PRESETS.has(rawPreset as SnmpPreset)) {
      return {
        ok: false,
        error: "SNMP preset must be network_device, ups, nas_server, printer, or custom_oid",
      };
    }
    const preset = rawPreset as SnmpPreset;

    const snmp: SnmpConfig = {
      version: rawVersion as SnmpVersion,
      port: snmpPortRes.value ?? 161,
      preset,
    };

    const community = typeof rawSnmp.community === "string" ? rawSnmp.community.trim() : "";
    if (community) {
      if (community.length > 128) {
        return { ok: false, error: "SNMP community string must be 128 characters or fewer" };
      }
      snmp.community = community;
    }

    for (const field of [
      ["cpuWarnPct", "CPU warning (%)"],
      ["memWarnPct", "Memory warning (%)"],
      ["diskWarnPct", "Disk warning (%)"],
      ["diskCritPct", "Disk critical (%)"],
      ["batteryWarnPct", "Battery warning (%)"],
    ] as const) {
      const r = boundedInt(rawSnmp[field[0]], 1, 100, field[1]);
      if (!r.ok) return r;
      if (r.value !== undefined) snmp[field[0]] = r.value;
    }

    if (Array.isArray(rawSnmp.oids)) {
      const oids: SnmpOidRule[] = [];
      for (const item of rawSnmp.oids) {
        if (!isRecord(item)) continue;
        const oid = trimmedString(item.oid);
        if (!oid) continue;
        if (!SNMP_OID_RE.test(oid) || oid.length > 128) {
          return { ok: false, error: `Invalid SNMP OID: ${oid}` };
        }
        if (oids.length >= 15) {
          return { ok: false, error: "At most 15 custom SNMP OIDs are supported" };
        }
        const rule: SnmpOidRule = { oid };
        const label = trimmedString(item.label);
        if (label) rule.label = label.slice(0, 64);
        if (item.operator !== undefined && item.operator !== "") {
          const op = String(item.operator).trim();
          if (!SNMP_OPERATORS.has(op as SnmpOperator)) {
            return { ok: false, error: `Unsupported SNMP operator: ${op}` };
          }
          rule.operator = op as SnmpOperator;
        }
        if (typeof item.warnValue === "number" && Number.isFinite(item.warnValue)) {
          rule.warnValue = item.warnValue;
        } else if (typeof item.warnValue === "string" && item.warnValue.trim()) {
          rule.warnValue = item.warnValue.trim().slice(0, 64);
        }
        if (typeof item.critValue === "number" && Number.isFinite(item.critValue)) {
          rule.critValue = item.critValue;
        } else if (typeof item.critValue === "string" && item.critValue.trim()) {
          rule.critValue = item.critValue.trim().slice(0, 64);
        }
        oids.push(rule);
      }
      if (oids.length > 0) snmp.oids = oids;
    }

    if (preset === "custom_oid" && (!snmp.oids || snmp.oids.length === 0)) {
      return { ok: false, error: "Custom OID preset requires at least one valid SNMP OID" };
    }

    config.snmp = snmp;
    config.ssl = false;
    config.domain = false;
  }

  if (type === "heartbeat") {
    const rawHb = isRecord(raw.heartbeat) ? raw.heartbeat : {};
    const intervalRes = boundedInt(rawHb.expectedIntervalSec, 60, 2_592_000, "Expected interval (sec)");
    if (!intervalRes.ok) return intervalRes;
    const graceRes = boundedInt(rawHb.gracePeriodSec, 0, 86_400, "Grace period (sec)");
    if (!graceRes.ok) return graceRes;
    const minBytesRes = boundedInt(rawHb.minBytes, 0, 1_000_000_000_000_000, "Minimum backup size (bytes)");
    if (!minBytesRes.ok) return minBytesRes;

    const hb: HeartbeatConfig = {
      expectedIntervalSec: intervalRes.value ?? 86_400,
      gracePeriodSec: graceRes.value ?? 1_800,
      ...(minBytesRes.value !== undefined && minBytesRes.value > 0 ? { minBytes: minBytesRes.value } : {}),
    };
    config.heartbeat = hb;
    config.ssl = false;
    config.domain = false;
  }

  const notify = stringList(raw.notify, 20, 64);
  if (notify) config.notify = notify;

  return { ok: true, value: config };
}

// ---------------------------------------------------------------------------
// Workspace settings validation
// ---------------------------------------------------------------------------

function optionalHttpUrl(v: unknown, label: string): ValidationResult<string | undefined> {
  const s = trimmedString(v);
  if (!s) return { ok: true, value: undefined };
  try {
    const parsed = new URL(s);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { ok: false, error: `${label} must start with http:// or https://` };
    }
    return { ok: true, value: s };
  } catch {
    return { ok: false, error: `${label} must be a valid URL` };
  }
}

export function validateWorkspaceSettings(raw: unknown): ValidationResult<WorkspaceSettings> {
  if (!isRecord(raw)) return { ok: false, error: "Settings payload must be an object" };

  // Brand
  const rawBrand = isRecord(raw.brand) ? raw.brand : {};
  const brand: BrandConfig = {};
  const brandName = trimmedString(rawBrand.name);
  if (brandName) {
    if (brandName.length > 80) return { ok: false, error: "Brand name must be 80 characters or fewer" };
    brand.name = brandName;
  }
  const tagline = trimmedString(rawBrand.tagline);
  if (tagline) {
    if (tagline.length > 200) return { ok: false, error: "Tagline must be 200 characters or fewer" };
    brand.tagline = tagline;
  }
  const primaryColor = trimmedString(rawBrand.primaryColor);
  if (primaryColor) {
    if (!HEX_COLOR_RE.test(primaryColor)) {
      return { ok: false, error: "Primary color must be a valid hex code (e.g. #22c55e)" };
    }
    brand.primaryColor = primaryColor;
  }
  const logoUrl = optionalHttpUrl(rawBrand.logoUrl, "Logo URL");
  if (!logoUrl.ok) return logoUrl;
  if (logoUrl.value) brand.logoUrl = logoUrl.value;

  const faviconUrl = optionalHttpUrl(rawBrand.faviconUrl, "Favicon URL");
  if (!faviconUrl.ok) return faviconUrl;
  if (faviconUrl.value) brand.faviconUrl = faviconUrl.value;

  const website = optionalHttpUrl(rawBrand.website, "Website URL");
  if (!website.ok) return website;
  if (website.value) brand.website = website.value;

  const supportUrl = optionalHttpUrl(rawBrand.supportUrl, "Support URL");
  if (!supportUrl.ok) return supportUrl;
  if (supportUrl.value) brand.supportUrl = supportUrl.value;

  // Defaults
  const rawDefaults = isRecord(raw.defaults) ? raw.defaults : {};
  const defaults: EngineDefaults = {};

  const timeoutRes = boundedInt(rawDefaults.timeoutMs, 1000, 30_000, "Default timeout (ms)");
  if (!timeoutRes.ok) return timeoutRes;
  if (timeoutRes.value !== undefined) defaults.timeoutMs = timeoutRes.value;

  const retriesRes = boundedInt(rawDefaults.retries, 0, 5, "Default retries");
  if (!retriesRes.ok) return retriesRes;
  if (retriesRes.value !== undefined) defaults.retries = retriesRes.value;

  const degradedRes = boundedInt(rawDefaults.degradedThresholdMs, 0, 60_000, "Default degraded threshold (ms)");
  if (!degradedRes.ok) return degradedRes;
  if (degradedRes.value !== undefined) defaults.degradedThresholdMs = degradedRes.value;

  const sslWarnRes = boundedInt(rawDefaults.sslWarnDays, 1, 365, "Default SSL warn days");
  if (!sslWarnRes.ok) return sslWarnRes;
  if (sslWarnRes.value !== undefined) defaults.sslWarnDays = sslWarnRes.value;

  if (Array.isArray(rawDefaults.domainWarnDays)) {
    const days: number[] = [];
    for (const d of rawDefaults.domainWarnDays) {
      const r = boundedInt(d, 1, 365, "Default domain warn days");
      if (!r.ok) return r;
      if (r.value !== undefined && !days.includes(r.value)) days.push(r.value);
    }
    if (days.length > 0) defaults.domainWarnDays = days.sort((a, b) => b - a);
  }

  const userAgent = trimmedString(rawDefaults.userAgent);
  if (userAgent) {
    if (userAgent.length > 200) return { ok: false, error: "User-Agent must be 200 characters or fewer" };
    defaults.userAgent = userAgent;
  }

  // Groups
  const groups: GroupConfig[] = [];
  if (Array.isArray(raw.groups)) {
    const seen = new Set<string>();
    for (const item of raw.groups) {
      if (!isRecord(item)) continue;
      const gName = trimmedString(item.name);
      if (!gName) return { ok: false, error: "Each group must have a name" };
      if (gName.length > 60) return { ok: false, error: "Group name must be 60 characters or fewer" };
      const gId = uniqueSlug(gName, seen, trimmedString(item.id));
      seen.add(gId);
      const group: GroupConfig = { id: gId, name: gName };
      const gDesc = trimmedString(item.description);
      if (gDesc) group.description = gDesc.slice(0, 200);
      const gIcon = trimmedString(item.icon);
      if (gIcon) group.icon = gIcon.slice(0, 16);
      groups.push(group);
      if (groups.length >= 50) break;
    }
  }

  // Access
  const rawAccess = isRecord(raw.access) ? raw.access : {};
  const access = {
    publicStatusPage: rawAccess.publicStatusPage === undefined ? true : Boolean(rawAccess.publicStatusPage),
    publicDashboard: Boolean(rawAccess.publicDashboard),
  };

  return { ok: true, value: { brand, defaults, groups, access } };
}

// ---------------------------------------------------------------------------
// Notification channel validation
// ---------------------------------------------------------------------------

export interface ValidatedChannelInput {
  type: ChannelType;
  name: string;
  enabled: boolean;
  events?: EventType[];
  sites?: string[];
  groups?: string[];
  minDownMinutes?: number;
  settings: ChannelPublicSettings;
  secrets: ChannelSecretInput;
}

export function validateChannelInput(
  raw: unknown,
  existingSecrets: ChannelSecretInput = {},
): ValidationResult<ValidatedChannelInput> {
  if (!isRecord(raw)) return { ok: false, error: "Channel payload must be an object" };

  const rawType = trimmedString(raw.type);
  if (!rawType || !CHANNEL_TYPES.has(rawType as ChannelType)) {
    return { ok: false, error: "Channel type must be telegram, email, discord, slack, or webhook" };
  }
  const type = rawType as ChannelType;

  const name = trimmedString(raw.name);
  if (!name) return { ok: false, error: "Channel name is required" };
  if (name.length > 80) return { ok: false, error: "Channel name must be 80 characters or fewer" };

  const enabled = raw.enabled === undefined ? true : Boolean(raw.enabled);

  let events: EventType[] | undefined;
  if (Array.isArray(raw.events)) {
    const valid = raw.events.filter((e): e is EventType => typeof e === "string" && EVENT_TYPES.has(e as EventType));
    if (valid.length > 0) events = [...new Set(valid)];
  }

  const sites = stringList(raw.sites, 100, 64);
  const groups = stringList(raw.groups, 50, 64);

  const minDownRes = boundedInt(raw.minDownMinutes, 0, 1440, "Minimum down minutes");
  if (!minDownRes.ok) return minDownRes;

  const rawSettings = isRecord(raw.settings) ? raw.settings : {};
  const rawSecrets = isRecord(raw.secrets) ? raw.secrets : {};

  const settings: ChannelPublicSettings = {};
  const secrets: ChannelSecretInput = {};

  switch (type) {
    case "telegram": {
      const botToken = trimmedString(rawSecrets.botToken) ?? existingSecrets.botToken;
      const chatId = trimmedString(rawSettings.chatId);
      if (!botToken) return { ok: false, error: "Telegram bot token is required" };
      if (!chatId) return { ok: false, error: "Telegram chat ID is required" };
      secrets.botToken = botToken;
      settings.chatId = chatId;
      break;
    }
    case "email": {
      const apiKey = trimmedString(rawSecrets.apiKey) ?? existingSecrets.apiKey;
      const from = trimmedString(rawSettings.from);
      const to = stringList(rawSettings.to, 20, 200);
      if (!apiKey) return { ok: false, error: "Resend API key is required" };
      if (!from) return { ok: false, error: "Sender (From) address is required" };
      if (!to || to.length === 0) return { ok: false, error: "At least one recipient email is required" };
      secrets.apiKey = apiKey;
      settings.from = from;
      settings.to = to;
      break;
    }
    case "discord":
    case "slack": {
      const webhookUrl = trimmedString(rawSecrets.webhookUrl) ?? existingSecrets.webhookUrl;
      if (!webhookUrl) return { ok: false, error: "Webhook URL is required" };
      const urlCheck = optionalHttpUrl(webhookUrl, "Webhook URL");
      if (!urlCheck.ok) return urlCheck;
      secrets.webhookUrl = webhookUrl;
      break;
    }
    case "webhook": {
      const url = trimmedString(rawSecrets.url) ?? existingSecrets.url;
      if (!url) return { ok: false, error: "Webhook URL is required" };
      const urlCheck = optionalHttpUrl(url, "Webhook URL");
      if (!urlCheck.ok) return urlCheck;
      secrets.url = url;
      const method = trimmedString(rawSettings.method)?.toUpperCase();
      settings.method = method === "PUT" ? "PUT" : "POST";
      if (isRecord(rawSettings.headers)) {
        const headers: Record<string, string> = {};
        let count = 0;
        for (const [k, v] of Object.entries(rawSettings.headers)) {
          const key = k.trim();
          if (!key || typeof v !== "string") continue;
          if (count >= 20) return { ok: false, error: "At most 20 webhook headers are supported" };
          headers[key] = v;
          count += 1;
        }
        if (count > 0) settings.headers = headers;
      }
      break;
    }
  }

  return {
    ok: true,
    value: {
      type,
      name,
      enabled,
      ...(events ? { events } : {}),
      ...(sites ? { sites } : {}),
      ...(groups ? { groups } : {}),
      ...(minDownRes.value !== undefined ? { minDownMinutes: minDownRes.value } : {}),
      settings,
      secrets,
    },
  };
}

export function extractRequestedChannelId(raw: unknown): string | undefined {
  if (!isRecord(raw)) return undefined;
  return trimmedString((raw as Partial<ChannelUpsertInput>).id);
}

export type SslOptionInput = SslOption;
export type DomainOptionInput = DomainOption;

// ---------------------------------------------------------------------------
// Local Agent validation
// ---------------------------------------------------------------------------

export function validateAgentName(raw: unknown): ValidationResult<string> {
  const name = trimmedString(raw);
  if (!name) return { ok: false, error: "Agent name is required" };
  if (name.length > 80) return { ok: false, error: "Agent name must be 80 characters or fewer" };
  return { ok: true, value: name };
}

function sanitizeSslInfo(raw: unknown): SslInfo | undefined {
  if (!isRecord(raw)) return undefined;
  const validTo = trimmedString(raw.validTo);
  const daysRemaining = typeof raw.daysRemaining === "number" && Number.isFinite(raw.daysRemaining)
    ? Math.floor(raw.daysRemaining)
    : undefined;
  if (!validTo || daysRemaining === undefined) return undefined;
  const issuer = trimmedString(raw.issuer);
  const subject = trimmedString(raw.subject);
  return {
    validTo,
    daysRemaining,
    ...(issuer ? { issuer: issuer.slice(0, 200) } : {}),
    ...(subject ? { subject: subject.slice(0, 200) } : {}),
    expiringSoon: Boolean(raw.expiringSoon),
  };
}

function sanitizeMetrics(raw: unknown): MonitorMetrics | undefined {
  if (!isRecord(raw)) return undefined;
  const out: MonitorMetrics = {};
  let count = 0;
  for (const [rawKey, rawVal] of Object.entries(raw)) {
    const key = rawKey.trim().slice(0, 48);
    if (!key) continue;
    let val: MetricValue | undefined;
    if (typeof rawVal === "number" && Number.isFinite(rawVal)) {
      val = Math.round(rawVal * 100) / 100;
    } else if (typeof rawVal === "boolean") {
      val = rawVal;
    } else if (typeof rawVal === "string") {
      val = rawVal.trim().slice(0, 120);
    }
    if (val === undefined) continue;
    out[key] = val;
    count += 1;
    if (count >= 20) break;
  }
  return count > 0 ? out : undefined;
}

export function validateAgentReport(raw: unknown): ValidationResult<AgentReportRequest> {
  if (!isRecord(raw)) return { ok: false, error: "Agent report body must be a JSON object" };
  if (!Array.isArray(raw.results)) {
    return { ok: false, error: "Agent report must include a results array" };
  }
  if (raw.results.length > 50) {
    return { ok: false, error: "At most 50 monitor results may be reported per request" };
  }

  const results: AgentProbeReportItem[] = [];
  for (const item of raw.results) {
    if (!isRecord(item)) return { ok: false, error: "Each result entry must be an object" };
    const siteId = trimmedString(item.siteId);
    if (!siteId || siteId.length > 100) {
      return { ok: false, error: "Each result must include a valid siteId" };
    }
    const statusRaw = trimmedString(item.status) as Status | undefined;
    if (!statusRaw || !STATUS_VALUES.has(statusRaw)) {
      return { ok: false, error: `Invalid status for ${siteId}` };
    }
    let responseTime: number | null = null;
    if (item.responseTime !== null && item.responseTime !== undefined) {
      if (typeof item.responseTime !== "number" || !Number.isFinite(item.responseTime) || item.responseTime < 0) {
        return { ok: false, error: `Invalid responseTime for ${siteId}` };
      }
      responseTime = Math.round(item.responseTime);
    }
    let httpStatus: number | undefined;
    if (item.httpStatus !== undefined && item.httpStatus !== null) {
      if (
        typeof item.httpStatus !== "number" ||
        !Number.isInteger(item.httpStatus) ||
        item.httpStatus < 100 ||
        item.httpStatus > 599
      ) {
        return { ok: false, error: `Invalid httpStatus for ${siteId}` };
      }
      httpStatus = item.httpStatus;
    }
    const error = trimmedString(item.error)?.slice(0, 500);
    const checkedAt = trimmedString(item.checkedAt);
    const ssl = sanitizeSslInfo(item.ssl);
    const metrics = sanitizeMetrics(item.metrics);
    results.push({
      siteId,
      status: statusRaw,
      responseTime,
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      ...(error ? { error } : {}),
      ...(ssl ? { ssl } : {}),
      ...(metrics ? { metrics } : {}),
      ...(checkedAt ? { checkedAt } : {}),
    });
  }

  const hostname = trimmedString(raw.hostname)?.slice(0, 128);
  const os = trimmedString(raw.os)?.slice(0, 64);
  const version = trimmedString(raw.version)?.slice(0, 32);

  return {
    ok: true,
    value: {
      ...(hostname ? { hostname } : {}),
      ...(os ? { os } : {}),
      ...(version ? { version } : {}),
      results,
    },
  };
}
