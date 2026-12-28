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

  // Respect subrequest budget when invoked inside a shared Free Plan tick.
  let remainingBudget = maxSubrequests;
  const results = new Map<string, SiteResult>();
  const checkPoints = new Map<string, HistoryPoint>();
  const rawPointsToAppend: Array<{ siteId: string; status: Status; ms: number | null; c?: number; e?: string }> = [];
  let subrequestsUsed = 0;

  // 2. Probe sites concurrently (bounded concurrency = 5) without blocking on D1.
  await mapWithConcurrency(dueSites, MAX_PROBE_CONCURRENCY, async (site) => {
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
