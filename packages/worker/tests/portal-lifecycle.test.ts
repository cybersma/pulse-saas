import { describe, expect, it, vi } from "vitest";
vi.mock("cloudflare:sockets", () => ({ connect: () => { throw new Error("not available in vitest"); } }));
import worker from "../src/index";
import type { Env } from "../src/env";
import {
  destroyPulseWorkspaceData,
  exportPulseWorkspaceSnapshot,
  getPulseWorkspaceSummary,
  restorePulseWorkspaceSnapshot,
} from "../src/portal-lifecycle.js";

function createMockPulseDb() {
  const monitors: Array<Record<string, unknown>> = [];
  const settings: Array<Record<string, unknown>> = [];
  const channels: Array<Record<string, unknown>> = [];
  const kv = new Map<string, string>();
  const points: Array<{ workspace_id: string }> = [];

  const db = {
    monitors,
    settings,
    channels,
    kv,
    points,
    prepare(sql: string) {
      let args: unknown[] = [];
      return {
        bind(...values: unknown[]) {
          args = values;
          return this;
        },
        async all<T>() {
          const ws = String(args[0]);
          if (sql.includes("FROM pulse_monitor_configs")) {
            if (sql.includes("COUNT(*)")) {
              return { results: [{ count: monitors.filter((r) => r.workspace_id === ws).length }] as T[] };
            }
            return { results: monitors.filter((r) => r.workspace_id === ws) as T[] };
          }
          if (sql.includes("FROM kv WHERE k IN")) {
            const matched: Array<{ k: string; v: string }> = [];
            for (const key of args) {
              const k = String(key);
              const v = kv.get(k);
              if (v !== undefined) matched.push({ k, v });
            }
            return { results: matched as T[] };
          }
          if (sql.includes("FROM pulse_workspace_settings")) {
            return { results: settings.filter((r) => r.workspace_id === ws) as T[] };
          }
          if (sql.includes("FROM pulse_notification_channels")) {
            return { results: channels.filter((r) => r.workspace_id === ws) as T[] };
          }
          return { results: [] as T[] };
        },
        async run() {
          if (sql.startsWith("DELETE FROM points")) {
            const before = points.length;
            const kept = points.filter((p) => p.workspace_id !== args[0]);
            points.length = 0;
            points.push(...kept);
            return { meta: { changes: before - points.length } };
          }
          if (sql.startsWith("DELETE FROM kv")) {
            const prefix = String(args[0]).replace(/%$/, "");
            let changes = 0;
            for (const key of [...kv.keys()]) {
              if (key.startsWith(prefix)) {
                kv.delete(key);
                changes += 1;
              }
            }
            return { meta: { changes } };
          }
          if (sql.startsWith("DELETE FROM pulse_monitor_configs")) {
            const before = monitors.length;
            const kept = monitors.filter((r) => r.workspace_id !== args[0]);
            monitors.length = 0;
            monitors.push(...kept);
            return { meta: { changes: before - monitors.length } };
          }
          if (sql.startsWith("DELETE FROM pulse_workspace_settings")) {
            const before = settings.length;
            const kept = settings.filter((r) => r.workspace_id !== args[0]);
            settings.length = 0;
            settings.push(...kept);
            return { meta: { changes: before - settings.length } };
          }
          if (sql.startsWith("DELETE FROM pulse_notification_channels")) {
            const before = channels.length;
            const kept = channels.filter((r) => r.workspace_id !== args[0]);
            channels.length = 0;
            channels.push(...kept);
            return { meta: { changes: before - channels.length } };
          }
          if (sql.startsWith("INSERT INTO pulse_workspace_settings")) {
            settings.push({
              workspace_id: args[0],
              brand_json: args[1],
              defaults_json: args[2],
              groups_json: args[3],
              access_json: args[4],
              updated_at: args[5],
            });
            return { meta: { changes: 1 } };
          }
          if (sql.startsWith("INSERT INTO pulse_monitor_configs")) {
            monitors.push({
              workspace_id: args[0],
              deployment_id: args[1],
              monitor_id: args[2],
              config_json: args[3],
              enabled: args[4],
              created_at: args[5],
              updated_at: args[6],
            });
            return { meta: { changes: 1 } };
          }
          if (sql.startsWith("INSERT INTO pulse_notification_channels")) {
            channels.push({
              workspace_id: args[0],
              channel_id: args[1],
              type: args[2],
              name: args[3],
              config_json: args[4],
              secrets_enc: args[5],
              enabled: args[6],
              created_at: args[7],
              updated_at: args[8],
            });
            return { meta: { changes: 1 } };
          }
          return { meta: { changes: 0 } };
        },
      };
    },
  };
  return db;
}

describe("pulse portal snapshot/destroy/restore", () => {
  it("protects reserved workspaces from snapshot and destroy", async () => {
    const db = createMockPulseDb() as unknown as D1Database;
    await expect(exportPulseWorkspaceSnapshot(db, "legacy")).rejects.toThrow();
    await expect(destroyPulseWorkspaceData(db, "cybersma-demo")).rejects.toThrow();
    await expect(destroyPulseWorkspaceData(db, "cybersma-status")).rejects.toThrow();
  });

  it("snapshots, isolates destroy, and restores workspace data cleanly", async () => {
    const db = createMockPulseDb();
    db.monitors.push(
      { workspace_id: "ws-a", deployment_id: "dep-a", monitor_id: "m1", config_json: '{"url":"https://a.test"}', enabled: 1, created_at: "t", updated_at: "t" },
      { workspace_id: "ws-b", deployment_id: "dep-b", monitor_id: "m2", config_json: '{"url":"https://b.test"}', enabled: 1, created_at: "t", updated_at: "t" },
    );
    db.settings.push({ workspace_id: "ws-a", brand_json: '{"name":"A"}', defaults_json: "{}", groups_json: "[]", access_json: "{}", updated_at: "t" });
    db.channels.push({ workspace_id: "ws-a", channel_id: "c1", type: "webhook", name: "Hook", config_json: "{}", secrets_enc: "enc", enabled: 1, created_at: "t", updated_at: "t" });
    db.kv.set("ws-a:blob:summary", "{}");
    db.kv.set("ws-b:blob:summary", "{}");
    db.points.push({ workspace_id: "ws-a" }, { workspace_id: "ws-b" });

    const snap = await exportPulseWorkspaceSnapshot(db as unknown as D1Database, "ws-a");
    expect(snap.hasData).toBe(true);
    expect(snap.counts).toEqual({ monitors: 1, settings: 1, channels: 1 });
    expect(snap.checksum).toHaveLength(64);

    const destroyed = await destroyPulseWorkspaceData(db as unknown as D1Database, "ws-a");
    expect(destroyed.deletedRows).toBe(5);
    expect(db.monitors).toHaveLength(1);
    expect(db.monitors[0].workspace_id).toBe("ws-b");
    expect(db.kv.has("ws-a:blob:summary")).toBe(false);
    expect(db.kv.has("ws-b:blob:summary")).toBe(true);
    expect(db.points).toHaveLength(1);

    const restored = await restorePulseWorkspaceSnapshot(db as unknown as D1Database, "ws-a", snap.snapshot);
    expect(restored.restoredCounts).toEqual({ monitors: 1, settings: 1, channels: 1 });
    expect(db.monitors).toHaveLength(2);
    expect(db.settings).toHaveLength(1);
    expect(db.channels).toHaveLength(1);
  });

  it("summarizes live monitors and open incidents from kv blobs with config fallback", async () => {
    const db = createMockPulseDb();
    db.monitors.push(
      { workspace_id: "ws-live", deployment_id: "d1", monitor_id: "m1", config_json: "{}", enabled: 1, created_at: "t", updated_at: "t" },
      { workspace_id: "ws-live", deployment_id: "d1", monitor_id: "m2", config_json: "{}", enabled: 1, created_at: "t", updated_at: "t" },
    );

    // Fallback when blob:summary does not exist yet.
    const initial = await getPulseWorkspaceSummary(db as unknown as D1Database, "ws-live");
    expect(initial).toEqual({
      workspaceId: "ws-live",
      total: 2,
      up: 0,
      degraded: 0,
      down: 0,
      paused: 0,
      unknown: 2,
      openIncidents: 0,
      lastCheckedAt: null,
    });

    db.kv.set(
      "ws-live:blob:summary",
      JSON.stringify({
        generatedAt: "2026-12-25T05:00:00.000Z",
        totals: { sites: 2, up: 1, degraded: 0, down: 1, paused: 0, uptime: 0.5 },
        incidents: [],
      }),
    );
    db.kv.set(
      "ws-live:blob:incidents",
      JSON.stringify([
        { id: "i1", state: "open" },
        { id: "i2", state: "resolved" },
      ]),
    );
    const live = await getPulseWorkspaceSummary(db as unknown as D1Database, "ws-live");
    expect(live).toEqual({
      workspaceId: "ws-live",
      total: 2,
      up: 1,
      degraded: 0,
      down: 1,
      paused: 0,
      unknown: 0,
      openIncidents: 1,
      lastCheckedAt: Math.floor(Date.parse("2026-12-25T05:00:00.000Z") / 1000),
    });
  });

  it("exports scheduled handler and enforces BYOC_WORKSPACE_ID on portal snapshot/restore/destroy", async () => {
    expect(typeof worker.scheduled).toBe("function");
    const db = createMockPulseDb();
    db.monitors.push({
      workspace_id: "ws-byoc",
      deployment_id: "d1",
      monitor_id: "m1",
      config_json: '{"url":"https://byoc.test"}',
      enabled: 1,
      created_at: "t",
      updated_at: "t",
    });
    const env = {
      DB: db as unknown as D1Database,
      ASSETS: { fetch: async () => new Response("ok") } as unknown as Fetcher,
      PORTAL_SERVICE_TOKEN: "tok-byoc",
      BYOC_WORKSPACE_ID: "ws-byoc",
    } as Env;
    const headers = { "content-type": "application/json", "x-portal-service-token": "tok-byoc" };

    const mismatch = await worker.fetch(
      new Request("https://pulse.test/api/integrations/portal/snapshot", {
        method: "POST",
        headers,
        body: JSON.stringify({ workspaceId: "ws-other" }),
      }),
      env,
    );
    expect(mismatch.status).toBe(403);

    const matched = await worker.fetch(
      new Request("https://pulse.test/api/integrations/portal/snapshot", {
        method: "POST",
        headers,
        body: JSON.stringify({ workspaceId: "ws-byoc" }),
      }),
      env,
    );
    expect(matched.status).toBe(200);
    const body = (await matched.json()) as { hasData: boolean };
    expect(body.hasData).toBe(true);
  });
});
