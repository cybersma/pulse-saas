import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:sockets", () => ({
  connect: vi.fn(),
}));

import worker, {
  isDemoDomainRequest,
  isStatusDomainRequest,
  resolveRequestWorkspace,
} from "../src/index.js";
import type { Env } from "../src/env.js";

function createMockD1() {
  const kv = new Map<string, string>();
  const settings = new Map<string, Record<string, unknown>>();
  let queryCount = 0;

  function makeStatement(sql: string, bindings: unknown[] = []) {
    return {
      bind(...args: unknown[]) {
        return makeStatement(sql, args);
      },
      async first() {
        queryCount += 1;
        const q = sql.replace(/\s+/g, " ").trim();
        if (q.includes("FROM pulse_workspace_settings")) {
          return settings.get(String(bindings[0])) ?? null;
        }
        if (q.startsWith("SELECT v FROM kv WHERE k = ?")) {
          const v = kv.get(String(bindings[0]));
          return v !== undefined ? { v } : null;
        }
        return null;
      },
      async all() {
        queryCount += 1;
        return { results: [] };
      },
      async run() {
        queryCount += 1;
        return { success: true, meta: { changes: 0 } };
      },
    };
  }

  return {
    db: {
      prepare: (sql: string) => makeStatement(sql),
      batch: async () => [],
    } as unknown as D1Database,
    kv,
    settings,
    getQueryCount: () => queryCount,
    resetQueryCount: () => {
      queryCount = 0;
    },
  };
}

function createMockCache() {
  const store = new Map<string, Response>();
  return {
    store,
    cache: {
      async match(req: Request | string) {
        const key = typeof req === "string" ? req : req.url;
        const hit = store.get(key);
        return hit ? hit.clone() : undefined;
      },
      async put(req: Request | string, res: Response) {
        const key = typeof req === "string" ? req : req.url;
        store.set(key, res.clone());
      },
      async delete(req: Request | string) {
        const key = typeof req === "string" ? req : req.url;
        return store.delete(key);
      },
    } as unknown as Cache,
  };
}

function makeEnv(db: D1Database, extra: Partial<Env> = {}): Env {
  return {
    DB: db,
    ASSETS: { fetch: async () => new Response("spa") } as unknown as Fetcher,
    PULSE_SESSION_SECRET: "status-domain-test-secret",
    PULSE_STATUS_HOSTNAME: "status.cybersma.site",
    PULSE_STATUS_WORKSPACE_ID: "cybersma-status",
    PULSE_DEMO_HOSTNAME: "pulse-demo.cybersma.site",
    PULSE_DEMO_WORKSPACE_ID: "cybersma-demo",
    ...extra,
  };
}

afterEach(() => {
  delete (globalThis as unknown as { caches?: unknown }).caches;
});

describe("public status hostname resolution & edge caching", () => {
  it("matches configured status hostnames case-insensitively", () => {
    const mock = createMockD1();
    const env = makeEnv(mock.db, {
      PULSE_STATUS_HOSTNAME: "status.cybersma.site, status2.cybersma.site",
    });

    expect(isStatusDomainRequest(new Request("https://STATUS.CYBERSMA.SITE/"), env)).toBe(true);
    expect(isStatusDomainRequest(new Request("https://status2.cybersma.site/data/summary.json"), env)).toBe(true);
    expect(isStatusDomainRequest(new Request("https://pulse-mkt.cybersma.site/"), env)).toBe(false);

    expect(resolveRequestWorkspace(new Request("https://status.cybersma.site/"), null, env)).toEqual({
      workspaceId: "cybersma-status",
      statusDomainOnly: true,
      demoMode: false,
    });
    expect(isDemoDomainRequest(new Request("https://pulse-demo.cybersma.site/"), env)).toBe(true);
    expect(resolveRequestWorkspace(new Request("https://pulse-demo.cybersma.site/"), null, env)).toEqual({
      workspaceId: "cybersma-demo",
      statusDomainOnly: false,
      demoMode: true,
    });
    expect(resolveRequestWorkspace(new Request("https://pulse-mkt.cybersma.site/"), null, env)).toEqual({
      workspaceId: "legacy",
      statusDomainOnly: false,
      demoMode: false,
    });
  });

  it("serves statusDomainOnly /auth/me and edge-caches public /data/summary.json", async () => {
    const mock = createMockD1();
    const { cache } = createMockCache();
    (globalThis as unknown as { caches?: { default: Cache } }).caches = { default: cache };

    mock.settings.set("cybersma-status", {
      workspace_id: "cybersma-status",
      brand_json: JSON.stringify({ name: "CyberSMA" }),
      defaults_json: "{}",
      groups_json: "[]",
      access_json: JSON.stringify({ publicStatusPage: true, publicDashboard: false }),
      updated_at: "2026-12-23T00:00:00Z",
    });

    mock.kv.set(
      "cybersma-status:blob:summary",
      JSON.stringify({
        generatedAt: "2026-12-23T00:00:00Z",
        brand: { name: "CyberSMA" },
        overall: "operational",
        totals: { sites: 2, up: 2, down: 0, degraded: 0, paused: 0, uptime: 1 },
        groups: [],
        sites: [
          {
            id: "portal",
            name: "CyberSMA Portal",
            type: "http",
            public: true,
            paused: false,
            status: "up",
            uptime24h: 1,
            uptime7d: 1,
            uptime30d: 1,
            uptime90d: 1,
            spark: [],
          },
          {
            id: "internal-secret",
            name: "Internal Only",
            type: "http",
            public: false,
            paused: false,
            status: "down",
            uptime24h: 0,
            uptime7d: 0,
            uptime30d: 0,
            uptime90d: 0,
            spark: [],
          },
        ],
        incidents: [],
      }),
    );

    const env = makeEnv(mock.db);

    // 1. /auth/me on status.cybersma.site → MISS then HIT with 0 D1 queries
    const me1 = await worker.fetch(new Request("https://status.cybersma.site/auth/me"), env);
    expect(me1.status).toBe(200);
    expect(me1.headers.get("x-pulse-cache")).toBe("MISS");
    const meBody = (await me1.json()) as Record<string, unknown>;
    expect(meBody.statusDomainOnly).toBe(true);
    expect(meBody.publicStatusPage).toBe(true);
    expect(meBody.authenticated).toBe(false);

    mock.resetQueryCount();
    const me2 = await worker.fetch(new Request("https://status.cybersma.site/auth/me"), env);
    expect(me2.headers.get("x-pulse-cache")).toBe("HIT");
    expect(mock.getQueryCount()).toBe(0);

    // 2. /data/summary.json on status.cybersma.site → filters private sites + caches
    const sum1 = await worker.fetch(new Request("https://status.cybersma.site/data/summary.json"), env);
    expect(sum1.status).toBe(200);
    expect(sum1.headers.get("x-pulse-cache")).toBe("MISS");
    expect(sum1.headers.get("cache-control")).toContain("s-maxage=60");
    const summaryData = (await sum1.json()) as { sites: Array<{ id: string }>; overall: string };
    expect(summaryData.sites.map((s) => s.id)).toEqual(["portal"]);
    expect(summaryData.overall).toBe("operational");

    mock.resetQueryCount();
    const sum2 = await worker.fetch(new Request("https://status.cybersma.site/data/summary.json"), env);
    expect(sum2.status).toBe(200);
    expect(sum2.headers.get("x-pulse-cache")).toBe("HIT");
    expect(mock.getQueryCount()).toBe(0);
  });

  it("serves read-only demoMode on pulse-demo.cybersma.site and blocks /api config mutations", async () => {
    const mock = createMockD1();
    const { cache } = createMockCache();
    (globalThis as unknown as { caches?: { default: Cache } }).caches = { default: cache };

    mock.kv.set(
      "cybersma-demo:blob:summary",
      JSON.stringify({
        generatedAt: "2026-12-24T00:00:00Z",
        brand: { name: "CyberSMA Pulse Demo" },
        overall: "operational",
        totals: { sites: 1, up: 1, down: 0, degraded: 0, paused: 0, uptime: 1 },
        groups: [],
        sites: [
          {
            id: "demo-web",
            name: "Demo Web",
            type: "http",
            public: true,
            paused: false,
            status: "up",
            uptime24h: 1,
            uptime7d: 1,
            uptime30d: 1,
            uptime90d: 1,
            spark: [],
          },
        ],
        incidents: [],
      }),
    );

    const env = makeEnv(mock.db);

    const me1 = await worker.fetch(new Request("https://pulse-demo.cybersma.site/auth/me"), env);
    expect(me1.status).toBe(200);
    expect(me1.headers.get("x-pulse-cache")).toBe("MISS");
    const me = (await me1.json()) as Record<string, unknown>;
    expect(me.demoMode).toBe(true);
    expect(me.publicDashboard).toBe(true);
    expect(me.publicStatusPage).toBe(true);
    expect(me.statusDomainOnly).toBeUndefined();

    const blocked = await worker.fetch(
      new Request("https://pulse-demo.cybersma.site/api/monitors", { method: "POST" }),
      env,
    );
    expect(blocked.status).toBe(403);

    const health = await worker.fetch(new Request("https://pulse-demo.cybersma.site/api/health"), env);
    expect(health.status).toBe(200);

    const sum = await worker.fetch(new Request("https://pulse-demo.cybersma.site/data/summary.json"), env);
    expect(sum.status).toBe(200);
    expect(sum.headers.get("x-pulse-cache")).toBe("MISS");
    const body = (await sum.json()) as { brand: { name: string }; sites: Array<{ id: string }> };
    expect(body.brand.name).toBe("CyberSMA Pulse Demo");
    expect(body.sites.map((s) => s.id)).toEqual(["demo-web"]);

    mock.resetQueryCount();
    const sumHit = await worker.fetch(new Request("https://pulse-demo.cybersma.site/data/summary.json"), env);
    expect(sumHit.headers.get("x-pulse-cache")).toBe("HIT");
    expect(mock.getQueryCount()).toBe(0);
  });

  it("isolates tenant pulse-<slug> hostnames from legacy fallback and mismatched workspace cookies", async () => {
    const mock = createMockD1();
    const env = makeEnv(mock.db);

    // Unauthenticated requests on pulse-mkt.* must never fall back to legacy workspace settings.
    const anonMe = await worker.fetch(new Request("https://pulse-mkt.cybersma.site/auth/me"), env);
    expect(anonMe.status).toBe(200);
    expect(await anonMe.json()).toEqual({
      authenticated: false,
      canManageConfig: false,
      publicStatusPage: false,
      publicDashboard: false,
    });
    expect(mock.getQueryCount()).toBe(0);

    const anonSummary = await worker.fetch(
      new Request("https://pulse-mkt.cybersma.site/data/summary.json"),
      env,
    );
    expect(anonSummary.status).toBe(401);
    expect(mock.getQueryCount()).toBe(0);

    // A session cookie belonging to workspaceSlug "other" must be ignored on pulse-mkt.*
    const { platformLoginResponse } = await import("../src/auth.js");
    const otherLogin = await platformLoginResponse(
      {
        email: "other@example.com",
        name: "Other User",
        workspaceId: "ws-other",
        workspaceSlug: "other",
        deploymentId: "dep-other",
        workspaceRole: "owner",
      },
      env,
    );
    const otherCookie = (otherLogin.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const crossTenantMe = await worker.fetch(
      new Request("https://pulse-mkt.cybersma.site/auth/me", {
        headers: { cookie: otherCookie },
      }),
      env,
    );
    expect(await crossTenantMe.json()).toEqual({
      authenticated: false,
      canManageConfig: false,
      publicStatusPage: false,
      publicDashboard: false,
    });
    const crossTenantData = await worker.fetch(
      new Request("https://pulse-mkt.cybersma.site/data/summary.json", {
        headers: { cookie: otherCookie },
      }),
      env,
    );
    expect(crossTenantData.status).toBe(401);
  });
});
