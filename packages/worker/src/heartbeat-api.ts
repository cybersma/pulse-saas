/**
 * Inbound Backup Heartbeat (Dead Man's Switch) ping endpoints.
 *
 *   GET|POST /api/ping/:token        Report backup success (optional bytes/durationMs/msg)
 *   GET|POST /api/ping/:token/start  Report backup start (measures run duration)
 *   GET|POST /api/ping/:token/fail   Report immediate backup failure
 */

import type { Env } from "./env.js";
import { recordHeartbeatPing } from "./probe-runner.js";
import { lookupHeartbeatToken } from "./runtime-config.js";

const PING_PATH_RE = /^\/api\/ping\/([A-Za-z0-9_-]{8,80})(?:\/(start|fail))?$/;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function parseNonNegNumber(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const n = typeof raw === "number" ? raw : Number(String(raw).trim());
  if (!Number.isFinite(n) || n < 0) return undefined;
  return Math.round(n);
}

async function parsePingMetadata(request: Request, url: URL): Promise<{
  bytes?: number;
  durationMs?: number;
  message?: string;
}> {
  let bytes = parseNonNegNumber(url.searchParams.get("bytes") ?? url.searchParams.get("sizeBytes"));
  let durationMs = parseNonNegNumber(url.searchParams.get("durationMs"));
  let message = (
    url.searchParams.get("msg") ??
    url.searchParams.get("message") ??
    url.searchParams.get("error") ??
    ""
  ).trim();

  if (request.method === "POST") {
    const contentType = (request.headers.get("content-type") || "").toLowerCase();
    try {
      const text = (await request.text()).slice(0, 4096).trim();
      if (text) {
        if (contentType.includes("application/json") || text.startsWith("{")) {
          const parsed = JSON.parse(text) as Record<string, unknown>;
          const bodyBytes = parseNonNegNumber(parsed.bytes ?? parsed.sizeBytes ?? parsed.size);
          const bodyDur = parseNonNegNumber(parsed.durationMs ?? parsed.duration);
          if (bodyBytes !== undefined) bytes = bodyBytes;
          if (bodyDur !== undefined) durationMs = bodyDur;
          const bodyMsg =
            typeof parsed.message === "string"
              ? parsed.message
              : typeof parsed.msg === "string"
                ? parsed.msg
                : typeof parsed.error === "string"
                  ? parsed.error
                  : "";
          if (bodyMsg.trim()) message = bodyMsg.trim();
        } else if (!message) {
          message = text;
        }
      }
    } catch {
      // Ignore malformed optional metadata body; still accept the heartbeat signal.
    }
  }

  return {
    ...(bytes !== undefined ? { bytes } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(message ? { message: message.slice(0, 240) } : {}),
  };
}

/** Handle `/api/ping/:token{,/start,/fail}`. Returns null if unmatched. */
export async function handleHeartbeatPing(
  request: Request,
  path: string,
  env: Env,
): Promise<Response | null> {
  const match = PING_PATH_RE.exec(path);
  if (!match) return null;

  if (request.method !== "GET" && request.method !== "POST") {
    return json({ error: "Method not allowed" }, 405);
  }

  const rawToken = match[1]!;
  const action = (match[2] === "start" || match[2] === "fail" ? match[2] : "ping") as
    | "ping"
    | "start"
    | "fail";

  const found = await lookupHeartbeatToken(env.DB, rawToken);
  if (!found) {
    return json({ error: "Heartbeat endpoint not found" }, 404);
  }

  const pinnedWs = (env.BYOC_WORKSPACE_ID || "").trim();
  if (pinnedWs && found.workspaceId !== pinnedWs) {
    return json({ error: "Heartbeat endpoint not found" }, 404);
  }

  const meta = await parsePingMetadata(request, new URL(request.url));
  const result = await recordHeartbeatPing(env, found.workspaceId, found.monitorId, {
    action,
    ...meta,
  });
  if (!result) {
    return json({ error: "Heartbeat monitor not found" }, 404);
  }

  return json(result);
}
