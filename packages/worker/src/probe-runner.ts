/**
 * Free-Plan optimized probe execution, single-row monitor blobs, batched D1 I/O,
 * concurrent probing, and per-workspace sharding.
 *
 * Per workspace tick on Cloudflare Workers Free Plan:
 *   - D1 queries: 3 total (1 runtime batch + 1 KV batch read + 1 KV batch write)
 *   - D1 rows written: 1 per monitor (`monitor:<id>`) + 2 per workspace (`blob:summary`, `state`)
 *   - Raw `points` writes disabled by default (`PULSE_WRITE_RAW_POINTS=false`) -> ~75% fewer writes
 *   - Compact `MonitorRollup` + 24h raw points (`maxHistoryPoints=288`) -> <2 ms CPU per workspace
 */

import type {
  AgentJobSite,
  AgentReportRequest,
  DomainInfo,
  EngineDefaults,
  HistoryPoint,
  Incident,
  MonitorTestResult,
  SiteHistory,
  SslInfo,
  Status,
  Summary,
} from "@blip/shared";
import {
  checkDomain,
  checkHttp,
  checkSsl,
  checkTcp,
  parseHostPort,
  type CheckResult,
} from "./checks.js";
import { CONFIG } from "./config.js";
import type { ResolvedSite } from "./config-types.js";
import type { Env } from "./env.js";
import { ensureWorkspaceQuotaAllowed, reportWorkspaceUsageImmediate } from "./usage-reporter.js";
import { reconcile, type SiteResult } from "./incidents.js";
import {
  appendHistory,
  applyCheck,
  dailyRollupsFromRollup,
  emptyRollup,
  metricsFromRollup,
  type MonitorRollup,
} from "./incremental.js";
import { dispatchNotifications } from "./notify.js";
import {
  configEncryptionKey,
  listActiveWorkspaceIds,
  loadWorkspaceRuntime,
  type WorkspaceRuntime,
} from "./runtime-config.js";
import { decryptJson } from "./crypto.js";
import { EMPTY_STATE, siteStateFor, type WorkerState } from "./state.js";
import {
  appendPoint,
  deleteKvBatch,
  getKvBatch,
  prunePoints,
  setKvBatch,
} from "./store.js";
import { buildSummaryFromMetrics } from "./summary.js";
import { iso, MS_PER_DAY, MS_PER_HOUR } from "./time.js";

const POINTS_RETENTION_MS = 90 * MS_PER_DAY;
const DEFAULT_SSL_REFRESH_HOURS = 6;
const CHECK_BUCKET_MS = 5 * 60 * 1000;
const POINTS_PRUNE_INTERVAL_MS = MS_PER_DAY;
const MAX_PROBE_CONCURRENCY = 5;
const DEFAULT_FREE_HISTORY_POINTS = 288; // 24h at 5-minute intervals
const DEFAULT_SUBREQUEST_BUDGET = 40; // stays safely under Free Plan 50-subrequest limit
export const AGENT_OFFLINE_THRESHOLD_MS = 12 * 60 * 1000; // mark agent monitor down after 12m silence
export const AGENT_POLL_INTERVAL_SEC = 300; // 5 minutes

/** Unified per-monitor KV document combining incremental rollup and compact history. */
export interface MonitorDataBlob {
  version: 1;
  rollup: MonitorRollup;
  history: SiteHistory;
}

export function monitorBlobKey(siteId: string): string {
  return `monitor:${siteId}`;
}

function historyPoint(
  status: Status,
  responseTime: number | null,
  checkedAt: number,
  statusCode?: number,
  error?: string,
): HistoryPoint {
  return {
    t: new Date(checkedAt).toISOString(),
    s: status,
    ms: responseTime,
    ...(statusCode === undefined ? {} : { c: statusCode }),
    ...(error && status !== "up" ? { e: error } : {}),
  };
}

function effectiveMaxHistoryPoints(env: Env, configMax: number): number {
  const raw = env.PULSE_MAX_HISTORY_POINTS;
  const cap = raw ? Number(raw) : DEFAULT_FREE_HISTORY_POINTS;
  if (Number.isFinite(cap) && cap > 0) return Math.min(configMax, Math.floor(cap));
  return configMax;
}

function effectiveRetries(env: Env, siteRetries: number | undefined, defaultRetries: number): number {
  const base = siteRetries ?? defaultRetries;
  const rawCap = env.PULSE_MAX_RETRIES;
  if (rawCap === undefined || rawCap === "") return base;
  const cap = Number(rawCap);
  return Number.isFinite(cap) && cap >= 0 ? Math.min(base, Math.floor(cap)) : base;
}

function subrequestBudgetFor(env: Env): number {
  const raw = env.PULSE_SUBREQUEST_BUDGET;
  const n = raw ? Number(raw) : DEFAULT_SUBREQUEST_BUDGET;
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_SUBREQUEST_BUDGET;
}

function shouldWriteRawPoints(env: Env): boolean {
  return String(env.PULSE_WRITE_RAW_POINTS || "").toLowerCase() === "true";
}

/** Run async work over `items` with a fixed concurrency ceiling. */
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const results = new Array<R>(items.length);
  let cursor = 0;

  async function worker() {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await fn(items[idx]!);
    }
  }

  await Promise.all(Array.from({ length: limit }, () => worker()));
  return results;
}

/**
 * Resolve `${ENV_VAR}` references inside a site's request headers against the
 * Worker env (secrets). Missing vars resolve to "".
 */
export function resolveSiteHeaders<T extends { headers?: Record<string, string> }>(site: T, env: Env): T {
  if (!site.headers) return site;
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(site.headers)) {
    headers[k] = v.replace(/\$\{([A-Z0-9_]+)\}/g, (_m, name) => {
      const val = env[name];
      return typeof val === "string" ? val : "";
    });
  }
  return { ...site, headers };
}

export interface ProbeOutcome {
  result: CheckResult;
  ssl?: SslInfo;
  domain?: DomainInfo;
  /** Approximate number of external subrequests consumed by this probe. */
  subrequestsUsed: number;
}

/** Execute a single primary probe for any supported check type. */
export async function probeSiteOnce(
  site: ResolvedSite,
  defaults: Required<EngineDefaults>,
  env: Env,
): Promise<ProbeOutcome> {
  if (site.type === "tcp") {
    const { host, port } = parseHostPort(site.url, site.port, 80);
    const result = await checkTcp(host, port, site.timeoutMs ?? defaults.timeoutMs);
    return { result, subrequestsUsed: 1 };
  }

  if (site.type === "ssl") {
    const started = Date.now();
    const host = parseHostPort(site.url, undefined, 443).host;
    const ssl = await checkSsl(host, site.sslWarnDays ?? defaults.sslWarnDays);
    const elapsed = Date.now() - started;
    if (!ssl) {
      return {
        result: {
          status: "down",
          responseTime: elapsed,
          error: `Could not retrieve TLS certificate info for ${host}`,
        },
        subrequestsUsed: 1,
      };
    }
    if (ssl.daysRemaining <= 0) {
      return {
        result: {
          status: "down",
          responseTime: elapsed,
          error: `TLS certificate expired (${ssl.daysRemaining}d)`,
        },
        ssl,
        subrequestsUsed: 1,
      };
    }
    if (ssl.expiringSoon) {
      return {
        result: {
          status: "degraded",
          responseTime: elapsed,
          error: `TLS certificate expires in ${ssl.daysRemaining} days`,
        },
        ssl,
        subrequestsUsed: 1,
      };
    }
    return { result: { status: "up", responseTime: elapsed }, ssl, subrequestsUsed: 1 };
  }

  if (site.type === "domain") {
    const started = Date.now();
    const domain = await checkDomain(site.url, site.domainWarnDays ?? defaults.domainWarnDays);
    const elapsed = Date.now() - started;
    if (!domain) {
      return {
        result: {
          status: "down",
          responseTime: elapsed,
          error: `Could not retrieve domain expiry info for ${site.url}`,
        },
        subrequestsUsed: 2,
      };
    }
    if (domain.daysRemaining <= 0) {
      return {
        result: {
          status: "down",
          responseTime: elapsed,
          error: `Domain registration expired (${domain.daysRemaining}d)`,
        },
        domain,
        subrequestsUsed: 2,
      };
    }
    if (domain.expiringSoon) {
      return {
        result: {
          status: "degraded",
          responseTime: elapsed,
          error: `Domain expires in ${domain.daysRemaining} days`,
        },
        domain,
        subrequestsUsed: 2,
      };
    }
    return { result: { status: "up", responseTime: elapsed }, domain, subrequestsUsed: 2 };
  }

  const cappedRetries = effectiveRetries(env, site.retries, defaults.retries);
  const siteForCheck: ResolvedSite = { ...resolveSiteHeaders(site, env), retries: cappedRetries };
  const result = await checkHttp(siteForCheck, defaults);
  // Up/degraded succeeded on attempt 1 (or retry); worst-case down used 1 + cappedRetries fetches.
  const subrequestsUsed = result.status === "down" ? 1 + cappedRetries : 1;
  return { result, subrequestsUsed };
}

function parseWorkerState(raw: unknown): WorkerState {
  const loaded = raw as WorkerState | undefined;
  return loaded
    ? {
        version: loaded.version ?? 1,
        sites: loaded.sites ?? {},
        alerts: loaded.alerts ?? {},
        ...(loaded.updatedAt ? { updatedAt: loaded.updatedAt } : {}),
        ...(loaded.lastPrunedAt ? { lastPrunedAt: loaded.lastPrunedAt } : {}),
      }
    : { ...EMPTY_STATE, sites: {}, alerts: {} };
}

/**
 * Load `state`, `incidents`, and every site's `MonitorDataBlob` in ONE batched
 * D1 query, seamlessly falling back to legacy `rollup:<id>` + `blob:history:<id>`
 * keys only for monitors that haven't been written in the unified format yet.
 */
async function loadWorkspaceKvSnapshot(
  db: D1Database,
  workspaceId: string,
  siteIds: string[],
): Promise<{
  state: WorkerState;
  incidents: Incident[];
  blobs: Map<string, MonitorDataBlob>;
}> {
  const keys = ["state", "incidents", ...siteIds.map((id) => monitorBlobKey(id))];
  const map = await getKvBatch(db, workspaceId, keys);

  const state = parseWorkerState(map.get("state"));
  const incidents = Array.isArray(map.get("incidents")) ? (map.get("incidents") as Incident[]) : [];
  const blobs = new Map<string, MonitorDataBlob>();
  const missingIds: string[] = [];

  for (const id of siteIds) {
    const raw = map.get(monitorBlobKey(id)) as MonitorDataBlob | undefined;
    if (raw && raw.rollup && raw.history) {
      blobs.set(id, raw);
    } else {
      missingIds.push(id);
    }
  }

  // One-time transparent migration from legacy split keys if any monitor lacks `monitor:<id>`.
  if (missingIds.length > 0 && Object.keys(state.sites).length > 0) {
    const legacyKeys = missingIds.flatMap((id) => [`rollup:${id}`, `blob:history:${id}`]);
    const legacyMap = await getKvBatch(db, workspaceId, legacyKeys);
    for (const id of missingIds) {
      const legacyRollup = legacyMap.get(`rollup:${id}`) as MonitorRollup | undefined;
      const legacyHistory = legacyMap.get(`blob:history:${id}`) as SiteHistory | undefined;
      if (legacyRollup || legacyHistory) {
        blobs.set(id, {
          version: 1,
          rollup: legacyRollup ?? emptyRollup(),
          history: legacyHistory ?? { id, points: [], daily: [] },
        });
      }
    }
  }

  return { state, incidents, blobs };
}

/**
 * Persist updated per-monitor blobs, `blob:summary`, `state`, and (if changed)
 * `incidents` / `blob:incidents` in ONE single `db.batch()` call (= 1 D1 query).
 */
async function persistWorkspaceSnapshot(
  env: Env,
  runtime: WorkspaceRuntime,
  nextState: WorkerState,
  incidents: Incident[],
  incidentsChanged: boolean,
  existingBlobs: Map<string, MonitorDataBlob>,
  checkPoints: Map<string, HistoryPoint>,
  now: number,
): Promise<Summary> {
  const { workspaceId, config } = runtime;
  const maxPoints = effectiveMaxHistoryPoints(env, config.defaults.maxHistoryPoints);
  const metrics = new Map<string, ReturnType<typeof metricsFromRollup>>();
  const writes: Array<[string, unknown]> = [];

  for (const site of config.sites) {
    const prev = existingBlobs.get(site.id);
    const point = checkPoints.get(site.id);
    const rollup = point
      ? applyCheck(prev?.rollup, point.s, point.ms, now)
      : prev?.rollup || emptyRollup();
    const points = point
      ? appendHistory(prev?.history.points || [], point, now, maxPoints)
      : (prev?.history.points || []).slice(-maxPoints);
    const history: SiteHistory = {
      id: site.id,
      points,
      daily: dailyRollupsFromRollup(rollup, now),
    };
    metrics.set(site.id, metricsFromRollup(rollup, points, now));
    if (point || !prev) {
      const blob: MonitorDataBlob = { version: 1, rollup, history };
      writes.push([monitorBlobKey(site.id), blob]);
    }
  }

  const summary = buildSummaryFromMetrics(config, nextState, incidents, metrics, now);
  writes.push(["blob:summary", summary]);
  if (incidentsChanged) {
    writes.push(["incidents", incidents]);
    writes.push(["blob:incidents", incidents]);
  }
  nextState.updatedAt = iso(now);
  writes.push(["state", nextState]);

  await setKvBatch(env.DB, workspaceId, writes);
  return summary;
}

export interface WorkspaceCheckStats {
  sitesChecked: number;
  subrequestsUsed: number;
}

export async function runChecksForWorkspace(
  env: Env,
  runtime: WorkspaceRuntime,
  now: number,
  maxSubrequests: number = Number.POSITIVE_INFINITY,
): Promise<WorkspaceCheckStats> {
  const db = env.DB;
  const { workspaceId, deploymentId, config } = runtime;
  const writeRaw = shouldWriteRawPoints(env);

  const refreshHours = Number(env.SSL_REFRESH_HOURS);
  const sslRefreshMs =
    (Number.isFinite(refreshHours) && refreshHours > 0 ? refreshHours : DEFAULT_SSL_REFRESH_HOURS) *
    MS_PER_HOUR;

  // 1. Batch-load state, incidents, and all monitor blobs in 1 D1 query.
  const siteIds = config.sites.map((s) => s.id);
  const { state, incidents: prevIncidents, blobs } = await loadWorkspaceKvSnapshot(
    db,
    workspaceId,
    siteIds,
  );

  const checkBucket = Math.floor(now / CHECK_BUCKET_MS);
  const dueSites = config.sites.filter((site) => {
    if (site.paused) return false;
    const ss = state.sites[site.id];
    return ss?.lastCheckBucket !== checkBucket;
  });

  if (dueSites.length === 0) {
    return { sitesChecked: 0, subrequestsUsed: 0 };
  }

  const cloudSites = dueSites.filter((site) => site.runner !== "agent" && site.type !== "heartbeat");
  const agentSites = dueSites.filter((site) => site.runner === "agent" && site.type !== "heartbeat");
  const heartbeatSites = dueSites.filter((site) => site.type === "heartbeat");

  // Respect subrequest budget when invoked inside a shared Free Plan tick.
  let remainingBudget = maxSubrequests;
  const results = new Map<string, SiteResult>();
  const checkPoints = new Map<string, HistoryPoint>();
  const rawPointsToAppend: Array<{ siteId: string; status: Status; ms: number | null; c?: number; e?: string }> = [];
  let subrequestsUsed = 0;

  // 1a. Watchdog for Backup Heartbeat monitors (0 external subrequests).
  //     Never false-alert before the first ping arrives.
  for (const site of heartbeatSites) {
    const ss = siteStateFor(state, site.id);
    const expectedSec = site.heartbeat?.expectedIntervalSec ?? 86_400;
    const graceSec = site.heartbeat?.gracePeriodSec ?? 1_800;
    const lastPingMs = ss.heartbeat?.lastPingAt ? Date.parse(ss.heartbeat.lastPingAt) : NaN;
    if (Number.isFinite(lastPingMs)) {
      const dueMs = lastPingMs + (expectedSec + graceSec) * 1000;
      if (now > dueMs) {
        const overdueMin = Math.max(1, Math.round((now - dueMs) / 60_000));
        const error = `Missed backup heartbeat (overdue by ${overdueMin}m)`;
        ss.lastCheckBucket = checkBucket;
        ss.responseTime = null;
        ss.error = error;
        ss.heartbeat = {
          ...(ss.heartbeat ?? {}),
          expectedIntervalSec: expectedSec,
          gracePeriodSec: graceSec,
          nextDueAt: new Date(dueMs).toISOString(),
        };
        results.set(site.id, { status: "down", error, ssl: ss.ssl, domain: ss.domain });
        checkPoints.set(site.id, historyPoint("down", null, now, undefined, error));
      }
    }
  }

  // 1b. Watchdog for Local Agent monitors: never probe from cloud; flag stale reports (>12m).
  for (const site of agentSites) {
    const ss = siteStateFor(state, site.id);
    const lastMs = ss.lastChecked ? Date.parse(ss.lastChecked) : NaN;
    if (Number.isFinite(lastMs) && now - lastMs > AGENT_OFFLINE_THRESHOLD_MS) {
      const error = "Local agent offline (no report for >12m)";
      ss.lastCheckBucket = checkBucket;
      ss.responseTime = null;
      ss.error = error;
      results.set(site.id, { status: "down", error, ssl: ss.ssl, domain: ss.domain });
      checkPoints.set(site.id, historyPoint("down", null, now, undefined, error));
    }
  }

  if (cloudSites.length === 0 && results.size === 0) {
    return { sitesChecked: 0, subrequestsUsed: 0 };
  }

  // 2. Probe cloud sites concurrently (bounded concurrency = 5) without blocking on D1.
  await mapWithConcurrency(cloudSites, MAX_PROBE_CONCURRENCY, async (site) => {
    if (remainingBudget <= 0) return;
    const reserved = 1;
    remainingBudget -= reserved;

    const ss = siteStateFor(state, site.id);
    try {
      const outcome = await probeSiteOnce(site, config.defaults, env);
      const { result } = outcome;
      const extraSubrequests = Math.max(0, outcome.subrequestsUsed - reserved);
      remainingBudget -= extraSubrequests;
      subrequestsUsed += outcome.subrequestsUsed;

      if (writeRaw) {
        rawPointsToAppend.push({
          siteId: site.id,
          status: result.status,
          ms: result.responseTime,
          c: result.httpStatus,
          e: result.status === "up" ? undefined : result.error,
        });
      }

      ss.lastChecked = iso(now);
      ss.lastCheckBucket = checkBucket;
      ss.responseTime = result.responseTime;
      if (result.httpStatus !== undefined) ss.httpStatus = result.httpStatus;
      else delete ss.httpStatus;
      if (result.error) ss.error = result.error;
      else delete ss.error;

      if (outcome.ssl) {
        ss.ssl = outcome.ssl;
        ss.sslRefreshedAt = now;
      } else if (site.ssl && site.type !== "ssl") {
        const due = (ss.sslRefreshedAt ?? 0) + sslRefreshMs <= now;
        if (due && remainingBudget >= 1) {
          remainingBudget -= 1;
          subrequestsUsed += 1;
          const host = parseHostPort(site.url, undefined, 443).host;
          const ssl = await checkSsl(host, site.sslWarnDays ?? config.defaults.sslWarnDays);
          if (ssl) {
            ss.ssl = ssl;
            ss.sslRefreshedAt = now;
          }
        }
      } else if (!site.ssl) {
        delete ss.ssl;
      }

      if (outcome.domain) {
        ss.domain = outcome.domain;
        ss.domainRefreshedAt = now;
      } else if (site.domain && site.type !== "domain") {
        const due = (ss.domainRefreshedAt ?? 0) + sslRefreshMs <= now;
        if (due && remainingBudget >= 2) {
          remainingBudget -= 2;
          subrequestsUsed += 2;
          const domain = await checkDomain(
            site.url,
            site.domainWarnDays ?? config.defaults.domainWarnDays,
          );
          if (domain) {
            ss.domain = domain;
            ss.domainRefreshedAt = now;
          }
        }
      } else if (!site.domain) {
        delete ss.domain;
      }

      results.set(site.id, {
        status: result.status,
        error: result.error,
        ssl: ss.ssl,
        domain: ss.domain,
      });
      checkPoints.set(
        site.id,
        historyPoint(result.status, result.responseTime, now, result.httpStatus, result.error),
      );
    } catch (err) {
      const message = (err as Error).message || "Check crashed";
      subrequestsUsed += 1;
      if (writeRaw) {
        rawPointsToAppend.push({ siteId: site.id, status: "down", ms: null, e: message });
      }
      ss.lastCheckBucket = checkBucket;
      ss.lastChecked = iso(now);
      ss.responseTime = null;
      ss.error = message;
      results.set(site.id, { status: "down", error: message, ssl: ss.ssl, domain: ss.domain });
      checkPoints.set(site.id, historyPoint("down", null, now, undefined, message));
    }
  });

  // Optional raw audit writes (disabled by default to save 75% D1 writes on Free Plan).
  if (writeRaw && rawPointsToAppend.length > 0) {
    for (const p of rawPointsToAppend) {
      await appendPoint(db, workspaceId, deploymentId, p.siteId, {
        t: now,
        s: p.status,
        ms: p.ms,
        c: p.c,
        e: p.e,
      });
    }
    if ((state.lastPrunedAt ?? 0) + POINTS_PRUNE_INTERVAL_MS <= now) {
      await prunePoints(db, workspaceId, now - POINTS_RETENTION_MS);
      state.lastPrunedAt = now;
    }
  }

  // 3. Reconcile incidents & dispatch alerts.
  const { incidents, state: nextState, events } = reconcile(prevIncidents, {
    prevState: state,
    results,
    sites: [...config.sites],
    now,
  });
  const incidentsChanged = JSON.stringify(prevIncidents) !== JSON.stringify(incidents);

  const sent = await dispatchNotifications(events, config.channels, nextState, env, now);
  if (sent > 0) {
    subrequestsUsed += sent;
    console.log(`notify: sent ${sent} alert(s) across ${events.length} event(s)`);
  }
  await emitPulseAutosEvents(env, workspaceId, events);

  // 4. Persist all monitor blobs + summary + state in ONE batched D1 query.
  await persistWorkspaceSnapshot(
    env,
    runtime,
    nextState,
    incidents,
    incidentsChanged,
    blobs,
    checkPoints,
    now,
  );

  return { sitesChecked: checkPoints.size, subrequestsUsed };
}

export interface RunChecksBatchResult {
  workspacesChecked: string[];
  sitesChecked: number;
  skippedWorkspaces: string[];
}

/**
 * Execute scheduled checks for either ONE target workspace (sharded mode) or
 * all active workspaces in fair oldest-checked-first order within Free Plan's
 * subrequest budget.
 */
export async function runChecksBatch(
  env: Env,
  now: number,
  targetWorkspaceId?: string,
): Promise<RunChecksBatchResult> {
  const encKey = configEncryptionKey(env);
  const budget = subrequestBudgetFor(env);

  if (targetWorkspaceId) {
    if (!(await ensureWorkspaceQuotaAllowed(env, targetWorkspaceId))) {
      return { workspacesChecked: [], sitesChecked: 0, skippedWorkspaces: [targetWorkspaceId] };
    }
    const runtime = await loadWorkspaceRuntime(env.DB, targetWorkspaceId, encKey);
    if (runtime.config.sites.length === 0) {
      return { workspacesChecked: [], sitesChecked: 0, skippedWorkspaces: [] };
    }
    const stats = await runChecksForWorkspace(env, runtime, now, budget);
    if (stats.sitesChecked > 0) {
      await reportWorkspaceUsageImmediate(env, targetWorkspaceId, {
        requests: Math.max(1, stats.subrequestsUsed),
        cpuMs: stats.sitesChecked * 50,
        d1ReadRows: stats.sitesChecked * 2,
        d1WriteRows: stats.sitesChecked + 2,
      });
    }
    return {
      workspacesChecked: [targetWorkspaceId],
      sitesChecked: stats.sitesChecked,
      skippedWorkspaces: [],
    };
  }

  const allowLegacyConfig = String(env.PULSE_ALLOW_LEGACY_CONFIG || "").toLowerCase() === "true";
  const workspaceIds = await listActiveWorkspaceIds(env.DB);
  if (workspaceIds.length === 0) {
    if (!allowLegacyConfig) {
      return { workspacesChecked: [], sitesChecked: 0, skippedWorkspaces: [] };
    }
    const stats = await runChecksForWorkspace(env, { workspaceId: "legacy", config: CONFIG }, now, budget);
    return {
      workspacesChecked: ["legacy"],
      sitesChecked: stats.sitesChecked,
      skippedWorkspaces: [],
    };
  }

  // Order workspaces oldest-updated-first (1 batched query) so if total monitors
  // exceed Free Plan's 50-subrequest limit in a single broadcast tick, every
  // workspace receives fair round-robin turns without ever hitting a hard error.
  let orderedIds = workspaceIds;
  if (workspaceIds.length > 1) {
    const stateKeys = workspaceIds.map((id) => `${id}:state`);
    const placeholders = stateKeys.map(() => "?").join(", ");
    const rows = await env.DB.prepare(`SELECT k, v FROM kv WHERE k IN (${placeholders})`)
      .bind(...stateKeys)
      .all<{ k: string; v: string }>();
    const updatedAtByWs = new Map<string, number>();
    for (const row of rows.results ?? []) {
      const wsId = row.k.slice(0, -":state".length);
      try {
        const parsed = JSON.parse(row.v) as { updatedAt?: string };
        updatedAtByWs.set(wsId, parsed.updatedAt ? Date.parse(parsed.updatedAt) : 0);
      } catch {
        updatedAtByWs.set(wsId, 0);
      }
    }
    orderedIds = [...workspaceIds].sort(
      (a, b) => (updatedAtByWs.get(a) ?? 0) - (updatedAtByWs.get(b) ?? 0),
    );
  }

  let remainingSubrequests = budget;
  const workspacesChecked: string[] = [];
  const skippedWorkspaces: string[] = [];
  let sitesChecked = 0;

  for (const wsId of orderedIds) {
    // Keep headroom so we never trip Cloudflare's 50-subrequest Free Plan cap.
    if (remainingSubrequests <= 0 || !(await ensureWorkspaceQuotaAllowed(env, wsId))) {
      skippedWorkspaces.push(wsId);
      continue;
    }
    const runtime = await loadWorkspaceRuntime(env.DB, wsId, encKey);
    if (runtime.config.sites.length === 0) continue;
    const stats = await runChecksForWorkspace(env, runtime, now, remainingSubrequests);
    remainingSubrequests -= stats.subrequestsUsed;
    if (stats.sitesChecked > 0) {
      await reportWorkspaceUsageImmediate(env, wsId, {
        requests: Math.max(1, stats.subrequestsUsed),
        cpuMs: stats.sitesChecked * 50,
        d1ReadRows: stats.sitesChecked * 2,
        d1WriteRows: stats.sitesChecked + 2,
      });
    }
    workspacesChecked.push(wsId);
    sitesChecked += stats.sitesChecked;
  }

  return { workspacesChecked, sitesChecked, skippedWorkspaces };
}

/**
 * Run an on-demand check for a single monitor (called from UI "Check now" or
 * right after creating a monitor), updating D1 state and `blob:summary`
 * immediately in batched D1 calls.
 */
export async function runSingleMonitorCheck(
  env: Env,
  workspaceId: string,
  monitorId: string,
  now: number = Date.now(),
): Promise<MonitorTestResult | null> {
  const db = env.DB;
  const runtime = await loadWorkspaceRuntime(db, workspaceId, configEncryptionKey(env));
  const site = runtime.config.sites.find((s) => s.id === monitorId);
  if (!site) return null;

  if (site.type === "heartbeat") {
    await rebuildWorkspaceSummary(env, workspaceId, { now });
    return {
      ok: true,
      status: "up",
      responseTime: null,
      error: "Backup Heartbeat monitors are updated automatically when your backup job calls the ping URL.",
      checkedAt: iso(now),
    };
  }

  if (site.runner === "agent") {
    await rebuildWorkspaceSummary(env, workspaceId, { now });
    return {
      ok: true,
      status: "up",
      responseTime: null,
      error: "Monitored by Local Agent — updates on next agent check",
      checkedAt: iso(now),
    };
  }

  const siteIds = runtime.config.sites.map((s) => s.id);
  const { state, incidents: prevIncidents, blobs } = await loadWorkspaceKvSnapshot(
    db,
    workspaceId,
    siteIds,
  );

  const ss = siteStateFor(state, site.id);
  const outcome = await probeSiteOnce(site, runtime.config.defaults, env);
  const { result } = outcome;

  if (shouldWriteRawPoints(env)) {
    await appendPoint(db, workspaceId, runtime.deploymentId, site.id, {
      t: now,
      s: result.status,
      ms: result.responseTime,
      c: result.httpStatus,
      e: result.status === "up" ? undefined : result.error,
    });
  }

  ss.lastChecked = iso(now);
  ss.responseTime = result.responseTime;
  if (result.httpStatus !== undefined) ss.httpStatus = result.httpStatus;
  else delete ss.httpStatus;
  if (result.error) ss.error = result.error;
  else delete ss.error;
  if (outcome.ssl) {
    ss.ssl = outcome.ssl;
    ss.sslRefreshedAt = now;
  }
  if (outcome.domain) {
    ss.domain = outcome.domain;
    ss.domainRefreshedAt = now;
  }

  const results = new Map<string, SiteResult>([
    [site.id, { status: result.status, error: result.error, ssl: ss.ssl, domain: ss.domain }],
  ]);
  const checkPoints = new Map<string, HistoryPoint>([
    [site.id, historyPoint(result.status, result.responseTime, now, result.httpStatus, result.error)],
  ]);

  const { incidents, state: nextState } = reconcile(prevIncidents, {
    prevState: state,
    results,
    sites: [site],
    now,
  });
  const incidentsChanged = JSON.stringify(prevIncidents) !== JSON.stringify(incidents);

  await persistWorkspaceSnapshot(
    env,
    runtime,
    nextState,
    incidents,
    incidentsChanged,
    blobs,
    checkPoints,
    now,
  );

  return {
    ok: result.status !== "down",
    status: result.status,
    responseTime: result.responseTime,
    ...(result.httpStatus !== undefined ? { httpStatus: result.httpStatus } : {}),
    ...(result.error ? { error: result.error } : {}),
    checkedAt: iso(now),
  };
}

/**
 * Rebuild `blob:summary` immediately after a monitor or settings mutation
 * (edit, pause/resume, delete, branding/group change) using batched D1 I/O.
 */
export async function rebuildWorkspaceSummary(
  env: Env,
  workspaceId: string,
  options: { deletedMonitorId?: string; now?: number } = {},
): Promise<Summary> {
  const now = options.now ?? Date.now();
  const db = env.DB;
  const runtime = await loadWorkspaceRuntime(db, workspaceId, configEncryptionKey(env));
  const siteIds = runtime.config.sites.map((s) => s.id);
  const { state, incidents: prevIncidents, blobs } = await loadWorkspaceKvSnapshot(
    db,
    workspaceId,
    siteIds,
  );

  let incidents = prevIncidents;
  let incidentsChanged = false;

  if (options.deletedMonitorId) {
    const id = options.deletedMonitorId;
    delete state.sites[id];
    await deleteKvBatch(db, workspaceId, [
      monitorBlobKey(id),
      `rollup:${id}`,
      `blob:history:${id}`,
    ]);
    const filtered = incidents.filter((inc) => inc.siteId !== id);
    if (filtered.length !== incidents.length) {
      incidents = filtered;
      incidentsChanged = true;
    }
  }

  return persistWorkspaceSnapshot(
    env,
    runtime,
    state,
    incidents,
    incidentsChanged,
    blobs,
    new Map<string, HistoryPoint>(),
    now,
  );
}

// ---------------------------------------------------------------------------
// Local Agent job dispatch & report ingestion
// ---------------------------------------------------------------------------

/** Build the resolved monitor job list assigned to a specific Local Agent. */
export async function buildAgentJobSites(
  runtime: WorkspaceRuntime,
  agentId: string,
  env: Env,
): Promise<AgentJobSite[]> {
  const defaults = runtime.config.defaults;
  const encKey = configEncryptionKey(env);
  const matching = runtime.config.sites.filter(
    (site) => !site.paused && site.runner === "agent" && (!site.agentId || site.agentId === agentId),
  );
  const jobs: AgentJobSite[] = [];
  for (const site of matching) {
    const resolved = resolveSiteHeaders(site, env);
    let snmpJob: AgentJobSite["snmp"];
    if (site.type === "snmp") {
      const dec = site.snmp?.communityEnc
        ? await decryptJson<{ community?: string }>(site.snmp.communityEnc, encKey)
        : null;
      const community = dec?.community?.trim() || site.snmp?.community?.trim() || "public";
      snmpJob = {
        version: site.snmp?.version === "1" ? "1" : "2c",
        port: site.snmp?.port ?? 161,
        preset: site.snmp?.preset ?? "network_device",
        community,
        ...(site.snmp?.cpuWarnPct !== undefined ? { cpuWarnPct: site.snmp.cpuWarnPct } : {}),
        ...(site.snmp?.memWarnPct !== undefined ? { memWarnPct: site.snmp.memWarnPct } : {}),
        ...(site.snmp?.diskWarnPct !== undefined ? { diskWarnPct: site.snmp.diskWarnPct } : {}),
        ...(site.snmp?.diskCritPct !== undefined ? { diskCritPct: site.snmp.diskCritPct } : {}),
        ...(site.snmp?.batteryWarnPct !== undefined ? { batteryWarnPct: site.snmp.batteryWarnPct } : {}),
        ...(site.snmp?.oids ? { oids: site.snmp.oids } : {}),
      };
    }
    jobs.push({
      id: site.id,
      name: site.name,
      url: site.url,
      type: site.type,
      ...(site.port !== undefined ? { port: site.port } : {}),
      ...(site.method ? { method: site.method } : {}),
      ...(site.expectedStatus !== undefined ? { expectedStatus: site.expectedStatus } : {}),
      ...(site.keyword ? { keyword: site.keyword } : {}),
      ...(site.keywordAbsent ? { keywordAbsent: site.keywordAbsent } : {}),
      ...(resolved.headers ? { headers: resolved.headers } : {}),
      ...(site.body ? { body: site.body } : {}),
      ...(site.expectJson ? { expectJson: site.expectJson } : {}),
      ...(site.followRedirects !== undefined ? { followRedirects: site.followRedirects } : {}),
      ...(site.verifyTls !== undefined ? { verifyTls: site.verifyTls } : {}),
      timeoutMs: site.timeoutMs ?? defaults.timeoutMs,
      degradedThresholdMs: site.degradedThresholdMs ?? defaults.degradedThresholdMs,
      retries: Math.min(site.retries ?? defaults.retries, 2),
      ...(site.ssl ? { ssl: true, sslWarnDays: site.sslWarnDays ?? defaults.sslWarnDays } : {}),
      ...(snmpJob ? { snmp: snmpJob } : {}),
    });
  }
  return jobs;
}

export interface IngestAgentReportResult {
  accepted: number;
  pollIntervalSec: number;
  monitors: AgentJobSite[];
}

/**
 * Ingest probe results reported by a Local Agent, reusing the exact same
 * reconcile + notify + single-batch D1 persistence pipeline as cloud checks.
 */
export async function ingestAgentReport(
  env: Env,
  workspaceId: string,
  agentId: string,
  report: AgentReportRequest,
  now: number = Date.now(),
): Promise<IngestAgentReportResult> {
  const db = env.DB;
  const runtime = await loadWorkspaceRuntime(db, workspaceId, configEncryptionKey(env));
  const monitors = await buildAgentJobSites(runtime, agentId, env);
  const allowedIds = new Set(monitors.map((m) => m.id));

  if (report.results.length === 0 || allowedIds.size === 0) {
    return { accepted: 0, pollIntervalSec: AGENT_POLL_INTERVAL_SEC, monitors };
  }

  const siteIds = runtime.config.sites.map((s) => s.id);
  const { state, incidents: prevIncidents, blobs } = await loadWorkspaceKvSnapshot(
    db,
    workspaceId,
    siteIds,
  );

  const checkBucket = Math.floor(now / CHECK_BUCKET_MS);
  const results = new Map<string, SiteResult>();
  const checkPoints = new Map<string, HistoryPoint>();

  for (const item of report.results) {
    if (!allowedIds.has(item.siteId)) continue;
    const ss = siteStateFor(state, item.siteId);
    const checkedIso = item.checkedAt && Number.isFinite(Date.parse(item.checkedAt))
      ? new Date(Date.parse(item.checkedAt)).toISOString()
      : iso(now);

    ss.lastChecked = checkedIso;
    ss.lastCheckBucket = checkBucket;
    ss.responseTime = item.responseTime;
    if (item.httpStatus !== undefined) ss.httpStatus = item.httpStatus;
    else delete ss.httpStatus;
    if (item.error && item.status !== "up") ss.error = item.error;
    else delete ss.error;
    if (item.ssl) {
      ss.ssl = item.ssl;
      ss.sslRefreshedAt = now;
    }
    if (item.metrics) {
      ss.metrics = item.metrics;
    } else {
      delete ss.metrics;
    }

    results.set(item.siteId, {
      status: item.status,
      ...(item.error && item.status !== "up" ? { error: item.error } : {}),
      ssl: ss.ssl,
      domain: ss.domain,
    });
    checkPoints.set(
      item.siteId,
      historyPoint(item.status, item.responseTime, now, item.httpStatus, item.error),
    );
  }

  if (checkPoints.size === 0) {
    return { accepted: 0, pollIntervalSec: AGENT_POLL_INTERVAL_SEC, monitors };
  }

  const checkedSites = runtime.config.sites.filter((s) => checkPoints.has(s.id));
  const { incidents, state: nextState, events } = reconcile(prevIncidents, {
    prevState: state,
    results,
    sites: checkedSites,
    now,
  });
  const incidentsChanged = JSON.stringify(prevIncidents) !== JSON.stringify(incidents);

  const sent = await dispatchNotifications(events, runtime.config.channels, nextState, env, now);
  if (sent > 0) {
    console.log(`agent notify: sent ${sent} alert(s) across ${events.length} event(s)`);
  }
  await emitPulseAutosEvents(env, workspaceId, events);

  await persistWorkspaceSnapshot(
    env,
    runtime,
    nextState,
    incidents,
    incidentsChanged,
    blobs,
    checkPoints,
    now,
  );

  return {
    accepted: checkPoints.size,
    pollIntervalSec: AGENT_POLL_INTERVAL_SEC,
    monitors,
  };
}

export interface HeartbeatEventInput {
  action: "ping" | "start" | "fail";
  bytes?: number;
  durationMs?: number;
  message?: string;
}

export interface HeartbeatEventResult {
  ok: boolean;
  action: "ping" | "start" | "fail";
  monitorId: string;
  status?: Status;
  nextDueAt?: string;
  at: string;
}

/**
 * Record an inbound Backup Heartbeat signal (`/api/ping/:token{,/start,/fail}`),
 * reusing the exact same reconcile + notify + single-batch D1 persistence pipeline.
 */
export async function recordHeartbeatPing(
  env: Env,
  workspaceId: string,
  monitorId: string,
  input: HeartbeatEventInput,
  now: number = Date.now(),
): Promise<HeartbeatEventResult | null> {
  const db = env.DB;
  const runtime = await loadWorkspaceRuntime(db, workspaceId, configEncryptionKey(env));
  const site = runtime.config.sites.find((s) => s.id === monitorId && s.type === "heartbeat");
  if (!site) return null;

  const siteIds = runtime.config.sites.map((s) => s.id);
  const { state, incidents: prevIncidents, blobs } = await loadWorkspaceKvSnapshot(
    db,
    workspaceId,
    siteIds,
  );

  const ss = siteStateFor(state, site.id);
  const expectedIntervalSec = site.heartbeat?.expectedIntervalSec ?? 86_400;
  const gracePeriodSec = site.heartbeat?.gracePeriodSec ?? 1_800;
  const minBytes = site.heartbeat?.minBytes ?? 0;
  const at = iso(now);

  if (input.action === "start") {
    ss.heartbeat = {
      ...(ss.heartbeat ?? {}),
      expectedIntervalSec,
      gracePeriodSec,
      lastStartAt: at,
      ...(input.message ? { lastMessage: input.message.slice(0, 240) } : {}),
    };
    await persistWorkspaceSnapshot(
      env,
      runtime,
      state,
      prevIncidents,
      false,
      blobs,
      new Map<string, HistoryPoint>(),
      now,
    );
    return { ok: true, action: "start", monitorId: site.id, at };
  }

  let status: Status = "up";
  let error: string | undefined;
  let durationMs = input.durationMs;

  if (durationMs === undefined && ss.heartbeat?.lastStartAt) {
    const startMs = Date.parse(ss.heartbeat.lastStartAt);
    if (Number.isFinite(startMs) && now >= startMs && now - startMs <= MS_PER_DAY) {
      durationMs = Math.round(now - startMs);
    }
  }

  if (input.action === "fail") {
    status = "down";
    error = input.message?.trim()
      ? `Backup job failed: ${input.message.trim().slice(0, 220)}`
      : "Backup job reported failure";
  } else if (input.bytes !== undefined && minBytes > 0) {
    if (input.bytes <= 0) {
      status = "down";
      error = "Backup reported empty size (0 bytes)";
    } else if (input.bytes < minBytes) {
      status = "degraded";
      error = `Backup size below threshold (${input.bytes} < ${minBytes} bytes)`;
    }
  }

  const nextDueAt = iso(now + (expectedIntervalSec + gracePeriodSec) * 1000);
  const checkBucket = Math.floor(now / CHECK_BUCKET_MS);
  ss.lastChecked = at;
  ss.lastCheckBucket = checkBucket;
  ss.responseTime = durationMs ?? null;
  delete ss.httpStatus;
  if (error) ss.error = error;
  else delete ss.error;
  ss.heartbeat = {
    ...(ss.heartbeat ?? {}),
    expectedIntervalSec,
    gracePeriodSec,
    lastPingAt: at,
    nextDueAt,
    ...(durationMs !== undefined ? { lastDurationMs: durationMs } : {}),
    ...(input.bytes !== undefined ? { lastBytes: input.bytes } : {}),
    ...(input.message ? { lastMessage: input.message.slice(0, 240) } : error ? { lastMessage: error.slice(0, 240) } : {}),
  };

  const results = new Map<string, SiteResult>([
    [site.id, { status, ...(error ? { error } : {}), ssl: ss.ssl, domain: ss.domain }],
  ]);
  const checkPoints = new Map<string, HistoryPoint>([
    [site.id, historyPoint(status, durationMs ?? null, now, undefined, error)],
  ]);

  const { incidents, state: nextState, events } = reconcile(prevIncidents, {
    prevState: state,
    results,
    sites: [site],
    now,
  });
  const incidentsChanged = JSON.stringify(prevIncidents) !== JSON.stringify(incidents);

  const sent = await dispatchNotifications(events, runtime.config.channels, nextState, env, now);
  if (sent > 0) {
    console.log(`heartbeat notify: sent ${sent} alert(s) across ${events.length} event(s)`);
  }
  await emitPulseAutosEvents(env, workspaceId, events);

  await persistWorkspaceSnapshot(
    env,
    runtime,
    nextState,
    incidents,
    incidentsChanged,
    blobs,
    checkPoints,
    now,
  );

  return {
    ok: true,
    action: input.action,
    monitorId: site.id,
    status,
    nextDueAt,
    at,
  };
}

async function emitPulseAutosEvents(
  env: Env,
  workspaceId: string,
  events: readonly { type: string; siteId: string; siteName: string; url: string; group?: string; status?: string; detail?: string; durationMs?: number; at: string }[],
): Promise<void> {
  if (!events.length) return;
  if (
    !workspaceId
    || workspaceId === "legacy"
    || workspaceId === (env.PULSE_DEMO_WORKSPACE_ID || "cybersma-demo")
    || workspaceId === (env.PULSE_STATUS_WORKSPACE_ID || "cybersma-status")
  ) {
    return;
  }
  const token = String(env.PLATFORM_SSO_SERVICE_TOKEN || env.PORTAL_SERVICE_TOKEN || "").trim();
  if (!token || !env.PLATFORM_SERVICE?.fetch) return;
  const target = "https://cybersma.org/api/internal/autos/events";
  for (const ev of events) {
    const eventType = ev.type === "down"
      ? "pulse.monitor.down"
      : ev.type === "up"
        ? "pulse.monitor.recovered"
        : "";
    if (!eventType) continue;
    try {
      await env.PLATFORM_SERVICE.fetch(
        new Request(target, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-portal-service-token": token,
          },
          body: JSON.stringify({
            workspaceId,
            eventType,
            payload: {
              siteId: ev.siteId,
              siteName: ev.siteName,
              url: ev.url,
              group: ev.group || "",
              status: ev.status || ev.type,
              detail: ev.detail || "",
              durationMs: ev.durationMs ?? null,
              at: ev.at,
            },
          }),
        }),
      );
    } catch {
      // Never break monitor checks if Autos event ingest is unavailable.
    }
  }
}
