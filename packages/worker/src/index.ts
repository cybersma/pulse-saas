/**
 * CyberSMA Pulse Worker entry point.
 *
 *   queue(): consumes monitor-check jobs — probes each site, appends raw points to
 *     D1, refreshes the slow SSL/domain probes infrequently, reconciles
 *     incidents, and precomputes the dashboard blobs (summary/history/incidents)
 *     into the kv table.
 *
 *   fetch(): serves /api/* config & health endpoints, /data/*.json from the
 *     precomputed blobs, /auth/* sessions, and everything else from the static
 *     dashboard assets (SPA fallback handled by assets config).
 */

import type { Incident, Summary } from "@blip/shared";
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
import { runChecksForWorkspace } from "./probe-runner.js";
import {
  configEncryptionKey,
  getWorkspaceSettings,
  loadWorkspaceRuntimes,
} from "./runtime-config.js";
import { getKv } from "./store.js";

async function runChecks(env: Env, now: number): Promise<void> {
  const allowLegacyConfig = String(env.PULSE_ALLOW_LEGACY_CONFIG || "").toLowerCase() === "true";
  const runtimes = await loadWorkspaceRuntimes(env.DB, allowLegacyConfig, configEncryptionKey(env));
  for (const runtime of runtimes) {
    await runChecksForWorkspace(env, runtime, now);
  }
}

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
    const raw = await getKv<unknown>(db, workspaceId, `blob:history:${id}`);
    if (raw) return jsonResponse(raw);
    return jsonResponse({ id, points: [], daily: [] });
  }

  if (path === "/data/permissions.json") {
    return jsonResponse({ error: "not found" }, 404);
  }

  return null;
}

export default {
  async queue(
    batch: MessageBatch<{ type?: string; scheduledAt?: string; source?: string }>,
    env: Env,
  ): Promise<void> {
    for (const message of batch.messages) {
      if (message.body?.type !== "pulse.monitor-check") {
        message.ack();
        continue;
      }
      try {
        await runChecks(env, Date.now());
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
      const expected = env.PORTAL_SERVICE_TOKEN || env.PLATFORM_SSO_SERVICE_TOKEN;
      if (!expected || request.headers.get("x-portal-service-token") !== expected) {
        return jsonResponse({ error: "Portal service is not authenticated" }, 401);
      }
      return healthResponse();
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
