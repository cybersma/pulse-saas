/**
 * Authenticated runtime configuration APIs for CyberSMA Pulse.
 *
 *   /api/monitors          GET, POST
 *   /api/monitors/test     POST
 *   /api/monitors/:id      GET, PUT, PATCH, DELETE
 *   /api/monitors/:id/check POST
 *   /api/settings          GET, PUT
 *   /api/channels          GET, POST
 *   /api/channels/:id      PUT, DELETE
 *   /api/channels/:id/test POST
 */

import type { MonitorListResponse, MonitorTestResult, SiteConfig } from "@blip/shared";
import { canManageConfig, getSession, scopeFor, siteVisible, type Session } from "./auth.js";
import { CONFIG } from "./config.js";
import type { Env } from "./env.js";
import { sendChannel, type NotifyEvent } from "./notify.js";
import { probeSiteOnce, rebuildWorkspaceSummary, runSingleMonitorCheck } from "./probe-runner.js";
import { isWorkspaceUnlimitedSaasLimits } from "./usage-reporter.js";
import {
  configEncryptionKey,
  deleteMonitor,
  deleteWorkspaceChannel,
  getResolvedChannelById,
  getWorkspaceChannelSecrets,
  getWorkspaceHeartbeatTokenMap,
  getWorkspaceMonitor,
  getWorkspaceSettings,
  listWorkspaceChannels,
  listWorkspaceMonitors,
  normalizeSite,
  sanitizeMonitorForClient,
  saveWorkspaceSettings,
  upsertMonitor,
  upsertWorkspaceChannel,
  workspaceMonitorLimit,
} from "./runtime-config.js";
import { iso } from "./time.js";
import {
  extractRequestedChannelId,
  uniqueSlug,
  validateChannelInput,
  validateSiteConfig,
  validateWorkspaceSettings,
} from "./validation.js";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

async function readJsonBody(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

function sessionWorkspaceId(session: Session): string {
  return session.workspaceId?.trim() || "legacy";
}

function sessionDeploymentId(session: Session): string {
  return session.deploymentId?.trim() || "local";
}

function requireAdmin(session: Session | null): Response | null {
  if (!session) return json({ error: "Authentication required" }, 401);
  if (!canManageConfig(session)) {
    return json({ error: "Admin permissions are required to modify Pulse configuration" }, 403);
  }
  return null;
}

/** Handle `/api/monitors*`, `/api/settings`, and `/api/channels*`. Returns null if unmatched. */
export async function handleConfigApi(request: Request, path: string, env: Env): Promise<Response | null> {
  // -------------------------------------------------------------------------
  // /api/monitors
  // -------------------------------------------------------------------------
  if (path === "/api/monitors") {
    const session = await getSession(request, env);
    if (!session) return json({ error: "Authentication required" }, 401);
    const workspaceId = sessionWorkspaceId(session);

    if (request.method === "GET") {
      const allMonitors = await listWorkspaceMonitors(env.DB, workspaceId);
      const scope = scopeFor(session, CONFIG.access);
      const visible =
        scope === "all"
          ? allMonitors
          : allMonitors.filter((m) =>
              siteVisible(scope, {
                id: m.id,
                group: m.config.group,
                public: m.config.public ?? true,
              }),
            );
      const isAdmin = canManageConfig(session);
      const tokenMap = isAdmin
        ? await getWorkspaceHeartbeatTokenMap(env.DB, workspaceId, configEncryptionKey(env))
        : new Map<string, string>();
      const safeMonitors = visible.map((m) =>
        sanitizeMonitorForClient(m, isAdmin ? tokenMap.get(m.id) : undefined),
      );
      const unlimited = await isWorkspaceUnlimitedSaasLimits(env, workspaceId);
      const body: MonitorListResponse = {
        workspaceId,
        ...(session.workspaceSlug ? { workspaceSlug: session.workspaceSlug } : {}),
        quota: {
          used: allMonitors.length,
          limit: unlimited ? null : workspaceMonitorLimit(env),
        },
        monitors: safeMonitors,
      };
      return json(body);
    }

    if (request.method === "POST") {
      const denied = requireAdmin(session);
      if (denied) return denied;

      const rawBody = await readJsonBody(request);
      if (!rawBody || typeof rawBody !== "object") {
        return json({ error: "Invalid JSON request body" }, 400);
      }
      const obj = rawBody as { monitorId?: string; config?: unknown };
      const rawConfig = obj.config ?? rawBody;
      const validated = validateSiteConfig(rawConfig);
      if (!validated.ok) return json({ error: validated.error }, 400);

      const existing = await listWorkspaceMonitors(env.DB, workspaceId);
      const existingIds = new Set(existing.map((m) => m.id));
      const requestedId =
        typeof obj.monitorId === "string" && obj.monitorId.trim()
          ? obj.monitorId.trim()
          : validated.value.id;

      const isUpdate = requestedId ? existingIds.has(requestedId) : false;
      const unlimited = await isWorkspaceUnlimitedSaasLimits(env, workspaceId);
      const limit = unlimited ? null : workspaceMonitorLimit(env);
      if (!isUpdate && limit !== null && existing.length >= limit) {
        return json(
          { error: `Monitor limit reached (${existing.length}/${limit}). Delete an unused monitor or upgrade your plan.` },
          403,
        );
      }

      const monitorId = isUpdate
        ? requestedId!
        : uniqueSlug(validated.value.name, existingIds, requestedId);

      const encKey = configEncryptionKey(env);
      const monitor = await upsertMonitor(
        env.DB,
        {
          workspaceId,
          deploymentId: sessionDeploymentId(session),
          monitorId,
          config: validated.value,
        },
        encKey,
      );

      // Immediately probe (when active) or rebuild summary so the UI updates right away.
      let checkResult: MonitorTestResult | null = null;
      if (!monitor.config.paused && monitor.config.type !== "heartbeat") {
        try {
          checkResult = await runSingleMonitorCheck(env, workspaceId, monitorId);
        } catch {
          await rebuildWorkspaceSummary(env, workspaceId);
        }
      } else {
        await rebuildWorkspaceSummary(env, workspaceId);
      }

      const tokenMap = monitor.config.type === "heartbeat"
        ? await getWorkspaceHeartbeatTokenMap(env.DB, workspaceId, encKey)
        : new Map<string, string>();

      return json(
        {
          ok: true,
          workspaceId,
          monitorId,
          monitor: sanitizeMonitorForClient(monitor, tokenMap.get(monitorId)),
          ...(checkResult ? { checkResult } : {}),
        },
        201,
      );
    }

    return json({ error: "Method not allowed" }, 405);
  }

  // -------------------------------------------------------------------------
  // /api/monitors/test
  // -------------------------------------------------------------------------
  if (path === "/api/monitors/test") {
    if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
    const session = await getSession(request, env);
    const denied = requireAdmin(session);
    if (denied) return denied;

    const rawBody = await readJsonBody(request);
    if (!rawBody || typeof rawBody !== "object") {
      return json({ error: "Invalid JSON request body" }, 400);
    }
    const rawConfig = (rawBody as { config?: unknown }).config ?? rawBody;
    const validated = validateSiteConfig(rawConfig);
    if (!validated.ok) return json({ error: validated.error }, 400);

    if (validated.value.type === "heartbeat") {
      const res: MonitorTestResult = {
        ok: true,
        status: "up",
        responseTime: null,
        error: "Backup Heartbeat monitors are passive — save the monitor to get your ping URL and test it with curl or PowerShell.",
        checkedAt: iso(Date.now()),
      };
      return json(res);
    }

    if (validated.value.runner === "agent") {
      const res: MonitorTestResult = {
        ok: false,
        status: "up",
        responseTime: null,
        error: "Local Agent monitors cannot be tested from Cloudflare Edge — save the monitor and your Local Agent will probe it automatically.",
        checkedAt: iso(Date.now()),
      };
      return json(res);
    }

    const workspaceId = sessionWorkspaceId(session!);
    const settings = await getWorkspaceSettings(env.DB, workspaceId);
    const defaults = { ...CONFIG.defaults, ...settings.defaults };
    const site = normalizeSite(validated.value, "test-probe", defaults);
    const outcome = await probeSiteOnce(site, defaults, env);
    const res: MonitorTestResult = {
      ok: outcome.result.status !== "down",
      status: outcome.result.status,
      responseTime: outcome.result.responseTime,
      ...(outcome.result.httpStatus !== undefined ? { httpStatus: outcome.result.httpStatus } : {}),
      ...(outcome.result.error ? { error: outcome.result.error } : {}),
      checkedAt: iso(Date.now()),
    };
    return json(res);
  }

  // -------------------------------------------------------------------------
  // /api/monitors/:id/check
  // -------------------------------------------------------------------------
  const checkMatch = /^\/api\/monitors\/([^/]+)\/check$/.exec(path);
  if (checkMatch) {
    if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
    const session = await getSession(request, env);
    const denied = requireAdmin(session);
    if (denied) return denied;

    const workspaceId = sessionWorkspaceId(session!);
    const monitorId = decodeURIComponent(checkMatch[1]!);
    const checkResult = await runSingleMonitorCheck(env, workspaceId, monitorId);
    if (!checkResult) return json({ error: "Monitor not found" }, 404);
    return json(checkResult);
  }

  // -------------------------------------------------------------------------
  // /api/monitors/:id
  // -------------------------------------------------------------------------
  const monitorMatch = /^\/api\/monitors\/([^/]+)$/.exec(path);
  if (monitorMatch) {
    const session = await getSession(request, env);
    if (!session) return json({ error: "Authentication required" }, 401);
    const workspaceId = sessionWorkspaceId(session);
    const monitorId = decodeURIComponent(monitorMatch[1]!);

    if (request.method === "GET") {
      const monitor = await getWorkspaceMonitor(env.DB, workspaceId, monitorId);
      if (!monitor) return json({ error: "Monitor not found" }, 404);
      const scope = scopeFor(session, CONFIG.access);
      if (
        scope !== "all" &&
        !siteVisible(scope, {
          id: monitor.id,
          group: monitor.config.group,
          public: monitor.config.public ?? true,
        })
      ) {
        return json({ error: "Forbidden" }, 403);
      }
      const isAdmin = canManageConfig(session);
      const tokenMap =
        isAdmin && monitor.config.type === "heartbeat"
          ? await getWorkspaceHeartbeatTokenMap(env.DB, workspaceId, configEncryptionKey(env))
          : new Map<string, string>();
      return json({ monitor: sanitizeMonitorForClient(monitor, tokenMap.get(monitorId)) });
    }

    if (request.method === "PUT") {
      const denied = requireAdmin(session);
      if (denied) return denied;

      const existing = await getWorkspaceMonitor(env.DB, workspaceId, monitorId);
      if (!existing) return json({ error: "Monitor not found" }, 404);

      const rawBody = await readJsonBody(request);
      if (!rawBody || typeof rawBody !== "object") {
        return json({ error: "Invalid JSON request body" }, 400);
      }
      const rawConfig = (rawBody as { config?: unknown }).config ?? rawBody;
      const validated = validateSiteConfig(rawConfig);
      if (!validated.ok) return json({ error: validated.error }, 400);

      const encKey = configEncryptionKey(env);
      const monitor = await upsertMonitor(
        env.DB,
        {
          workspaceId,
          deploymentId: sessionDeploymentId(session),
          monitorId,
          config: { ...validated.value, id: monitorId },
        },
        encKey,
      );
      await rebuildWorkspaceSummary(env, workspaceId);
      const tokenMap = monitor.config.type === "heartbeat"
        ? await getWorkspaceHeartbeatTokenMap(env.DB, workspaceId, encKey)
        : new Map<string, string>();
      return json({ ok: true, monitor: sanitizeMonitorForClient(monitor, tokenMap.get(monitorId)) });
    }

    if (request.method === "PATCH") {
      const denied = requireAdmin(session);
      if (denied) return denied;

      const existing = await getWorkspaceMonitor(env.DB, workspaceId, monitorId);
      if (!existing) return json({ error: "Monitor not found" }, 404);

      const rawBody = await readJsonBody(request);
      if (!rawBody || typeof rawBody !== "object") {
        return json({ error: "Invalid JSON request body" }, 400);
      }
      const patch = rawBody as { paused?: boolean; public?: boolean };
      const nextConfig: SiteConfig = {
        ...existing.config,
        ...(typeof patch.paused === "boolean" ? { paused: patch.paused } : {}),
        ...(typeof patch.public === "boolean" ? { public: patch.public } : {}),
      };
      const encKey = configEncryptionKey(env);
      const monitor = await upsertMonitor(
        env.DB,
        {
          workspaceId,
          deploymentId: sessionDeploymentId(session),
          monitorId,
          config: nextConfig,
        },
        encKey,
      );
      await rebuildWorkspaceSummary(env, workspaceId);
      const tokenMap = monitor.config.type === "heartbeat"
        ? await getWorkspaceHeartbeatTokenMap(env.DB, workspaceId, encKey)
        : new Map<string, string>();
      return json({ ok: true, monitor: sanitizeMonitorForClient(monitor, tokenMap.get(monitorId)) });
    }

    if (request.method === "DELETE") {
      const denied = requireAdmin(session);
      if (denied) return denied;

      const deleted = await deleteMonitor(env.DB, workspaceId, monitorId);
      if (!deleted) return json({ error: "Monitor not found" }, 404);
      await rebuildWorkspaceSummary(env, workspaceId, { deletedMonitorId: monitorId });
      return json({ ok: true, id: monitorId });
    }

    return json({ error: "Method not allowed" }, 405);
  }

  // -------------------------------------------------------------------------
  // /api/settings
  // -------------------------------------------------------------------------
  if (path === "/api/settings") {
    const session = await getSession(request, env);
    if (!session) return json({ error: "Authentication required" }, 401);
    const workspaceId = sessionWorkspaceId(session);

    if (request.method === "GET") {
      const settings = await getWorkspaceSettings(env.DB, workspaceId);
      return json(settings);
    }

    if (request.method === "PUT") {
      const denied = requireAdmin(session);
      if (denied) return denied;

      const rawBody = await readJsonBody(request);
      const validated = validateWorkspaceSettings(rawBody);
      if (!validated.ok) return json({ error: validated.error }, 400);

      const saved = await saveWorkspaceSettings(env.DB, workspaceId, validated.value);
      await rebuildWorkspaceSummary(env, workspaceId);
      return json(saved);
    }

    return json({ error: "Method not allowed" }, 405);
  }

  // -------------------------------------------------------------------------
  // /api/channels
  // -------------------------------------------------------------------------
  if (path === "/api/channels") {
    const session = await getSession(request, env);
    const denied = requireAdmin(session);
    if (denied) return denied;

    const workspaceId = sessionWorkspaceId(session!);
    const encKey = configEncryptionKey(env);

    if (request.method === "GET") {
      const { records } = await listWorkspaceChannels(env.DB, workspaceId, encKey);
      return json({ channels: records });
    }

    if (request.method === "POST") {
      const rawBody = await readJsonBody(request);
      const validated = validateChannelInput(rawBody);
      if (!validated.ok) return json({ error: validated.error }, 400);

      const { records } = await listWorkspaceChannels(env.DB, workspaceId, encKey);
      const existingIds = new Set(records.map((c) => c.id));
      const channelId = uniqueSlug(validated.value.name, existingIds, extractRequestedChannelId(rawBody));

      const channel = await upsertWorkspaceChannel(env.DB, workspaceId, channelId, validated.value, encKey);
      return json({ ok: true, channel }, 201);
    }

    return json({ error: "Method not allowed" }, 405);
  }

  // -------------------------------------------------------------------------
  // /api/channels/:id/test
  // -------------------------------------------------------------------------
  const channelTestMatch = /^\/api\/channels\/([^/]+)\/test$/.exec(path);
  if (channelTestMatch) {
    if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
    const session = await getSession(request, env);
    const denied = requireAdmin(session);
    if (denied) return denied;

    const workspaceId = sessionWorkspaceId(session!);
    const channelId = decodeURIComponent(channelTestMatch[1]!);
    const resolved = await getResolvedChannelById(env.DB, workspaceId, channelId, configEncryptionKey(env));
    if (!resolved) return json({ error: "Channel not found or missing credentials" }, 404);

    const testEvent: NotifyEvent = {
      type: "up",
      siteId: "pulse-test",
      siteName: "CyberSMA Pulse Test Alert",
      url: "https://cybersma.org",
      status: "up",
      detail: "Test notification triggered from Pulse Settings",
      at: iso(Date.now()),
    };
    const result = await sendChannel(resolved, testEvent, env);
    if (!result.ok) return json({ ok: false, error: result.error ?? "Failed to send test alert" }, 502);
    return json({ ok: true });
  }

  // -------------------------------------------------------------------------
  // /api/channels/:id
  // -------------------------------------------------------------------------
  const channelMatch = /^\/api\/channels\/([^/]+)$/.exec(path);
  if (channelMatch) {
    const session = await getSession(request, env);
    const denied = requireAdmin(session);
    if (denied) return denied;

    const workspaceId = sessionWorkspaceId(session!);
    const channelId = decodeURIComponent(channelMatch[1]!);
    const encKey = configEncryptionKey(env);

    if (request.method === "PUT") {
      const existing = await getWorkspaceChannelSecrets(env.DB, workspaceId, channelId, encKey);
      if (!existing) return json({ error: "Channel not found" }, 404);

      const rawBody = await readJsonBody(request);
      const validated = validateChannelInput(rawBody, existing.secrets);
      if (!validated.ok) return json({ error: validated.error }, 400);

      const channel = await upsertWorkspaceChannel(env.DB, workspaceId, channelId, validated.value, encKey);
      return json({ ok: true, channel });
    }

    if (request.method === "DELETE") {
      const deleted = await deleteWorkspaceChannel(env.DB, workspaceId, channelId);
      if (!deleted) return json({ error: "Channel not found" }, 404);
      return json({ ok: true, id: channelId });
    }

    return json({ error: "Method not allowed" }, 405);
  }

  return null;
}
