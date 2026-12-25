import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:sockets", () => ({
  connect: vi.fn(),
}));

import { decryptJson, encryptJson, maskSecret } from "../src/crypto.js";
import { handleConfigApi } from "../src/api.js";
import { platformLoginResponse } from "../src/auth.js";
import type { Env } from "../src/env.js";

/**
 * Minimal in-memory D1 mock supporting the queries used by runtime-config,
 * store, and probe-runner.
 */
function createMockD1() {
  const monitors = new Map<string, Record<string, unknown>>();
  const settings = new Map<string, Record<string, unknown>>();
  const channels = new Map<string, Record<string, unknown>>();
  const kv = new Map<string, string>();
  const points: Record<string, unknown>[] = [];

  function makeStatement(sql: string, bindings: unknown[] = []) {
    const q = sql.replace(/\s+/g, " ").trim();
    const stmt = {
      __isSelect: q.startsWith("SELECT"),
      bind(...args: unknown[]) {
        return makeStatement(sql, args);
      },
      async first<T = Record<string, unknown>>(): Promise<T | null> {
        const res = await stmt.all<T>();
        return res.results[0] ?? null;
      },
      async all<T = Record<string, unknown>>(): Promise<{ results: T[] }> {
        if (q.startsWith("SELECT") && q.includes("FROM pulse_monitor_configs")) {
          const ws = String(bindings[0]);
          const id = bindings[1] !== undefined ? String(bindings[1]) : undefined;
          const rows = [...monitors.values()].filter(
            (r) => r.workspace_id === ws && (id === undefined || r.monitor_id === id),
          );
          return { results: rows as T[] };
        }
        if (q.startsWith("SELECT") && q.includes("FROM pulse_workspace_settings")) {
          const row = settings.get(String(bindings[0]));
          return { results: (row ? [row] : []) as T[] };
        }
        if (q.startsWith("SELECT") && q.includes("FROM pulse_notification_channels")) {
          const ws = String(bindings[0]);
          const cid = bindings[1] !== undefined ? String(bindings[1]) : undefined;
          const rows = [...channels.values()].filter(
            (r) => r.workspace_id === ws && (cid === undefined || r.channel_id === cid),
          );
          return { results: rows as T[] };
        }
        if (q.startsWith("SELECT v FROM kv WHERE k = ?")) {
          const v = kv.get(String(bindings[0]));
          return { results: (v !== undefined ? [{ v }] : []) as T[] };
        }
        if (q.startsWith("SELECT k, v FROM kv WHERE k IN")) {
          const out: Array<{ k: string; v: string }> = [];
          for (const key of bindings) {
            const k = String(key);
            const v = kv.get(k);
            if (v !== undefined) out.push({ k, v });
          }
          return { results: out as T[] };
        }
        if (q.startsWith("SELECT DISTINCT workspace_id FROM pulse_monitor_configs")) {
          const ids = [...new Set([...monitors.values()].filter((r) => r.enabled === 1).map((r) => String(r.workspace_id)))].sort();
          return { results: ids.map((workspace_id) => ({ workspace_id })) as T[] };
        }
        return { results: [] };
      },
      async run() {
        if (q.startsWith("CREATE TABLE")) {
          return { success: true, meta: { changes: 0 } };
        }
        if (q.startsWith("INSERT INTO pulse_monitor_configs")) {
          const [ws, dep, id, cfg, created, updated] = bindings;
          const key = `${ws}:${id}`;
          const prev = monitors.get(key);
          monitors.set(key, {
            workspace_id: ws,
            deployment_id: dep,
            monitor_id: id,
            config_json: cfg,
            enabled: 1,
            created_at: prev?.created_at ?? created,
            updated_at: updated,
          });
          return { success: true, meta: { changes: 1 } };
        }
        if (q.startsWith("DELETE FROM pulse_monitor_configs")) {
          const key = `${bindings[0]}:${bindings[1]}`;
          const existed = monitors.delete(key);
          return { success: true, meta: { changes: existed ? 1 : 0 } };
        }
        if (q.startsWith("INSERT INTO pulse_workspace_settings")) {
          const [ws, brand, defaults, groups, access, updated] = bindings;
          settings.set(String(ws), {
            workspace_id: ws,
            brand_json: brand,
            defaults_json: defaults,
            groups_json: groups,
            access_json: access,
            updated_at: updated,
          });
          return { success: true, meta: { changes: 1 } };
        }
        if (q.startsWith("INSERT INTO pulse_notification_channels")) {
          const [ws, cid, type, name, cfg, enc, enabled, created, updated] = bindings;
          const key = `${ws}:${cid}`;
          const prev = channels.get(key);
          channels.set(key, {
            workspace_id: ws,
            channel_id: cid,
            type,
            name,
            config_json: cfg,
            secrets_enc: enc,
            enabled,
            created_at: prev?.created_at ?? created,
            updated_at: updated,
          });
          return { success: true, meta: { changes: 1 } };
        }
        if (q.startsWith("DELETE FROM pulse_notification_channels")) {
          const key = `${bindings[0]}:${bindings[1]}`;
          const existed = channels.delete(key);
          return { success: true, meta: { changes: existed ? 1 : 0 } };
        }
        if (q.startsWith("INSERT INTO kv")) {
          kv.set(String(bindings[0]), String(bindings[1]));
          return { success: true, meta: { changes: 1 } };
        }
        if (q.startsWith("DELETE FROM kv")) {
          kv.delete(String(bindings[0]));
          return { success: true, meta: { changes: 1 } };
        }
        if (q.startsWith("INSERT INTO points")) {
          points.push({ bindings });
          return { success: true, meta: { changes: 1 } };
        }
        return { success: true, meta: { changes: 0 } };
      },
    };
    return stmt;
  }

  return {
    db: {
      prepare: (sql: string) => makeStatement(sql),
      batch: async (
        stmts: Array<{ __isSelect?: boolean; all: () => Promise<unknown>; run: () => Promise<unknown> }>,
      ) => Promise.all(stmts.map((s) => (s.__isSelect ? s.all() : s.run()))),
    } as unknown as D1Database,
    kv,
    monitors,
    channels,
  };
}

function makeEnv(db: D1Database, extra: Partial<Env> = {}): Env {
  return {
    DB: db,
    ASSETS: { fetch: async () => new Response("ok") } as unknown as Fetcher,
    PULSE_SESSION_SECRET: "test-session-secret-0123456789",
    PULSE_CONFIG_ENCRYPTION_KEY: "test-encryption-key-0123456789",
    PULSE_MAX_MONITORS: "2",
    ...extra,
  };
}

async function sessionCookieFor(
  env: Env,
  role: "owner" | "member",
  workspaceId = "ws-1",
): Promise<string> {
  const res = await platformLoginResponse(
    {
      email: `${role}@example.com`,
      name: role,
      workspaceId,
      workspaceSlug: "acme",
      deploymentId: "dep-123",
      workspaceRole: role,
    },
    env,
  );
  const setCookie = res.headers.get("set-cookie") ?? "";
  return setCookie.split(";")[0] ?? "";
}

describe("crypto helpers", () => {
  it("encrypts and decrypts JSON payloads and masks secrets", async () => {
    const enc = await encryptJson({ botToken: "12345:abcdef" }, "super-secret");
    expect(enc.startsWith("v1:")).toBe(true);
    expect(enc).not.toContain("abcdef");

    const dec = await decryptJson<{ botToken: string }>(enc, "super-secret");
    expect(dec).toEqual({ botToken: "12345:abcdef" });
    expect(await decryptJson(enc, "wrong-secret")).toBeNull();
    expect(maskSecret("12345:abcdef")).toBe("••••cdef");
  });
});

describe("config API (RBAC, monitors, settings, channels)", () => {
  it("blocks unauthenticated and viewer mutations", async () => {
    const { db } = createMockD1();
    const env = makeEnv(db);
    const viewerCookie = await sessionCookieFor(env, "member");

    const anon = await handleConfigApi(
      new Request("https://pulse.test/api/monitors", { method: "GET" }),
      "/api/monitors",
      env,
    );
    expect(anon?.status).toBe(401);

    const viewerPost = await handleConfigApi(
      new Request("https://pulse.test/api/monitors", {
        method: "POST",
        headers: { cookie: viewerCookie, "content-type": "application/json" },
        body: JSON.stringify({ config: { name: "Site", url: "https://example.com", paused: true } }),
      }),
      "/api/monitors",
      env,
    );
    expect(viewerPost?.status).toBe(403);
  });

  it("supports full monitor CRUD, quota enforcement, and immediate summary sync", async () => {
    const { db, kv } = createMockD1();
    const env = makeEnv(db);
    const adminCookie = await sessionCookieFor(env, "owner");

    // Create 1st monitor (paused so no external network fetch runs in unit test)
    const c1 = await handleConfigApi(
      new Request("https://pulse.test/api/monitors", {
        method: "POST",
        headers: { cookie: adminCookie, "content-type": "application/json" },
        body: JSON.stringify({ config: { name: "Main App", url: "https://app.example.com", paused: true } }),
      }),
      "/api/monitors",
      env,
    );
    expect(c1?.status).toBe(201);
    const b1 = (await c1!.json()) as { monitorId: string };
    expect(b1.monitorId).toBe("main-app");
    // Summary blob is immediately updated in kv
    const summaryRaw = kv.get("ws-1:blob:summary");
    expect(summaryRaw).toBeDefined();
    expect(JSON.parse(summaryRaw!).sites).toHaveLength(1);

    // Create 2nd monitor
    const c2 = await handleConfigApi(
      new Request("https://pulse.test/api/monitors", {
        method: "POST",
        headers: { cookie: adminCookie, "content-type": "application/json" },
        body: JSON.stringify({ config: { name: "Main App", url: "https://app2.example.com", paused: true } }),
      }),
      "/api/monitors",
      env,
    );
    expect(c2?.status).toBe(201);
    const b2 = (await c2!.json()) as { monitorId: string };
    expect(b2.monitorId).toBe("main-app-2");

    // 3rd monitor exceeds PULSE_MAX_MONITORS=2
    const c3 = await handleConfigApi(
      new Request("https://pulse.test/api/monitors", {
        method: "POST",
        headers: { cookie: adminCookie, "content-type": "application/json" },
        body: JSON.stringify({ config: { name: "Third", url: "https://third.example.com", paused: true } }),
      }),
      "/api/monitors",
      env,
    );
    expect(c3?.status).toBe(403);

    // Update & patch monitor
    const put = await handleConfigApi(
      new Request("https://pulse.test/api/monitors/main-app", {
        method: "PUT",
        headers: { cookie: adminCookie, "content-type": "application/json" },
        body: JSON.stringify({
          config: { name: "Main App Updated", url: "https://app.example.com", paused: true },
        }),
      }),
      "/api/monitors/main-app",
      env,
    );
    expect(put?.status).toBe(200);

    // Delete monitor
    const del = await handleConfigApi(
      new Request("https://pulse.test/api/monitors/main-app", {
        method: "DELETE",
        headers: { cookie: adminCookie },
      }),
      "/api/monitors/main-app",
      env,
    );
    expect(del?.status).toBe(200);
    expect(JSON.parse(kv.get("ws-1:blob:summary")!).sites).toHaveLength(1);
  });

  it("enforces default limit of 20 monitors per workspace when PULSE_MAX_MONITORS is unset", async () => {
    const { db } = createMockD1();
    const env = makeEnv(db, { PULSE_MAX_MONITORS: undefined });
    const adminCookie = await sessionCookieFor(env, "owner", "ws-limit");

    for (let i = 1; i <= 20; i++) {
      const res = await handleConfigApi(
        new Request("https://pulse.test/api/monitors", {
          method: "POST",
          headers: { cookie: adminCookie, "content-type": "application/json" },
          body: JSON.stringify({
            config: { name: `Target ${i}`, url: `https://s${i}.example.com`, paused: true },
          }),
        }),
        "/api/monitors",
        env,
      );
      expect(res?.status).toBe(201);
    }

    const twentyFirst = await handleConfigApi(
      new Request("https://pulse.test/api/monitors", {
        method: "POST",
        headers: { cookie: adminCookie, "content-type": "application/json" },
        body: JSON.stringify({
          config: { name: "Target 21", url: "https://s21.example.com", paused: true },
        }),
      }),
      "/api/monitors",
      env,
    );
    expect(twentyFirst?.status).toBe(403);
    const body = (await twentyFirst!.json()) as { error: string };
    expect(body.error).toContain("20/20");
  });

  it("persists workspace settings and encrypted channels without leaking plaintext secrets", async () => {
    const { db } = createMockD1();
    const env = makeEnv(db);
    const adminCookie = await sessionCookieFor(env, "owner");

    // Save settings
    const putSettings = await handleConfigApi(
      new Request("https://pulse.test/api/settings", {
        method: "PUT",
        headers: { cookie: adminCookie, "content-type": "application/json" },
        body: JSON.stringify({
          brand: { name: "Acme Pulse", primaryColor: "#f6821f" },
          defaults: { timeoutMs: 8000, retries: 1, degradedThresholdMs: 1500, sslWarnDays: 21 },
          groups: [{ name: "Core APIs", icon: "API" }],
          access: { publicStatusPage: false, publicDashboard: false },
        }),
      }),
      "/api/settings",
      env,
    );
    expect(putSettings?.status).toBe(200);

    const getSettings = await handleConfigApi(
      new Request("https://pulse.test/api/settings", { headers: { cookie: adminCookie } }),
      "/api/settings",
      env,
    );
    const settingsJson = (await getSettings!.json()) as {
      brand: { name: string };
      groups: { id: string }[];
      access: { publicStatusPage: boolean };
    };
    expect(settingsJson.brand.name).toBe("Acme Pulse");
    expect(settingsJson.groups[0]?.id).toBe("core-apis");
    expect(settingsJson.access.publicStatusPage).toBe(false);

    // Create channel
    const createCh = await handleConfigApi(
      new Request("https://pulse.test/api/channels", {
        method: "POST",
        headers: { cookie: adminCookie, "content-type": "application/json" },
        body: JSON.stringify({
          type: "telegram",
          name: "Ops Telegram",
          settings: { chatId: "-100999" },
          secrets: { botToken: "999999:TOP_SECRET_TOKEN" },
        }),
      }),
      "/api/channels",
      env,
    );
    expect(createCh?.status).toBe(201);
    const chBodyText = await createCh!.text();
    expect(chBodyText).not.toContain("TOP_SECRET_TOKEN");
    expect(chBodyText).toContain("••••OKEN");

    // Update channel without re-entering botToken -> keeps existing secret
    const updateCh = await handleConfigApi(
      new Request("https://pulse.test/api/channels/ops-telegram", {
        method: "PUT",
        headers: { cookie: adminCookie, "content-type": "application/json" },
        body: JSON.stringify({
          type: "telegram",
          name: "Ops Telegram Updated",
          settings: { chatId: "-100888" },
        }),
      }),
      "/api/channels/ops-telegram",
      env,
    );
    expect(updateCh?.status).toBe(200);
    const updJson = (await updateCh!.json()) as { channel: { secretHints: { botToken?: string } } };
    expect(updJson.channel.secretHints.botToken).toBe("••••OKEN");
  });
});
