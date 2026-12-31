import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:sockets", () => ({
  connect: vi.fn(),
}));

import type { Env } from "../src/env.js";
import { handleHeartbeatPing } from "../src/heartbeat-api.js";
import { runChecksBatch } from "../src/probe-runner.js";
import {
  deleteMonitor,
  ensureMonitorHeartbeatToken,
  getWorkspaceHeartbeatTokenMap,
  lookupHeartbeatToken,
  upsertMonitor,
} from "../src/runtime-config.js";
import { validateSiteConfig } from "../src/validation.js";

function createHeartbeatD1() {
  const monitors = new Map<string, Record<string, unknown>>();
  const tokens = new Map<string, Record<string, unknown>>();
  const kv = new Map<string, string>();

  function exec(sql: string, bindings: unknown[]) {
    const q = sql.replace(/\s+/g, " ").trim();

    if (q.startsWith("CREATE TABLE") || q.startsWith("CREATE INDEX") || q.startsWith("CREATE UNIQUE INDEX")) {
      return { results: [], success: true, meta: { changes: 0 } };
    }
    if (q.startsWith("INSERT INTO pulse_heartbeat_tokens")) {
      const [token_hash, workspace_id, monitor_id, token_enc, created_at, updated_at] = bindings;
      tokens.set(String(token_hash), {
        token_hash,
        workspace_id,
        monitor_id,
        token_enc,
        created_at,
        updated_at,
      });
      return { results: [], success: true, meta: { changes: 1 } };
    }
    if (q.startsWith("SELECT token_enc FROM pulse_heartbeat_tokens")) {
      const ws = String(bindings[0]);
      const mid = String(bindings[1]);
      const found = [...tokens.values()].find((r) => r.workspace_id === ws && r.monitor_id === mid);
      return { results: found ? [{ token_enc: found.token_enc }] : [] };
    }
    if (q.startsWith("SELECT monitor_id, token_enc FROM pulse_heartbeat_tokens")) {
      const ws = String(bindings[0]);
      return {
        results: [...tokens.values()]
          .filter((r) => r.workspace_id === ws)
          .map((r) => ({ monitor_id: r.monitor_id, token_enc: r.token_enc })),
      };
    }
    if (q.startsWith("SELECT workspace_id, monitor_id FROM pulse_heartbeat_tokens")) {
      const found = tokens.get(String(bindings[0]));
      return {
        results: found ? [{ workspace_id: found.workspace_id, monitor_id: found.monitor_id }] : [],
      };
    }
    if (q.startsWith("DELETE FROM pulse_heartbeat_tokens")) {
      const ws = String(bindings[0]);
      const mid = String(bindings[1]);
      let changes = 0;
      for (const [k, v] of tokens.entries()) {
        if (v.workspace_id === ws && v.monitor_id === mid) {
          tokens.delete(k);
          changes += 1;
        }
      }
      return { results: [], success: true, meta: { changes } };
    }
    if (q.startsWith("INSERT INTO pulse_monitor_configs")) {
      const [workspace_id, deployment_id, monitor_id, config_json, created_at, updated_at] = bindings;
      monitors.set(`${workspace_id}:${monitor_id}`, {
        workspace_id,
        deployment_id,
        monitor_id,
        config_json,
        enabled: 1,
        created_at,
        updated_at,
      });
      return { results: [], success: true, meta: { changes: 1 } };
    }
    if (q.startsWith("SELECT") && q.includes("FROM pulse_monitor_configs") && q.includes("monitor_id = ?")) {
      const row = monitors.get(`${bindings[0]}:${bindings[1]}`);
      return { results: row ? [row] : [] };
    }
    if (q.startsWith("SELECT") && q.includes("FROM pulse_monitor_configs")) {
      const ws = String(bindings[0]);
      return { results: [...monitors.values()].filter((r) => r.workspace_id === ws) };
    }
    if (q.startsWith("DELETE FROM pulse_monitor_configs")) {
      const deleted = monitors.delete(`${bindings[0]}:${bindings[1]}`);
      return { results: [], success: true, meta: { changes: deleted ? 1 : 0 } };
    }
    if (q.startsWith("SELECT") && q.includes("FROM pulse_workspace_settings")) {
      return { results: [] };
    }
    if (q.startsWith("SELECT") && q.includes("FROM pulse_notification_channels")) {
      return { results: [] };
    }
    if (q.startsWith("SELECT k, v FROM kv WHERE k IN")) {
      const results = bindings
        .map((k) => String(k))
        .filter((k) => kv.has(k))
        .map((k) => ({ k, v: kv.get(k)! }));
      return { results };
    }
    if (q.startsWith("INSERT INTO kv")) {
      kv.set(String(bindings[0]), String(bindings[1]));
      return { results: [], success: true, meta: { changes: 1 } };
    }
    if (q.startsWith("DELETE FROM kv")) {
      kv.delete(String(bindings[0]));
      return { results: [], success: true, meta: { changes: 1 } };
    }
    return { results: [], success: true, meta: { changes: 0 } };
  }

  const db = {
    prepare(sql: string) {
      let args: unknown[] = [];
      const stmt = {
        bind(...values: unknown[]) {
          args = values;
          return stmt;
        },
        async first() {
          const r = exec(sql, args);
          return r.results[0] ?? null;
        },
        async all() {
          return exec(sql, args);
        },
        async run() {
          return exec(sql, args);
        },
      };
      return stmt;
    },
    async batch(stmts: Array<{ all: () => Promise<unknown> }>) {
      const out = [];
      for (const s of stmts) out.push(await s.all());
      return out;
    },
  } as unknown as D1Database;

  return { db, kv, tokens, monitors };
}

function makeEnv(db: D1Database, extra: Partial<Env> = {}): Env {
  return {
    DB: db,
    ASSETS: { fetch: async () => new Response("ok") },
    PULSE_CONFIG_ENCRYPTION_KEY: "test-heartbeat-secret-key",
    ...extra,
  } as Env;
}

describe("Backup Heartbeat", () => {
  it("validates heartbeat configs with defaults and optional minBytes", () => {
    const res = validateSiteConfig({
      name: "Synology Nightly Backup",
      type: "heartbeat",
      heartbeat: { expectedIntervalSec: 3600, gracePeriodSec: 300, minBytes: 1024 },
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.type).toBe("heartbeat");
    expect(res.value.url).toBe("heartbeat://synology-nightly-backup");
    expect(res.value.heartbeat?.expectedIntervalSec).toBe(3600);
    expect(res.value.heartbeat?.gracePeriodSec).toBe(300);
    expect(res.value.heartbeat?.minBytes).toBe(1024);
  });

  it("creates opaque token, handles start/ping/fail/minBytes, and detects overdue heartbeats", async () => {
    const { db, kv } = createHeartbeatD1();
    const env = makeEnv(db);
    const encKey = env.PULSE_CONFIG_ENCRYPTION_KEY!;

    await upsertMonitor(
      db,
      {
        workspaceId: "ws-hb",
        deploymentId: "dep-1",
        monitorId: "nightly-db",
        config: {
          name: "Nightly DB Backup",
          url: "heartbeat://nightly-db",
          type: "heartbeat",
          public: false,
          heartbeat: {
            expectedIntervalSec: 3600,
            gracePeriodSec: 300,
            minBytes: 10_000,
          },
        },
      },
      encKey,
    );

    const tokenMap = await getWorkspaceHeartbeatTokenMap(db, "ws-hb", encKey);
    const token = tokenMap.get("nightly-db")!;
    expect(token).toMatch(/^phb_[A-Za-z0-9]{20}$/);

    // Same token returned when ensured again.
    expect(await ensureMonitorHeartbeatToken(db, "ws-hb", "nightly-db", encKey)).toBe(token);
    expect(await lookupHeartbeatToken(db, token)).toEqual({
      workspaceId: "ws-hb",
      monitorId: "nightly-db",
    });

    // 1. /start
    const startRes = await handleHeartbeatPing(
      new Request(`https://pulse.example.com/api/ping/${token}/start`, { method: "POST" }),
      `/api/ping/${token}/start`,
      env,
    );
    expect(startRes?.status).toBe(200);

    // 2. Success ping with size below minBytes -> degraded
    const lowRes = await handleHeartbeatPing(
      new Request(`https://pulse.example.com/api/ping/${token}?bytes=500&msg=tiny`, { method: "POST" }),
      `/api/ping/${token}`,
      env,
    );
    const lowJson = (await lowRes!.json()) as { status: string };
    expect(lowJson.status).toBe("degraded");

    // 3. Success ping with healthy size -> up
    const okRes = await handleHeartbeatPing(
      new Request(`https://pulse.example.com/api/ping/${token}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ bytes: 50_000, durationMs: 4200, msg: "OK" }),
      }),
      `/api/ping/${token}`,
      env,
    );
    const okJson = (await okRes!.json()) as { status: string; nextDueAt: string };
    expect(okJson.status).toBe("up");
    expect(okJson.nextDueAt).toBeTruthy();

    // 4. Overdue watchdog marks monitor down when past interval + grace
    const futureMs = Date.now() + 2 * 3600 * 1000;
    const batchRes = await runChecksBatch(env, futureMs, "ws-hb");
    expect(batchRes.sitesChecked).toBe(1);
    const summary = JSON.parse(kv.get("ws-hb:blob:summary")!) as {
      sites: Array<{ id: string; status: string; error?: string }>;
    };
    const site = summary.sites.find((s) => s.id === "nightly-db")!;
    expect(site.status).toBe("down");
    expect(site.error).toContain("Missed backup heartbeat");

    // 5. Explicit /fail
    const failRes = await handleHeartbeatPing(
      new Request(`https://pulse.example.com/api/ping/${token}/fail`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ error: "Disk full" }),
      }),
      `/api/ping/${token}/fail`,
      env,
    );
    const failJson = (await failRes!.json()) as { status: string };
    expect(failJson.status).toBe("down");

    // 6. Delete monitor removes token
    await deleteMonitor(db, "ws-hb", "nightly-db");
    expect(await lookupHeartbeatToken(db, token)).toBeNull();
  });

  it("enforces BYOC_WORKSPACE_ID isolation on heartbeat ping", async () => {
    const { db } = createHeartbeatD1();
    const env = makeEnv(db, { BYOC_WORKSPACE_ID: "ws-other" });
    const token = await ensureMonitorHeartbeatToken(
      db,
      "ws-hb",
      "nightly-db",
      env.PULSE_CONFIG_ENCRYPTION_KEY!,
    );
    const res = await handleHeartbeatPing(
      new Request(`https://pulse.example.com/api/ping/${token}`, { method: "GET" }),
      `/api/ping/${token}`,
      env,
    );
    expect(res?.status).toBe(404);
  });
});
