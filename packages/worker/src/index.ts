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

import type { Incident, SiteHistory, Summary } from "@blip/shared";
import { handleConfigApi } from "./api.js";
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
} from "./auth.js";
import { CONFIG } from "./config.js";
import type { Env } from "./env.js";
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

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "access-control-allow-origin": "*",
    },
  });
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
): Promise<Response | null> {
  const db = env.DB;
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
      return jsonResponse(empty);
    }
    return jsonResponse(filterSummary(summary, scope));
  }

  if (path === "/data/incidents.json") {
    const incidents = (await getKv<Incident[]>(db, workspaceId, "blob:incidents")) ?? [];
    if (!summary) return jsonResponse(scope === "all" ? incidents : []);
    return jsonResponse(filterIncidents(incidents, summary, scope));
  }

  const historyMatch = /^\/data\/history\/([^/]+)\.json$/.exec(path);
  if (historyMatch) {
    const id = decodeURIComponent(historyMatch[1]!);
    if (summary && !historyAllowed(id, summary, scope)) {
      return jsonResponse({ error: "forbidden" }, 403);
    }
    // Prefer unified single-row monitor blob; fall back to legacy `blob:history:<id>`.
    const unified = await getKv<MonitorDataBlob>(db, workspaceId, monitorBlobKey(id));
    if (unified?.history) return jsonResponse(unified.history);
    const legacy = await getKv<SiteHistory>(db, workspaceId, `blob:history:${id}`);
    if (legacy) return jsonResponse(legacy);
    return jsonResponse({ id, points: [], daily: [] });
  }

  if (path === "/data/permissions.json") {
    return jsonResponse({ error: "not found" }, 404);
  }

  return null;
}

export default {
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

  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    // --- auth endpoints ---
    if (path === "/auth/me") {
      const session = await getSession(request, env);
      const workspaceId = session?.workspaceId || env.CYBERSMA_WORKSPACE_ID || "legacy";
      const access = await resolveWorkspaceAccess(env, workspaceId);
      return jsonAuth(meBody(session, access.publicStatusPage, access.publicDashboard));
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

    // --- runtime configuration APIs (monitors, settings, channels) ---
    if (path.startsWith("/api/")) {
      const apiRes = await handleConfigApi(request, path, env);
      if (apiRes) return apiRes;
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
      const workspaceId = session?.workspaceId || env.CYBERSMA_WORKSPACE_ID || "legacy";
      const access = await resolveWorkspaceAccess(env, workspaceId);
      if (!session && !access.publicStatusPage && !access.publicDashboard) {
        return jsonResponse({ error: "unauthorized" }, 401);
      }
      const scope = scopeFor(session, access);
      const res = await serveData(path, env, workspaceId, scope);
      if (res) return res;
      return jsonResponse({ error: "not found" }, 404);
    }

    // Everything else → static dashboard (SPA fallback from assets config).
    return env.ASSETS.fetch(request);
  },
};
