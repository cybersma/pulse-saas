/**
 * CyberSMA Pulse Worker entry point.
 *
 *   queue(): consumes monitor-check jobs — probes each workspace's monitors
 *     concurrently, updates unified per-monitor KV blobs (`monitor:<id>`) and
 *     `blob:summary` in batched D1 calls optimized for Cloudflare Free Plan.
 *
 *   fetch(): serves /api/* config, health & sharded internal runner endpoints,
 *     /data/*.json from precomputed blobs, /auth/* sessions, and static
 *     dashboard assets.
 */

const ISO_TS_KEYS = new Set(["generatedAt", "lastChecked", "lastPingAt", "t", "startedAt", "resolvedAt", "updatedAt"]);
const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

function findLatestIsoMs(value: unknown): number {
  let max = 0;
  const walk = (v: unknown) => {
    if (!v) return;
    if (typeof v === "string") {
      if (ISO_TS_RE.test(v)) {
        const ms = Date.parse(v);
        if (Number.isFinite(ms) && ms > max) max = ms;
      }
      return;
    }
    if (Array.isArray(v)) {
      for (const item of v) walk(item);
      return;
    }
    if (typeof v === "object") {
      for (const [k, child] of Object.entries(v as Record<string, unknown>)) {
        if (ISO_TS_KEYS.has(k) && typeof child === "string" && ISO_TS_RE.test(child)) {
          const ms = Date.parse(child);
          if (Number.isFinite(ms) && ms > max) max = ms;
        } else if (typeof child === "object" && child !== null) {
          walk(child);
        }
      }
    }
  };
  walk(value);
  return max;
}

function shiftIsoStrings(value: unknown, offsetMs: number): unknown {
  if (!value || offsetMs === 0) return value;
  if (Array.isArray(value)) return value.map((item) => shiftIsoStrings(item, offsetMs));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, child] of Object.entries(value as Record<string, unknown>)) {
      if (ISO_TS_KEYS.has(k) && typeof child === "string" && ISO_TS_RE.test(child)) {
        const ms = Date.parse(child);
        out[k] = Number.isFinite(ms) ? new Date(ms + offsetMs).toISOString() : child;
      } else if (typeof child === "object" && child !== null) {
        out[k] = shiftIsoStrings(child, offsetMs);
      } else {
        out[k] = child;
      }
    }
    return out;
  }
  return value;
}

function rebaseDemoPayloadTimestamps(payload: unknown, nowMs: number): unknown {
  const anchorMs = findLatestIsoMs(payload);
  if (!anchorMs) return payload;
  const targetMs = nowMs - 60_000;
  const offsetMs = targetMs - anchorMs;
  if (Math.abs(offsetMs) < 30_000) return payload;
  return shiftIsoStrings(payload, offsetMs);
}

import type { Incident, SiteHistory, Summary } from "@blip/shared";
import { handleAgentRoutes } from "./agent-api.js";
import { handleConfigApi } from "./api.js";
import { handleHeartbeatPing } from "./heartbeat-api.js";
import {
  clearCookie,
  filterIncidents,
  filterSummary,
  getSession,
  historyAllowed,
  jsonAuth,
  loginResponse,
  matchPrincipal,
  meBody,
  platformLoginResponse,
  scopeFor,
  verifyPlatformSsoToken,
  type Scope,
  type Session,
} from "./auth.js";
import { CONFIG } from "./config.js";
import type { Env } from "./env.js";
import { sharedPulseUsageBuffer } from "./usage-reporter.js";
import {
  PulseLifecycleError,
  destroyPulseWorkspaceData,
  exportPulseWorkspaceSnapshot,
  getPulseWorkspaceSummary,
  restorePulseWorkspaceSnapshot,
} from "./portal-lifecycle.js";
import {
  monitorBlobKey,
  runChecksBatch,
  type MonitorDataBlob,
} from "./probe-runner.js";
import {
  getWorkspaceSettings,
  listActiveWorkspaceIds,
} from "./runtime-config.js";
import { getKv } from "./store.js";

// ---------------------------------------------------------------------------
// fetch (/api + /data API + static assets)
// ---------------------------------------------------------------------------

const PUBLIC_DATA_CACHE_CONTROL = "public, max-age=30, s-maxage=60, stale-while-revalidate=120";

function jsonResponse(body: unknown, status = 200, cacheControl = "no-store"): Response {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": cacheControl,
      "access-control-allow-origin": "*",
    },
  });
}

function getEdgeCache(): Cache | null {
  try {
    const storage = (globalThis as unknown as { caches?: { default?: Cache } }).caches;
    return storage?.default ?? null;
  } catch {
    return null;
  }
}

function matchesHostnameList(request: Request, configured: string | undefined): boolean {
  if (!configured) return false;
  const host = new URL(request.url).hostname.toLowerCase();
  return configured
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean)
    .includes(host);
}

export function isStatusDomainRequest(request: Request, env: Env): boolean {
  return matchesHostnameList(request, env.PULSE_STATUS_HOSTNAME);
}

export function isDemoDomainRequest(request: Request, env: Env): boolean {
  return matchesHostnameList(request, env.PULSE_DEMO_HOSTNAME);
}

export function extractTenantPulseSlug(request: Request, env: Env): string | null {
  if (isStatusDomainRequest(request, env) || isDemoDomainRequest(request, env)) {
    return null;
  }
  const labels = new URL(request.url).hostname.toLowerCase().split(".");
  if (labels.length < 3) return null;
  const match = /^pulse-([a-z0-9]+(?:-[a-z0-9]+)*)$/.exec(labels[0] ?? "");
  return match ? match[1]! : null;
}

function resolveEffectiveSession(
  request: Request,
  session: Session | null,
  env: Env,
): { effectiveSession: Session | null; tenantSlug: string | null } {
  const tenantSlug = extractTenantPulseSlug(request, env);
  if (
    tenantSlug &&
    session?.workspaceSlug &&
    session.workspaceSlug.toLowerCase() !== tenantSlug
  ) {
    return { effectiveSession: null, tenantSlug };
  }
  return { effectiveSession: session, tenantSlug };
}

export function resolveRequestWorkspace(
  request: Request,
  session: Session | null,
  env: Env,
): { workspaceId: string; statusDomainOnly: boolean; demoMode: boolean } {
  const pinnedWorkspaceId = (env.BYOC_WORKSPACE_ID || env.CYBERSMA_WORKSPACE_ID || "").trim();
  if (isStatusDomainRequest(request, env)) {
    const workspaceId =
      env.PULSE_STATUS_WORKSPACE_ID?.trim() ||
      pinnedWorkspaceId ||
      "cybersma-status";
    return { workspaceId, statusDomainOnly: true, demoMode: false };
  }
  if (isDemoDomainRequest(request, env)) {
    const workspaceId = env.PULSE_DEMO_WORKSPACE_ID?.trim() || "cybersma-demo";
    return { workspaceId, statusDomainOnly: false, demoMode: true };
  }
  return {
    workspaceId: session?.workspaceId || pinnedWorkspaceId || "legacy",
    statusDomainOnly: false,
    demoMode: false,
  };
}

function healthResponse(): Response {
  return jsonResponse({
    status: "ok",
    product: "website-monitoring",
    contractVersion: "1",
    deploymentStatus: "active",
    timestamp: new Date().toISOString(),
    db: "D1 connected",
  });
}

function isPortalServiceAuthorized(request: Request, env: Env): boolean {
  const expected = env.PORTAL_SERVICE_TOKEN || env.PLATFORM_SSO_SERVICE_TOKEN;
  return Boolean(expected && request.headers.get("x-portal-service-token") === expected);
}

async function resolveWorkspaceAccess(env: Env, workspaceId: string) {
  const settings = await getWorkspaceSettings(env.DB, workspaceId);
  return {
    ...CONFIG.access,
    publicStatusPage: settings.access.publicStatusPage,
    publicDashboard: settings.access.publicDashboard,
  };
}

async function serveData(
  path: string,
  env: Env,
  workspaceId: string,
  scope: Scope,
  publicCacheable = false,
): Promise<Response | null> {
  const db = env.DB;
  const cc = publicCacheable ? PUBLIC_DATA_CACHE_CONTROL : "no-store";
  const summary = await getKv<Summary>(db, workspaceId, "blob:summary");

  if (path === "/data/summary.json") {
    if (!summary) {
      const settings = await getWorkspaceSettings(db, workspaceId);
      const empty: Summary = {
        generatedAt: "",
        brand: settings.brand,
        overall: "operational",
        totals: { sites: 0, up: 0, down: 0, degraded: 0, paused: 0, uptime: 1 },
        groups: [],
        sites: [],
        incidents: [],
      };
      return jsonResponse(empty, 200, cc);
    }
    return jsonResponse(filterSummary(summary, scope), 200, cc);
  }

  if (path === "/data/incidents.json") {
    const incidents = (await getKv<Incident[]>(db, workspaceId, "blob:incidents")) ?? [];
    if (!summary) return jsonResponse(scope === "all" ? incidents : [], 200, cc);
    return jsonResponse(filterIncidents(incidents, summary, scope), 200, cc);
  }

  const historyMatch = /^\/data\/history\/([^/]+)\.json$/.exec(path);
  if (historyMatch) {
    const id = decodeURIComponent(historyMatch[1]!);
    if (summary && !historyAllowed(id, summary, scope)) {
      return jsonResponse({ error: "forbidden" }, 403);
    }
    // Prefer unified single-row monitor blob; fall back to legacy `blob:history:<id>`.
    const unified = await getKv<MonitorDataBlob>(db, workspaceId, monitorBlobKey(id));
    if (unified?.history) return jsonResponse(unified.history, 200, cc);
    const legacy = await getKv<SiteHistory>(db, workspaceId, `blob:history:${id}`);
    if (legacy) return jsonResponse(legacy, 200, cc);
    return jsonResponse({ id, points: [], daily: [] }, 200, cc);
  }

  if (path === "/data/permissions.json") {
    return jsonResponse({ error: "not found" }, 404);
  }

  return null;
}

export default {
  async scheduled(
    _controller: ScheduledController,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<void> {
    const pinnedWorkspaceId = (env.BYOC_WORKSPACE_ID || env.CYBERSMA_WORKSPACE_ID || "").trim() || undefined;
    const task = runChecksBatch(env, Date.now(), pinnedWorkspaceId).catch(err => {
      console.error("pulse scheduled check failed:", err instanceof Error ? err.message : err);
    });
    ctx.waitUntil(task);
  },

  async queue(
    batch: MessageBatch<{
      type?: string;
      workspaceId?: string;
      scheduledAt?: string;
      source?: string;
    }>,
    env: Env,
  ): Promise<void> {
    for (const message of batch.messages) {
      if (message.body?.type !== "pulse.monitor-check") {
        message.ack();
        continue;
      }
      try {
        await runChecksBatch(env, Date.now(), message.body?.workspaceId);
        message.ack();
      } catch (err) {
        console.error("pulse monitor-check failed:", (err as Error).message);
        message.retry();
      }
    }
  },

  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    // --- auth endpoints ---
    if (path === "/auth/me") {
      const session = await getSession(request, env);
      const { effectiveSession: scopedSession, tenantSlug } = resolveEffectiveSession(request, session, env);
      const { workspaceId, statusDomainOnly, demoMode } = resolveRequestWorkspace(request, scopedSession, env);
      const isPublicDedicatedHost = statusDomainOnly || demoMode;
      const effectiveSession = isPublicDedicatedHost ? null : scopedSession;

      const pinnedWs = (env.BYOC_WORKSPACE_ID || env.CYBERSMA_WORKSPACE_ID || "").trim();
      if (tenantSlug && !effectiveSession && !pinnedWs) {
        return jsonAuth(meBody(null, false, false, false, false));
      }

      // Edge-cache /auth/me on dedicated public hostnames to avoid D1 reads under traffic spikes.
      const cache = isPublicDedicatedHost && request.method === "GET" ? getEdgeCache() : null;
      const cacheKey = cache
        ? new Request(`https://pulse-public-cache.internal/${encodeURIComponent(workspaceId)}/auth/me`, {
            method: "GET",
          })
        : null;
      if (cache && cacheKey) {
        const hit = await cache.match(cacheKey);
        if (hit) {
          const cached = new Response(hit.body, hit);
          cached.headers.set("x-pulse-cache", "HIT");
          return cached;
        }
      }

      const access = await resolveWorkspaceAccess(env, workspaceId);
      const body = meBody(
        effectiveSession,
        demoMode ? true : access.publicStatusPage,
        statusDomainOnly ? false : demoMode ? true : access.publicDashboard,
        statusDomainOnly,
        demoMode,
      );
      if (cache && cacheKey) {
        const res = new Response(JSON.stringify(body), {
          status: 200,
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": PUBLIC_DATA_CACHE_CONTROL,
            "x-pulse-cache": "MISS",
          },
        });
        const putPromise = cache.put(cacheKey, res.clone());
        if (ctx?.waitUntil) ctx.waitUntil(putPromise);
        else await putPromise;
        return res;
      }
      return jsonAuth(body);
    }
    if (path === "/auth/login") {
      if (request.method !== "POST") return jsonAuth({ error: "method not allowed" }, 405);
      let password = "";
      try {
        const body = (await request.json()) as { password?: string };
        password = typeof body.password === "string" ? body.password : "";
      } catch {
        // empty password → 401 below
      }
      const access = CONFIG.access;
      const principal = password ? matchPrincipal(password, env, access) : null;
      if (!principal) {
        return jsonAuth(
          { authenticated: false, error: "invalid password", publicStatusPage: access.publicStatusPage },
          401,
        );
      }
      return loginResponse(principal, env);
    }
    if (path === "/__sso_callback") {
      const accessToken = url.searchParams.get("access") || "";
      if (!accessToken) {
        return Response.redirect(new URL("/__pulse_access", request.url).toString(), 302);
      }
      try {
        const identity = await verifyPlatformSsoToken(accessToken, env);
        const sessionResponse = await platformLoginResponse(identity, env);
        const headers = new Headers(sessionResponse.headers);
        headers.set("location", "/");
        return new Response(null, { status: 302, headers });
      } catch (error) {
        return new Response(error instanceof Error ? error.message : "SSO failed", { status: 401 });
      }
    }
    if (path === "/__pulse_access") {
      const accessToken = url.searchParams.get("access") || "";
      if (accessToken) {
        return Response.redirect(
          new URL(`/__sso_callback?access=${encodeURIComponent(accessToken)}`, request.url).toString(),
          302,
        );
      }
      const startUrl = env.PLATFORM_SSO_START_URL;
      if (!startUrl) return new Response("Platform SSO is not configured", { status: 503 });
      const target = new URL(startUrl);
      target.searchParams.set("product", "website-monitoring");
      target.searchParams.set("return_to", `${url.origin}/__sso_callback`);
      return Response.redirect(target.toString(), 302);
    }
    if (path === "/auth/logout") {
      const res = jsonAuth({ authenticated: false });
      res.headers.append("set-cookie", clearCookie());
      return res;
    }

    // --- health & platform integration ---
    if (path === "/api/health") return healthResponse();
    if (path === "/api/integrations/portal/health") {
      if (!isPortalServiceAuthorized(request, env)) {
        return jsonResponse({ error: "Portal service is not authenticated" }, 401);
      }
      return healthResponse();
    }
    if (path === "/api/integrations/portal/summary" && request.method === "GET") {
      if (!isPortalServiceAuthorized(request, env)) {
        return jsonResponse({ error: "Portal service is not authenticated" }, 401);
      }
      try {
        const result = await getPulseWorkspaceSummary(env.DB, url.searchParams.get("workspaceId"));
        return jsonResponse({ ok: true, status: "ok", product: "website-monitoring", ...result });
      } catch (err) {
        const status = err instanceof PulseLifecycleError ? err.statusCode : 400;
        return jsonResponse({ error: (err as Error).message || "Summary failed" }, status);
      }
    }
    if (path === "/api/integrations/portal/snapshot" && request.method === "POST") {
      if (!isPortalServiceAuthorized(request, env)) {
        return jsonResponse({ error: "Portal service is not authenticated" }, 401);
      }
      try {
        const body = (await request.json().catch(() => ({}))) as { workspaceId?: unknown };
        const pinnedWs = (env.BYOC_WORKSPACE_ID || "").trim();
        if (pinnedWs && String(body.workspaceId || "").trim() !== pinnedWs) {
          return jsonResponse({ error: "Token BYOC không khớp workspace" }, 403);
        }
        const result = await exportPulseWorkspaceSnapshot(env.DB, body.workspaceId);
        return jsonResponse({ ok: true, status: "ok", product: "website-monitoring", ...result });
      } catch (err) {
        const status = err instanceof PulseLifecycleError ? err.statusCode : 400;
        return jsonResponse({ error: (err as Error).message || "Snapshot failed" }, status);
      }
    }
    if (path === "/api/integrations/portal/destroy" && request.method === "POST") {
      if (!isPortalServiceAuthorized(request, env)) {
        return jsonResponse({ error: "Portal service is not authenticated" }, 401);
      }
      try {
        const body = (await request.json().catch(() => ({}))) as { workspaceId?: unknown };
        const pinnedWs = (env.BYOC_WORKSPACE_ID || "").trim();
        if (pinnedWs && String(body.workspaceId || "").trim() !== pinnedWs) {
          return jsonResponse({ error: "Token BYOC không khớp workspace" }, 403);
        }
        const result = await destroyPulseWorkspaceData(env.DB, body.workspaceId);
        return jsonResponse({ ok: true, status: "ok", product: "website-monitoring", deleted: true, ...result });
      } catch (err) {
        const status = err instanceof PulseLifecycleError ? err.statusCode : 400;
        return jsonResponse({ error: (err as Error).message || "Destroy failed" }, status);
      }
    }
    if (path === "/api/integrations/portal/restore" && request.method === "POST") {
      if (!isPortalServiceAuthorized(request, env)) {
        return jsonResponse({ error: "Portal service is not authenticated" }, 401);
      }
      try {
        const body = (await request.json().catch(() => ({}))) as { workspaceId?: unknown; snapshot?: unknown };
        const pinnedWs = (env.BYOC_WORKSPACE_ID || "").trim();
        if (pinnedWs && String(body.workspaceId || "").trim() !== pinnedWs) {
          return jsonResponse({ error: "Token BYOC không khớp workspace" }, 403);
        }
        if (!body.snapshot) {
          return jsonResponse({ error: "Thiếu dữ liệu snapshot hợp lệ" }, 400);
        }
        const result = await restorePulseWorkspaceSnapshot(env.DB, body.workspaceId, body.snapshot);
        return jsonResponse({ ok: true, status: "ok", product: "website-monitoring", restored: true, ...result });
      } catch (err) {
        const status = err instanceof PulseLifecycleError ? err.statusCode : 400;
        return jsonResponse({ error: (err as Error).message || "Restore failed" }, status);
      }
    }

    // --- internal sharded scheduler endpoints (for Free Plan per-workspace triggers) ---
    if (path === "/api/internal/workspaces") {
      if (!isPortalServiceAuthorized(request, env)) {
        return jsonResponse({ error: "Service token required" }, 401);
      }
      if (request.method !== "GET") return jsonResponse({ error: "Method not allowed" }, 405);
      const workspaces = await listActiveWorkspaceIds(env.DB);
      return jsonResponse({ workspaces });
    }
    if (path === "/api/internal/run-checks") {
      if (!isPortalServiceAuthorized(request, env)) {
        return jsonResponse({ error: "Service token required" }, 401);
      }
      if (request.method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405);
      let workspaceId = url.searchParams.get("workspaceId")?.trim() || undefined;
      if (!workspaceId) {
        try {
          const body = (await request.json()) as { workspaceId?: string };
          workspaceId = body.workspaceId?.trim() || undefined;
        } catch {
          // empty body is fine
        }
      }
      const result = await runChecksBatch(env, Date.now(), workspaceId);
      return jsonResponse({ ok: true, ...result });
    }

    // --- local agent installers & APIs (/agent/*, /api/agent/*, /api/agents*) ---
    if (
      path.startsWith("/agent/") ||
      path === "/api/agents" ||
      path.startsWith("/api/agents/") ||
      path.startsWith("/api/agent/")
    ) {
      if (isStatusDomainRequest(request, env) || isDemoDomainRequest(request, env)) {
        return jsonResponse({ error: "read-only public hostname" }, 403);
      }
      const agentRes = await handleAgentRoutes(request, path, env);
      if (agentRes) return agentRes;
      return jsonResponse({ error: "not found" }, 404);
    }

    // --- inbound backup heartbeat ping endpoints (/api/ping/:token{,/start,/fail}) ---
    if (path.startsWith("/api/ping/")) {
      if (isStatusDomainRequest(request, env) || isDemoDomainRequest(request, env)) {
        return jsonResponse({ error: "read-only public hostname" }, 403);
      }
      const pingRes = await handleHeartbeatPing(request, path, env);
      if (pingRes) return pingRes;
      return jsonResponse({ error: "not found" }, 404);
    }

    // --- runtime configuration APIs (monitors, settings, channels) ---
    if (path.startsWith("/api/")) {
      if (isStatusDomainRequest(request, env) || isDemoDomainRequest(request, env)) {
        return jsonResponse({ error: "read-only public hostname" }, 403);
      }
      const isMutating = request.method !== "GET" && request.method !== "HEAD";
      if (isMutating) {
        const preSession = await getSession(request, env).catch(() => null);
        if (preSession?.workspaceId && sharedPulseUsageBuffer.isBlocked(preSession.workspaceId)) {
          return jsonResponse(
            {
              error: "Workspace đã chạm 100% hạn mức tài nguyên. Bật x2 hạn mức hôm nay trong CyberSMA Portal để tiếp tục.",
              errorCode: "WORKSPACE_QUOTA_EXCEEDED",
            },
            429,
          );
        }
      }
      const startMs = Date.now();
      const apiRes = await handleConfigApi(request, path, env);
      if (apiRes) {
        const session = await getSession(request, env).catch(() => null);
        if (session?.workspaceId) {
          sharedPulseUsageBuffer.record(session.workspaceId, {
            requests: 1,
            cpuMs: Math.max(1, Date.now() - startMs),
            d1ReadRows: 1,
            d1WriteRows: request.method === "GET" || request.method === "HEAD" ? 0 : 2,
          });
          const flushPromise = sharedPulseUsageBuffer.maybeFlush(env);
          if (ctx?.waitUntil) ctx.waitUntil(flushPromise);
          else flushPromise.catch(() => {});
        }
        return apiRes;
      }
      return jsonResponse({ error: "not found" }, 404);
    }

    // --- data API (RBAC-filtered) ---
    if (path.startsWith("/data/")) {
      if (request.method === "OPTIONS") {
        return new Response(null, {
          status: 204,
          headers: {
            "access-control-allow-origin": "*",
            "access-control-allow-methods": "GET, OPTIONS",
            "access-control-allow-headers": "*",
          },
        });
      }
      const session = await getSession(request, env);
      const { effectiveSession: scopedSession, tenantSlug } = resolveEffectiveSession(request, session, env);
      const { workspaceId, statusDomainOnly, demoMode } = resolveRequestWorkspace(request, scopedSession, env);
      const effectiveSession = statusDomainOnly || demoMode ? null : scopedSession;

      const pinnedWs = (env.BYOC_WORKSPACE_ID || env.CYBERSMA_WORKSPACE_ID || "").trim();
      if (tenantSlug && !effectiveSession && !pinnedWs) {
        return jsonResponse({ error: "unauthorized" }, 401);
      }
      const isAnonGet = !effectiveSession && request.method === "GET";

      const cache = isAnonGet ? getEdgeCache() : null;
      const cacheKey = cache
        ? new Request(`https://pulse-public-cache.internal/${encodeURIComponent(workspaceId)}${path}`, {
            method: "GET",
          })
        : null;
      if (cache && cacheKey) {
        const hit = await cache.match(cacheKey);
        if (hit) {
          const cached = new Response(hit.body, hit);
          cached.headers.set("x-pulse-cache", "HIT");
          return cached;
        }
      }

      const access = await resolveWorkspaceAccess(env, workspaceId);
      if (!effectiveSession && !demoMode && !access.publicStatusPage && !access.publicDashboard) {
        return jsonResponse({ error: "unauthorized" }, 401);
      }
      const scope = scopeFor(effectiveSession, access);
      const publicCacheable = isAnonGet && scope === "public";
      const dataStartMs = Date.now();
      const rawRes = await serveData(path, env, workspaceId, scope, publicCacheable);
      let res = rawRes;
      if (demoMode && rawRes && rawRes.status === 200 && /^\/data\/(summary|incidents)\.json$|^\/data\/history\/.+\.json$/.test(path)) {
        try {
          const payload = await rawRes.clone().json() as Record<string, unknown>;
          const rebased = rebaseDemoPayloadTimestamps(payload, Date.now());
          const headers = new Headers(rawRes.headers);
          headers.set("Content-Type", "application/json; charset=utf-8");
          headers.set("Cache-Control", "public, max-age=30");
          res = new Response(JSON.stringify(rebased), { status: 200, headers });
        } catch {
          res = rawRes;
        }
      }
      if (res) {
        if (!demoMode) {
          sharedPulseUsageBuffer.record(workspaceId, {
            requests: 1,
            cpuMs: Math.max(1, Date.now() - dataStartMs),
            d1ReadRows: 1,
            d1WriteRows: 0,
          });
          const flushPromise = sharedPulseUsageBuffer.maybeFlush(env);
          if (ctx?.waitUntil) ctx.waitUntil(flushPromise);
          else flushPromise.catch(() => {});
        }
        if (cache && cacheKey && publicCacheable && res.status === 200) {
          const out = new Response(res.body, res);
          out.headers.set("x-pulse-cache", "MISS");
          const putPromise = cache.put(cacheKey, out.clone());
          if (ctx?.waitUntil) ctx.waitUntil(putPromise);
          else await putPromise;
          return out;
        }
        return res;
      }
      return jsonResponse({ error: "not found" }, 404);
    }

    // Everything else → static dashboard (SPA fallback from assets config).
    return env.ASSETS.fetch(request);
  },
};
