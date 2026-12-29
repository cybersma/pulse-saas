import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:sockets", () => ({
  connect: vi.fn(),
}));

import worker from "../src/index.js";
import type { Env } from "../src/env.js";
import { AGENT_OFFLINE_THRESHOLD_MS, runChecksBatch } from "../src/probe-runner.js";
import { validateSiteConfig } from "../src/validation.js";

function createAgentTestD1() {
  const agents = new Map<string, Record<string, unknown>>();
  const monitors = new Map<string, Record<string, unknown>>();
  const kv = new Map<string, string>();

  function exec(sql: string, bindings: unknown[]) {
    const q = sql.replace(/\s+/g, " ").trim();

    if (q.startsWith("CREATE TABLE") || q.startsWith("CREATE INDEX") || q.startsWith("CREATE UNIQUE INDEX")) {
      return { results: [], success: true, meta: { changes: 0 } };
    }
    if (q.startsWith("INSERT INTO pulse_agents")) {
      const [workspace_id, agent_id, name, token_hash, token_prefix, created_at, updated_at] = bindings;
      agents.set(`${workspace_id}:${agent_id}`, {
        workspace_id,
        agent_id,
        name,
        token_hash,
        token_prefix,
        hostname: null,
        os: null,
        version: null,
        last_seen_at: null,
        last_ip: null,
        enabled: 1,
        created_at,
        updated_at,
      });
      return { results: [], success: true, meta: { changes: 1 } };
    }
    if (q.startsWith("SELECT") && q.includes("FROM pulse_agents") && q.includes("token_hash = ?")) {
      const hash = String(bindings[0]);
      const found = [...agents.values()].find((r) => r.token_hash === hash && r.enabled === 1);
      return { results: found ? [found] : [] };
    }
    if (q.startsWith("SELECT") && q.includes("FROM pulse_agents") && q.includes("agent_id = ?")) {
      const found = agents.get(`${bindings[0]}:${bindings[1]}`);
      return { results: found ? [found] : [] };
    }
    if (q.startsWith("SELECT") && q.includes("FROM pulse_agents")) {
      const ws = String(bindings[0]);
      return { results: [...agents.values()].filter((r) => r.workspace_id === ws) };
    }
    if (q.startsWith("UPDATE pulse_agents SET token_hash = ?")) {
      const [token_hash, token_prefix, updated_at, ws, agent_id] = bindings;
      const row = agents.get(`${ws}:${agent_id}`);
      if (!row) return { results: [], success: true, meta: { changes: 0 } };
      row.token_hash = token_hash;
      row.token_prefix = token_prefix;
      row.updated_at = updated_at;
      return { results: [], success: true, meta: { changes: 1 } };
    }
    if (q.startsWith("UPDATE pulse_agents SET name = ?")) {
      const [name, enabled, updated_at, ws, agent_id] = bindings;
      const row = agents.get(`${ws}:${agent_id}`);
      if (!row) return { results: [], success: true, meta: { changes: 0 } };
      row.name = name;
      row.enabled = enabled;
      row.updated_at = updated_at;
      return { results: [], success: true, meta: { changes: 1 } };
    }
    if (q.startsWith("UPDATE pulse_agents SET last_seen_at = ?")) {
      const [last_seen_at, hostname, os, version, last_ip, updated_at, ws, agent_id] = bindings;
      const row = agents.get(`${ws}:${agent_id}`);
      if (!row) return { results: [], success: true, meta: { changes: 0 } };
      row.last_seen_at = last_seen_at;
      if (hostname !== null) row.hostname = hostname;
      if (os !== null) row.os = os;
      if (version !== null) row.version = version;
      if (last_ip !== null) row.last_ip = last_ip;
      row.updated_at = updated_at;
      return { results: [], success: true, meta: { changes: 1 } };
    }
    if (q.startsWith("DELETE FROM pulse_agents")) {
      const deleted = agents.delete(`${bindings[0]}:${bindings[1]}`);
      return { results: [], success: true, meta: { changes: deleted ? 1 : 0 } };
    }
    if (q.startsWith("SELECT DISTINCT workspace_id FROM pulse_monitor_configs")) {
      const ids = [...new Set([...monitors.values()].filter((r) => r.enabled === 1).map((r) => String(r.workspace_id)))];
      return { results: ids.map((workspace_id) => ({ workspace_id })) };
    }
    if (q.startsWith("SELECT") && q.includes("FROM pulse_monitor_configs")) {
      const ws = String(bindings[0]);
      return { results: [...monitors.values()].filter((r) => r.workspace_id === ws && r.enabled === 1) };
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
      return { results: [], success: true, meta: { changes: 1 } };
    }
    return { results: [], success: true, meta: { changes: 0 } };
  }

  function stmt(sql: string, bindings: unknown[] = []) {
    return {
      __sql: sql,
      __bindings: bindings,
      bind(...args: unknown[]) {
        return stmt(sql, args);
      },
      async all() {
        return exec(sql, bindings);
      },
      async first() {
        return exec(sql, bindings).results[0] ?? null;
      },
      async run() {
        return exec(sql, bindings);
      },
    };
  }

  return {
    db: {
      prepare: (sql: string) => stmt(sql),
      batch: async (stmts: Array<{ __sql: string; __bindings: unknown[] }>) =>
        stmts.map((s) => exec(s.__sql, s.__bindings)),
    } as unknown as D1Database,
    agents,
    monitors,
    kv,
    seedMonitor(workspaceId: string, monitorId: string, config: Record<string, unknown>) {
      monitors.set(`${workspaceId}:${monitorId}`, {
        workspace_id: workspaceId,
        deployment_id: "dep-1",
        monitor_id: monitorId,
        config_json: JSON.stringify({ id: monitorId, ...config }),
        enabled: 1,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-01T00:00:00Z",
      });
    },
  };
}

function createMockR2() {
  const objects = new Map<string, string>();
  return {
    objects,
    bucket: {
      async get(key: string) {
        const val = objects.get(key);
        if (val === undefined) return null;
        const buf = new TextEncoder().encode(val);
        return {
          size: buf.byteLength,
          httpEtag: `"etag-${key}"`,
          body: buf,
        };
      },
      async head(key: string) {
        const val = objects.get(key);
        if (val === undefined) return null;
        return {
          size: new TextEncoder().encode(val).byteLength,
          httpEtag: `"etag-${key}"`,
        };
      },
    } as unknown as R2Bucket,
  };
}

function makeEnv(db: D1Database, r2?: R2Bucket): Env {
  return {
    DB: db,
    ASSETS: { fetch: async () => new Response("spa") } as unknown as Fetcher,
    ...(r2 ? { AGENT_RELEASES: r2 } : {}),
    PULSE_SESSION_SECRET: "agent-test-secret",
    PULSE_MAX_AGENTS: "3",
    PULSE_AGENT_RELEASE_REPO: "cybersma/pulse-saas",
    PULSE_STATUS_HOSTNAME: "status.cybersma.org",
    PULSE_STATUS_WORKSPACE_ID: "cybersma-status",
    PULSE_DEMO_HOSTNAME: "pulse-demo.cybersma.org",
    PULSE_DEMO_WORKSPACE_ID: "cybersma-demo",
  };
}

async function signAdminCookie(secret: string, workspaceId: string): Promise<string> {
  const payload = {
    pid: "admin@cybersma.org",
    role: "ADMIN",
    label: "Admin",
    email: "admin@cybersma.org",
    workspaceId,
    deploymentId: "dep-1",
    groups: [],
    sites: [],
    exp: Math.floor(Date.now() / 1000) + 3600,
  };
  const b64 = (bytes: Uint8Array) =>
    btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const enc = new TextEncoder();
  const body = b64(enc.encode(JSON.stringify(payload)));
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(body)));
  return `pulse_session=${encodeURIComponent(`${body}.${b64(sig)}`)}`;
}

describe("Local Agent API, installers & offline watchdog", () => {
  it("validates ping monitors only when runner is agent", () => {
    const cloudPing = validateSiteConfig({ name: "Router", url: "192.168.1.1", type: "ping", runner: "cloud" });
    expect(cloudPing.ok).toBe(false);

    const agentPing = validateSiteConfig({ name: "Router", url: "192.168.1.1", type: "ping", runner: "agent" });
    expect(agentPing.ok).toBe(true);
    if (agentPing.ok) {
      expect(agentPing.value.runner).toBe("agent");
      expect(agentPing.value.url).toBe("192.168.1.1");
    }
  });

  it("serves OS installers and R2 artifacts on workspace hostnames and blocks them on status/demo hostnames", async () => {
    const mock = createAgentTestD1();
    const r2 = createMockR2();
    r2.objects.set("latest/checksums.txt", "abc123  pulse-agent-windows-amd64.msi\n");
    r2.objects.set("latest/pulse-agent-windows-amd64.msi", "fake-msi-bytes");
    const env = makeEnv(mock.db, r2.bucket);

    const ps = await worker.fetch(new Request("https://pulse-hq.cybersma.org/agent/install.ps1"), env);
    expect(ps.status).toBe(200);
    const psText = await ps.text();
    expect(psText).toContain("https://pulse-hq.cybersma.org");
    expect(psText).toContain("/agent/download");
    expect(psText).not.toContain("github.com");
    expect(psText).toContain("CyberSMAPulseAgent");
    expect(psText).toContain("Get-FileHash");

    const sh = await worker.fetch(new Request("https://pulse-hq.cybersma.org/agent/install.sh"), env);
    expect(sh.status).toBe(200);
    const shText = await sh.text();
    expect(shText).toContain("https://pulse-hq.cybersma.org");
    expect(shText).toContain("/agent/download");
    expect(shText).not.toContain("github.com");
    expect(shText).toContain("systemd");
    expect(shText).toContain("sha256sum");

    const sums = await worker.fetch(new Request("https://pulse-hq.cybersma.org/agent/download/checksums.txt"), env);
    expect(sums.status).toBe(200);
    expect(await sums.text()).toContain("pulse-agent-windows-amd64.msi");

    const msiHead = await worker.fetch(
      new Request("https://pulse-hq.cybersma.org/agent/download/pulse-agent-windows-amd64.msi", { method: "HEAD" }),
      env,
    );
    expect(msiHead.status).toBe(200);
    expect(msiHead.headers.get("content-type")).toBe("application/x-msi");

    const traversal = await worker.fetch(new Request("https://pulse-hq.cybersma.org/agent/download/%2e%2e%2fetc%2fpasswd"), env);
    expect(traversal.status).toBe(404);

    const blockedStatus = await worker.fetch(new Request("https://status.cybersma.org/agent/install.ps1"), env);
    expect(blockedStatus.status).toBe(403);
    const blockedStatusDl = await worker.fetch(new Request("https://status.cybersma.org/agent/download/checksums.txt"), env);
    expect(blockedStatusDl.status).toBe(403);
    const blockedDemo = await worker.fetch(new Request("https://pulse-demo.cybersma.org/agent/install.sh"), env);
    expect(blockedDemo.status).toBe(403);
    const blockedDemoDl = await worker.fetch(new Request("https://pulse-demo.cybersma.org/agent/download/checksums.txt"), env);
    expect(blockedDemoDl.status).toBe(403);
  });

  it("manages agent CRUD, quota, rotation, job dispatch, report ingestion & offline watchdog", async () => {
    const mock = createAgentTestD1();
    const env = makeEnv(mock.db);
    const ws = "ws-lan";
    const cookie = await signAdminCookie(env.PULSE_SESSION_SECRET!, ws);
    const adminHeaders = { cookie, "content-type": "application/json" };

    // Create 1st agent
    const createRes = await worker.fetch(
      new Request("https://pulse-hq.cybersma.org/api/agents", {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ name: "HQ Windows Server" }),
      }),
      env,
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      agent: { id: string; tokenPrefix: string };
      token: string;
      install: { windowsPowerShell: string; linuxShell: string; windowsMsiUrl: string };
    };
    expect(created.token.startsWith("pla_")).toBe(true);
    expect(created.install.windowsPowerShell).toContain("install.ps1");
    expect(created.install.linuxShell).toContain("install.sh");
    expect(created.install.windowsMsiUrl).toContain(".msi");

    // Seed monitors: 1 agent (assigned), 1 agent (other), 1 cloud
    mock.seedMonitor(ws, "lan-erp", {
      name: "LAN ERP",
      url: "http://192.168.1.20:8080/health",
      type: "http",
      runner: "agent",
      agentId: created.agent.id,
      public: true,
    });
    mock.seedMonitor(ws, "branch-nas", {
      name: "Branch NAS",
      url: "10.0.0.5",
      type: "ping",
      runner: "agent",
      agentId: "other-agent",
      public: true,
    });
    mock.seedMonitor(ws, "cloud-site", {
      name: "Public Site",
      url: "https://example.com",
      type: "http",
      runner: "cloud",
      public: true,
    });

    // Enforce 3-agent quota
    await worker.fetch(
      new Request("https://pulse-hq.cybersma.org/api/agents", {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ name: "Agent 2" }),
      }),
      env,
    );
    await worker.fetch(
      new Request("https://pulse-hq.cybersma.org/api/agents", {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ name: "Agent 3" }),
      }),
      env,
    );
    const overQuota = await worker.fetch(
      new Request("https://pulse-hq.cybersma.org/api/agents", {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ name: "Agent 4" }),
      }),
      env,
    );
    expect(overQuota.status).toBe(403);

    // Fetch jobs with valid token -> only lan-erp returned
    const jobsRes = await worker.fetch(
      new Request("https://pulse-hq.cybersma.org/api/agent/jobs", {
        headers: {
          authorization: `Bearer ${created.token}`,
          "x-agent-hostname": "WIN-HQ-01",
          "x-agent-os": "windows/amd64",
          "x-agent-version": "0.3.0",
        },
      }),
      env,
    );
    expect(jobsRes.status).toBe(200);
    const jobsBody = (await jobsRes.json()) as { monitors: Array<{ id: string }> };
    expect(jobsBody.monitors.map((m) => m.id)).toEqual(["lan-erp"]);

    // Invalid token -> 401
    const badAuth = await worker.fetch(
      new Request("https://pulse-hq.cybersma.org/api/agent/jobs", {
        headers: { authorization: "Bearer pla_invalid" },
      }),
      env,
    );
    expect(badAuth.status).toBe(401);

    // Submit UP report -> updates summary & marks agent online
    const reportRes = await worker.fetch(
      new Request("https://pulse-hq.cybersma.org/api/agent/report", {
        method: "POST",
        headers: {
          authorization: `Bearer ${created.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          hostname: "WIN-HQ-01",
          os: "windows/amd64",
          version: "0.3.0",
          results: [
            { siteId: "lan-erp", status: "up", responseTime: 42, httpStatus: 200 },
            { siteId: "branch-nas", status: "down", responseTime: null }, // ignored (other agent)
          ],
        }),
      }),
      env,
    );
    expect(reportRes.status).toBe(200);
    const reportBody = (await reportRes.json()) as { accepted: number };
    expect(reportBody.accepted).toBe(1);

    const summaryRaw = mock.kv.get(`${ws}:blob:summary`);
    expect(summaryRaw).toBeDefined();
    const summary = JSON.parse(summaryRaw!) as { sites: Array<{ id: string; status: string; runner?: string; responseTime: number | null }> };
    const erp = summary.sites.find((s) => s.id === "lan-erp");
    expect(erp?.status).toBe("up");
    expect(erp?.runner).toBe("agent");
    expect(erp?.responseTime).toBe(42);

    // Offline watchdog: simulate >12 minutes silence -> marks lan-erp DOWN
    const futureNow = Date.now() + AGENT_OFFLINE_THRESHOLD_MS + 60_000;
    const batchResult = await runChecksBatch(env, futureNow, ws);
    expect(batchResult.sitesChecked).toBeGreaterThanOrEqual(1);
    const staleSummary = JSON.parse(mock.kv.get(`${ws}:blob:summary`)!) as {
      sites: Array<{ id: string; status: string; error?: string }>;
    };
    const staleErp = staleSummary.sites.find((s) => s.id === "lan-erp");
    expect(staleErp?.status).toBe("down");
    expect(staleErp?.error).toContain("Local agent offline");

    // Rotate token -> old token rejected, new token accepted
    const rotRes = await worker.fetch(
      new Request(`https://pulse-hq.cybersma.org/api/agents/${created.agent.id}/rotate`, {
        method: "POST",
        headers: adminHeaders,
      }),
      env,
    );
    expect(rotRes.status).toBe(200);
    const rotated = (await rotRes.json()) as { token: string };
    expect(rotated.token).not.toBe(created.token);

    const oldTokenTry = await worker.fetch(
      new Request("https://pulse-hq.cybersma.org/api/agent/jobs", {
        headers: { authorization: `Bearer ${created.token}` },
      }),
      env,
    );
    expect(oldTokenTry.status).toBe(401);

    const newTokenTry = await worker.fetch(
      new Request("https://pulse-hq.cybersma.org/api/agent/jobs", {
        headers: { authorization: `Bearer ${rotated.token}` },
      }),
      env,
    );
    expect(newTokenTry.status).toBe(200);

    // Delete agent
    const delRes = await worker.fetch(
      new Request(`https://pulse-hq.cybersma.org/api/agents/${created.agent.id}`, {
        method: "DELETE",
        headers: adminHeaders,
      }),
      env,
    );
    expect(delRes.status).toBe(200);
  });
});
