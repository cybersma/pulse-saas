import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:sockets", () => ({
  connect: vi.fn(),
}));

import type { Env } from "../src/env.js";
import { buildAgentJobSites, ingestAgentReport } from "../src/probe-runner.js";
import {
  loadWorkspaceRuntime,
  sanitizeMonitorForClient,
  upsertMonitor,
} from "../src/runtime-config.js";
import { validateAgentReport, validateSiteConfig } from "../src/validation.js";

function createSnmpD1() {
  const monitors = new Map<string, Record<string, unknown>>();
  const kv = new Map<string, string>();

  function exec(sql: string, bindings: unknown[]) {
    const q = sql.replace(/\s+/g, " ").trim();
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

  return { db, kv, monitors };
}

describe("SNMP monitoring & secret encryption", () => {
  it("validates SNMP presets and rejects invalid OIDs or cloud runner", () => {
    const cloudFail = validateSiteConfig({
      name: "Core SW",
      url: "192.168.1.1",
      type: "snmp",
      runner: "cloud",
    });
    expect(cloudFail.ok).toBe(false);

    const customMissing = validateSiteConfig({
      name: "Sensor",
      url: "192.168.1.50",
      type: "snmp",
      runner: "agent",
      snmp: { preset: "custom_oid" },
    });
    expect(customMissing.ok).toBe(false);

    const valid = validateSiteConfig({
      name: "Core Switch",
      url: "192.168.1.1",
      type: "snmp",
      runner: "agent",
      snmp: {
        version: "2c",
        port: 161,
        preset: "custom_oid",
        community: "secret-ro",
        oids: [{ oid: "1.3.6.1.4.1.99999.1.0", label: "tempC", operator: "gte", warnValue: 70, critValue: 85 }],
      },
    });
    expect(valid.ok).toBe(true);
    if (!valid.ok) return;
    expect(valid.value.snmp?.community).toBe("secret-ro");
  });

  it("encrypts community in D1, strips it for clients, decrypts for agents, and ingests metrics", async () => {
    const { db, kv, monitors } = createSnmpD1();
    const encKey = "test-snmp-encryption-key";
    const env = {
      DB: db,
      ASSETS: { fetch: async () => new Response("ok") },
      PULSE_CONFIG_ENCRYPTION_KEY: encKey,
    } as Env;

    const saved = await upsertMonitor(
      db,
      {
        workspaceId: "ws-snmp",
        deploymentId: "dep-1",
        monitorId: "core-sw",
        config: {
          name: "Core Switch",
          url: "192.168.1.1",
          type: "snmp",
          runner: "agent",
          snmp: {
            version: "2c",
            port: 161,
            preset: "network_device",
            community: "my-secret-community",
            cpuWarnPct: 80,
          },
        },
      },
      encKey,
    );

    // Raw DB row must NOT contain plaintext community string.
    const rawRow = monitors.get("ws-snmp:core-sw")!;
    expect(String(rawRow.config_json)).not.toContain("my-secret-community");
    expect(String(rawRow.config_json)).toContain("communityEnc");

    // Client response must strip both plaintext and ciphertext, keeping only masked hint.
    const safe = sanitizeMonitorForClient(saved);
    expect(safe.config.snmp?.community).toBeUndefined();
    expect(safe.config.snmp?.communityEnc).toBeUndefined();
    expect(safe.config.snmp?.communityHint).toBe("••••nity");

    // Authenticated agent job receives decrypted community string.
    const runtime = await loadWorkspaceRuntime(db, "ws-snmp", encKey);
    const jobs = await buildAgentJobSites(runtime, "agent-1", env);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.snmp?.community).toBe("my-secret-community");
    expect(jobs[0]?.snmp?.cpuWarnPct).toBe(80);

    // Agent report ingestion stores sanitized SNMP metrics in summary.
    const validatedReport = validateAgentReport({
      results: [
        {
          siteId: "core-sw",
          status: "up",
          responseTime: 18,
          metrics: { sysName: "core-sw-01", cpuPct: 32.5, memPct: 58.2 },
        },
      ],
    });
    expect(validatedReport.ok).toBe(true);
    if (!validatedReport.ok) return;

    await ingestAgentReport(env, "ws-snmp", "agent-1", validatedReport.value);
    const summary = JSON.parse(kv.get("ws-snmp:blob:summary")!) as {
      sites: Array<{ id: string; type?: string; metrics?: Record<string, unknown> }>;
    };
    const site = summary.sites.find((s) => s.id === "core-sw")!;
    expect(site.type).toBe("snmp");
    expect(site.metrics?.sysName).toBe("core-sw-01");
    expect(site.metrics?.cpuPct).toBe(32.5);
  });
});
