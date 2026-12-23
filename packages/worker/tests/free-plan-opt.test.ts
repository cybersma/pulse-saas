import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:sockets", () => ({
  connect: vi.fn(),
}));

import { applyCheck, emptyRollup, metricsFromRollup } from "../src/incremental.js";
import { monitorBlobKey, runChecksBatch, type MonitorDataBlob } from "../src/probe-runner.js";
import type { Env } from "../src/env.js";

/** Instrumented in-memory D1 mock that counts D1 invocations (batch = 1 query) and rows written. */
function createInstrumentedD1() {
  const monitors = new Map<string, Record<string, unknown>>();
  const kv = new Map<string, string>();
  let d1QueryCount = 0;
  let kvRowsWritten = 0;
  let pointsRowsWritten = 0;

  function execStatement(sql: string, bindings: unknown[], countAsTopLevelQuery: boolean) {
    if (countAsTopLevelQuery) d1QueryCount += 1;
    const q = sql.replace(/\s+/g, " ").trim();

    if (q.startsWith("SELECT DISTINCT workspace_id FROM pulse_monitor_configs")) {
      const ids = [
        ...new Set([...monitors.values()].filter((r) => r.enabled === 1).map((r) => String(r.workspace_id))),
      ].sort();
      return { results: ids.map((workspace_id) => ({ workspace_id })) };
    }
    if (q.startsWith("SELECT") && q.includes("FROM pulse_monitor_configs")) {
      const ws = String(bindings[0]);
      const rows = [...monitors.values()].filter((r) => r.workspace_id === ws && r.enabled === 1);
      return { results: rows };
    }
    if (q.startsWith("SELECT") && q.includes("FROM pulse_workspace_settings")) {
      return { results: [] };
    }
    if (q.startsWith("SELECT") && q.includes("FROM pulse_notification_channels")) {
      return { results: [] };
    }
    if (q.startsWith("SELECT k, v FROM kv WHERE k IN")) {
      const out: Array<{ k: string; v: string }> = [];
      for (const k of bindings) {
        const key = String(k);
        const v = kv.get(key);
        if (v !== undefined) out.push({ k: key, v });
      }
      return { results: out };
    }
    if (q.startsWith("SELECT v FROM kv WHERE k = ?")) {
      const v = kv.get(String(bindings[0]));
      return { results: v !== undefined ? [{ v }] : [] };
    }
    if (q.startsWith("INSERT INTO kv")) {
      kv.set(String(bindings[0]), String(bindings[1]));
      kvRowsWritten += 1;
      return { results: [], success: true, meta: { changes: 1 } };
    }
    if (q.startsWith("INSERT INTO points")) {
      pointsRowsWritten += 1;
      return { results: [], success: true, meta: { changes: 1 } };
    }
    return { results: [], success: true, meta: { changes: 0 } };
  }

  function makeStatement(sql: string, bindings: unknown[] = []) {
    return {
      __sql: sql,
      __bindings: bindings,
      bind(...args: unknown[]) {
        return makeStatement(sql, args);
      },
      async all() {
        return execStatement(sql, bindings, true);
      },
      async first() {
        return execStatement(sql, bindings, true).results[0] ?? null;
      },
      async run() {
        return execStatement(sql, bindings, true);
      },
    };
  }

  return {
    db: {
      prepare: (sql: string) => makeStatement(sql),
      // A single db.batch() counts as ONE D1 query per Cloudflare D1 limits.
      batch: async (stmts: Array<{ __sql: string; __bindings: unknown[] }>) => {
        d1QueryCount += 1;
        return stmts.map((s) => execStatement(s.__sql, s.__bindings, false));
      },
    } as unknown as D1Database,
    monitors,
    kv,
    stats: () => ({ d1QueryCount, kvRowsWritten, pointsRowsWritten }),
    resetStats: () => {
      d1QueryCount = 0;
      kvRowsWritten = 0;
      pointsRowsWritten = 0;
    },
    seedMonitor(workspaceId: string, monitorId: string, url: string) {
      monitors.set(`${workspaceId}:${monitorId}`, {
        workspace_id: workspaceId,
        deployment_id: "dep-1",
        monitor_id: monitorId,
        config_json: JSON.stringify({ id: monitorId, name: monitorId, url, type: "http", public: true }),
        enabled: 1,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      });
    },
  };
}

function makeEnv(db: D1Database, extra: Partial<Env> = {}): Env {
  return {
    DB: db,
    ASSETS: { fetch: async () => new Response("ok") } as unknown as Fetcher,
    PULSE_SESSION_SECRET: "free-plan-test-secret",
    PULSE_MAX_MONITORS: "10",
    PULSE_MAX_HISTORY_POINTS: "288",
    PULSE_SUBREQUEST_BUDGET: "40",
    PULSE_MAX_RETRIES: "1",
    PULSE_WRITE_RAW_POINTS: "false",
    ...extra,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Free Plan D1 & subrequest optimizations", () => {
  it("compacts hourly buckets older than 7 days into daily buckets", () => {
    const dayMs = 24 * 60 * 60 * 1000;
    const hourMs = 60 * 60 * 1000;
    const base = Date.parse("2026-01-01T00:00:00Z");

    let rollup = emptyRollup();
    // Write 10 hours on Day 1 (more than 7 days before `now`)
    for (let h = 0; h < 10; h++) {
      rollup = applyCheck(rollup, "up", 100, base + h * hourMs);
    }
    expect(Object.keys(rollup.buckets)).toHaveLength(10);

    // Advance 10 days -> the 10 hourly buckets from Day 1 compact into 1 daily bucket!
    const now = base + 10 * dayMs;
    rollup = applyCheck(rollup, "up", 200, now);
    expect(Object.keys(rollup.buckets)).toHaveLength(2); // 1 compacted Day-1 bucket + 1 current hour bucket

    const metrics = metricsFromRollup(rollup, [], now);
    expect(metrics.uptime30d).toBe(1);
    expect(metrics.uptime24h).toBe(1);
    expect(metrics.avgResponse24h).toBe(200);
  });

  it("checks a 10-monitor workspace in <= 4 D1 queries and 12 KV rows written (0 raw points)", async () => {
    const mock = createInstrumentedD1();
    for (let i = 1; i <= 10; i++) {
      mock.seedMonitor("ws-1", `site-${i}`, `https://site-${i}.example.com`);
    }

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("ok", { status: 200 })),
    );

    const env = makeEnv(mock.db);
    const res = await runChecksBatch(env, Date.parse("2026-06-01T12:00:00Z"), "ws-1");

    expect(res.workspacesChecked).toEqual(["ws-1"]);
    expect(res.sitesChecked).toBe(10);

    const { d1QueryCount, kvRowsWritten, pointsRowsWritten } = mock.stats();
    // 1 runtime batch + 1 KV batch read + 1 KV batch write = 3 D1 queries!
    expect(d1QueryCount).toBeLessThanOrEqual(4);
    // 10 unified monitor:<id> rows + blob:summary + state = 12 rows written!
    expect(kvRowsWritten).toBe(12);
    expect(pointsRowsWritten).toBe(0);

    // Verify unified blob contains both rollup and history
    const blob = JSON.parse(mock.kv.get(`ws-1:${monitorBlobKey("site-1")}`)!) as MonitorDataBlob;
    expect(blob.version).toBe(1);
    expect(blob.history.points).toHaveLength(1);
    expect(Object.keys(blob.rollup.buckets)).toHaveLength(1);
  });

  it("respects subrequest budget across multiple workspaces in fair LRU order", async () => {
    const mock = createInstrumentedD1();
    for (const ws of ["ws-a", "ws-b", "ws-c"]) {
      for (let i = 1; i <= 5; i++) {
        mock.seedMonitor(ws, `m-${i}`, `https://${ws}-${i}.example.com`);
      }
    }
    // Mark ws-a as recently checked so ws-b and ws-c run first!
    mock.kv.set("ws-a:state", JSON.stringify({ version: 1, sites: {}, updatedAt: "2026-06-01T11:55:00Z" }));
    mock.kv.set("ws-b:state", JSON.stringify({ version: 1, sites: {}, updatedAt: "2026-06-01T11:00:00Z" }));
    mock.kv.set("ws-c:state", JSON.stringify({ version: 1, sites: {}, updatedAt: "2026-06-01T11:30:00Z" }));

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("ok", { status: 200 })),
    );

    // Budget = 10 -> runs ws-b (5) + ws-c (5), skips ws-a for next tick without crashing
    const env = makeEnv(mock.db, { PULSE_SUBREQUEST_BUDGET: "10" });
    const res = await runChecksBatch(env, Date.parse("2026-06-01T12:00:00Z"));

    expect(res.workspacesChecked).toEqual(["ws-b", "ws-c"]);
    expect(res.skippedWorkspaces).toEqual(["ws-a"]);
    expect(res.sitesChecked).toBe(10);
  });

  it("migrates legacy rollup:<id> + blob:history:<id> into monitor:<id> seamlessly", async () => {
    const mock = createInstrumentedD1();
    mock.seedMonitor("ws-legacy", "app", "https://app.example.com");
    const t0 = Date.parse("2026-06-01T11:55:00Z");
    const oldRollup = applyCheck(emptyRollup(), "up", 120, t0);
    mock.kv.set("ws-legacy:state", JSON.stringify({ version: 1, sites: { app: { lastStatus: "up" } } }));
    mock.kv.set("ws-legacy:rollup:app", JSON.stringify(oldRollup));
    mock.kv.set(
      "ws-legacy:blob:history:app",
      JSON.stringify({ id: "app", points: [{ t: new Date(t0).toISOString(), s: "up", ms: 120 }], daily: [] }),
    );

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("ok", { status: 200 })),
    );

    const env = makeEnv(mock.db);
    await runChecksBatch(env, Date.parse("2026-06-01T12:00:00Z"), "ws-legacy");

    const blob = JSON.parse(mock.kv.get("ws-legacy:monitor:app")!) as MonitorDataBlob;
    expect(blob.history.points).toHaveLength(2);
  });
});
