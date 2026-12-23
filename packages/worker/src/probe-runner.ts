/**
 * Probe execution, immediate single-monitor checks, and D1 summary rebuilds.
 *
 * Shared by both the 5-minute scheduler Queue consumer and the interactive
 * dashboard APIs (`/api/monitors/*`, `/api/settings`).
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
import type { ResolvedSite } from "./config-types.js";
import type { Env } from "./env.js";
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
  loadWorkspaceRuntime,
  type WorkspaceRuntime,
} from "./runtime-config.js";
import { EMPTY_STATE, siteStateFor, type WorkerState } from "./state.js";
import { appendPoint, deleteKv, getKv, prunePoints, setKv } from "./store.js";
import { buildSummaryFromMetrics } from "./summary.js";
import { iso, MS_PER_DAY, MS_PER_HOUR } from "./time.js";

const POINTS_RETENTION_MS = 90 * MS_PER_DAY;
const DEFAULT_SSL_REFRESH_HOURS = 6;
const CHECK_BUCKET_MS = 5 * 60 * 1000;
const POINTS_PRUNE_INTERVAL_MS = MS_PER_DAY;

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
    return { result };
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
      };
    }
    return { result: { status: "up", responseTime: elapsed }, ssl };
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
      };
    }
    return { result: { status: "up", responseTime: elapsed }, domain };
  }

  const result = await checkHttp(resolveSiteHeaders(site, env), defaults);
  return { result };
}

async function loadWorkerState(db: D1Database, workspaceId: string): Promise<WorkerState> {
  const loaded = await getKv<WorkerState>(db, workspaceId, "state");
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

async function persistRollupsAndSummary(
  db: D1Database,
  runtime: WorkspaceRuntime,
  nextState: WorkerState,
  incidents: Incident[],
  incidentsChanged: boolean,
  checkPoints: Map<string, HistoryPoint>,
  now: number,
): Promise<Summary> {
  const { workspaceId, config } = runtime;
  const metrics = new Map<string, ReturnType<typeof metricsFromRollup>>();

  for (const site of config.sites) {
    const previousRollup = await getKv<MonitorRollup>(db, workspaceId, `rollup:${site.id}`);
    const previousHistory = await getKv<SiteHistory>(db, workspaceId, `blob:history:${site.id}`);
    const point = checkPoints.get(site.id);
    const rollup = point
      ? applyCheck(previousRollup, point.s, point.ms, now)
      : previousRollup || emptyRollup();
    const points = point
      ? appendHistory(previousHistory?.points || [], point, now, config.defaults.maxHistoryPoints)
      : previousHistory?.points || [];
    const history: SiteHistory = {
      id: site.id,
      points,
      daily: dailyRollupsFromRollup(rollup, now),
    };
    metrics.set(site.id, metricsFromRollup(rollup, points, now));
    if (point || !previousRollup) await setKv(db, workspaceId, `rollup:${site.id}`, rollup);
    if (point || !previousHistory) await setKv(db, workspaceId, `blob:history:${site.id}`, history);
  }

  const summary = buildSummaryFromMetrics(config, nextState, incidents, metrics, now);
  await setKv(db, workspaceId, "blob:summary", summary);
  if (incidentsChanged) await setKv(db, workspaceId, "blob:incidents", incidents);

  nextState.updatedAt = iso(now);
  await setKv(db, workspaceId, "state", nextState);
  return summary;
}

export async function runChecksForWorkspace(
  env: Env,
  runtime: WorkspaceRuntime,
  now: number,
): Promise<void> {
  const db = env.DB;
  const { workspaceId, deploymentId, config } = runtime;

  const refreshHours = Number(env.SSL_REFRESH_HOURS);
  const sslRefreshMs =
    (Number.isFinite(refreshHours) && refreshHours > 0 ? refreshHours : DEFAULT_SSL_REFRESH_HOURS) *
    MS_PER_HOUR;

  const state = await loadWorkerState(db, workspaceId);
  const results = new Map<string, SiteResult>();
  const checkPoints = new Map<string, HistoryPoint>();

  for (const site of config.sites) {
    if (site.paused) continue;
    try {
      const ss = siteStateFor(state, site.id);
      const checkBucket = Math.floor(now / CHECK_BUCKET_MS);
      if (ss.lastCheckBucket === checkBucket) continue;

      const outcome = await probeSiteOnce(site, config.defaults, env);
      const { result } = outcome;

      await appendPoint(db, workspaceId, deploymentId, site.id, {
        t: now,
        s: result.status,
        ms: result.responseTime,
        c: result.httpStatus,
        e: result.status === "up" ? undefined : result.error,
      });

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
        if (due) {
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
        if (due) {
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
      try {
        await appendPoint(db, workspaceId, deploymentId, site.id, {
          t: now,
          s: "down",
          ms: null,
          e: message,
        });
        const ss = siteStateFor(state, site.id);
        ss.lastCheckBucket = Math.floor(now / CHECK_BUCKET_MS);
        ss.lastChecked = iso(now);
        ss.responseTime = null;
        ss.error = message;
        results.set(site.id, { status: "down", error: message, ssl: ss.ssl, domain: ss.domain });
        checkPoints.set(site.id, historyPoint("down", null, now, undefined, message));
      } catch {
        // give up on this site for this tick
      }
    }
  }

  if ((state.lastPrunedAt ?? 0) + POINTS_PRUNE_INTERVAL_MS <= now) {
    await prunePoints(db, workspaceId, now - POINTS_RETENTION_MS);
    state.lastPrunedAt = now;
  }

  const prevIncidents = (await getKv<Incident[]>(db, workspaceId, "incidents")) ?? [];
  const { incidents, state: nextState, events } = reconcile(prevIncidents, {
    prevState: state,
    results,
    sites: [...config.sites],
    now,
  });
  const incidentsChanged = JSON.stringify(prevIncidents) !== JSON.stringify(incidents);
  if (incidentsChanged) await setKv(db, workspaceId, "incidents", incidents);

  const sent = await dispatchNotifications(events, config.channels, nextState, env, now);
  if (sent > 0) console.log(`notify: sent ${sent} alert(s) across ${events.length} event(s)`);

  await persistRollupsAndSummary(db, runtime, nextState, incidents, incidentsChanged, checkPoints, now);
}

/**
 * Run an on-demand check for a single monitor (called from UI "Check now" or
 * right after creating a monitor), updating D1 state and `blob:summary`
 * immediately so the dashboard reflects fresh data without waiting 5 minutes.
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

  const state = await loadWorkerState(db, workspaceId);
  const ss = siteStateFor(state, site.id);
  const outcome = await probeSiteOnce(site, runtime.config.defaults, env);
  const { result } = outcome;

  await appendPoint(db, workspaceId, runtime.deploymentId, site.id, {
    t: now,
    s: result.status,
    ms: result.responseTime,
    c: result.httpStatus,
    e: result.status === "up" ? undefined : result.error,
  });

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

  const prevIncidents = (await getKv<Incident[]>(db, workspaceId, "incidents")) ?? [];
  const { incidents, state: nextState } = reconcile(prevIncidents, {
    prevState: state,
    results,
    sites: [site],
    now,
  });
  const incidentsChanged = JSON.stringify(prevIncidents) !== JSON.stringify(incidents);
  if (incidentsChanged) await setKv(db, workspaceId, "incidents", incidents);

  await persistRollupsAndSummary(db, runtime, nextState, incidents, incidentsChanged, checkPoints, now);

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
 * (edit, pause/resume, delete, branding/group change) without re-probing.
 */
export async function rebuildWorkspaceSummary(
  env: Env,
  workspaceId: string,
  options: { deletedMonitorId?: string; now?: number } = {},
): Promise<Summary> {
  const now = options.now ?? Date.now();
  const db = env.DB;
  const runtime = await loadWorkspaceRuntime(db, workspaceId, configEncryptionKey(env));
  const state = await loadWorkerState(db, workspaceId);
  let incidents = (await getKv<Incident[]>(db, workspaceId, "incidents")) ?? [];
  let incidentsChanged = false;

  if (options.deletedMonitorId) {
    const id = options.deletedMonitorId;
    delete state.sites[id];
    await deleteKv(db, workspaceId, `rollup:${id}`);
    await deleteKv(db, workspaceId, `blob:history:${id}`);
    const filtered = incidents.filter((inc) => inc.siteId !== id);
    if (filtered.length !== incidents.length) {
      incidents = filtered;
      incidentsChanged = true;
      await setKv(db, workspaceId, "incidents", incidents);
    }
  }

  return persistRollupsAndSummary(
    db,
    runtime,
    state,
    incidents,
    incidentsChanged,
    new Map<string, HistoryPoint>(),
    now,
  );
}
