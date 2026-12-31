import { describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env.js";
import {
  WorkspaceUsageBuffer,
  ensureWorkspaceQuotaAllowed,
  isTrackableWorkspaceId,
  isWorkspaceUnlimitedSaasLimits,
  reportWorkspaceUsageImmediate,
  resolveUsageIngestConfig,
  resolveUsageStatusUrl,
  sharedPulseUsageBuffer,
} from "../src/usage-reporter.js";

const baseEnv = (overrides: Partial<Env> = {}): Env =>
  ({
    DB: {} as D1Database,
    ASSETS: {} as Fetcher,
    ...overrides,
  }) as Env;

describe("pulse usage reporter", () => {
  it("filters out non-tenant workspaces", () => {
    expect(isTrackableWorkspaceId(undefined)).toBe(false);
    expect(isTrackableWorkspaceId("")).toBe(false);
    expect(isTrackableWorkspaceId("legacy")).toBe(false);
    expect(isTrackableWorkspaceId("cybersma-demo")).toBe(false);
    expect(isTrackableWorkspaceId("cybersma-status")).toBe(false);
    expect(isTrackableWorkspaceId("ws_abc123")).toBe(true);
  });

  it("derives ingest config from PLATFORM_SSO_VERIFY_URL and honors overrides", () => {
    expect(resolveUsageIngestConfig(baseEnv())).toBeNull();
    expect(
      resolveUsageIngestConfig(
        baseEnv({
          PLATFORM_SSO_VERIFY_URL: "https://cybersma.site/api/internal/pulse/sso/verify",
          PLATFORM_SSO_SERVICE_TOKEN: "sso-tok",
        }),
      ),
    ).toEqual({
      url: "https://cybersma.site/api/internal/usage/ingest",
      token: "sso-tok",
    });
    expect(
      resolveUsageIngestConfig(
        baseEnv({
          PLATFORM_USAGE_INGEST_URL: "https://ingest.example/v1",
          PORTAL_USAGE_INGEST_TOKEN: "override-tok",
          PORTAL_SERVICE_TOKEN: "portal-tok",
        }),
      ),
    ).toEqual({
      url: "https://ingest.example/v1",
      token: "override-tok",
    });
  });

  it("batches records and flushes at threshold", async () => {
    const mockFetch = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const env = baseEnv({
      PLATFORM_SSO_VERIFY_URL: "https://cybersma.site/api/internal/pulse/sso/verify",
      PORTAL_SERVICE_TOKEN: "pulse-tok",
    });
    const buffer = new WorkspaceUsageBuffer({ maxRequests: 2, maxD1WriteRows: 20, maxAgeMs: 60_000 });
    buffer.record("cybersma-demo", { requests: 10 });
    expect(buffer.pendingCount()).toBe(0);

    buffer.record("ws_1", { requests: 1, cpuMs: 10, d1ReadRows: 1 }, 1000);
    expect(await buffer.maybeFlush(env, mockFetch as unknown as typeof fetch, 1500)).toBe(0);
    buffer.record("ws_1", { requests: 1, cpuMs: 15, d1ReadRows: 2, d1WriteRows: 1 }, 1600);
    expect(await buffer.maybeFlush(env, mockFetch as unknown as typeof fetch, 1700)).toBe(1);

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://cybersma.site/api/internal/usage/ingest");
    expect((init.headers as Record<string, string>)["X-Portal-Service-Token"]).toBe("pulse-tok");
    expect(JSON.parse(String(init.body))).toEqual({
      workspaceId: "ws_1",
      productCode: "website-monitoring",
      requests: 2,
      cpuMs: 25,
      d1ReadRows: 3,
      d1WriteRows: 1,
    });
  });

  it("reports scheduled check usage immediately and swallows errors", async () => {
    const mockFetch = vi.fn(async () => new Response("ok", { status: 200 }));
    const env = baseEnv({
      PLATFORM_SSO_VERIFY_URL: "https://cybersma.site/api/internal/pulse/sso/verify",
      PORTAL_SERVICE_TOKEN: "pulse-tok",
    });
    expect(await reportWorkspaceUsageImmediate(env, "legacy", { requests: 2 }, mockFetch as unknown as typeof fetch)).toBe(false);
    expect(
      await reportWorkspaceUsageImmediate(
        env,
        "ws_9",
        { requests: 3, cpuMs: 150, d1ReadRows: 6, d1WriteRows: 5 },
        mockFetch as unknown as typeof fetch,
      ),
    ).toBe(true);

    const failingFetch = vi.fn(async () => {
      throw new Error("boom");
    });
    expect(
      await reportWorkspaceUsageImmediate(
        env,
        "ws_9",
        { requests: 1 },
        failingFetch as unknown as typeof fetch,
      ),
    ).toBe(false);
  });

  it("updates blocked state from guardrail responses and expires after TTL", async () => {
    const env = baseEnv({
      PLATFORM_SSO_VERIFY_URL: "https://cybersma.site/api/internal/pulse/sso/verify",
      PORTAL_SERVICE_TOKEN: "pulse-tok",
    });
    const blockedFetch = vi.fn(async () =>
      new Response(JSON.stringify({ ok: true, guardrail: { allowed: false } }), { status: 200 }),
    );
    await reportWorkspaceUsageImmediate(env, "ws_blk", { requests: 1 }, blockedFetch as unknown as typeof fetch);
    expect(sharedPulseUsageBuffer.isBlocked("ws_blk", Date.now())).toBe(true);
    // Survives the 5-minute cron gap
    expect(sharedPulseUsageBuffer.isBlocked("ws_blk", Date.now() + 5 * 60_000)).toBe(true);
    expect(sharedPulseUsageBuffer.isBlocked("ws_blk", Date.now() + 10 * 60_000 + 1_000)).toBe(false);

    const allowedFetch = vi.fn(async () =>
      new Response(JSON.stringify({ ok: true, guardrail: { allowed: true } }), { status: 200 }),
    );
    sharedPulseUsageBuffer.setBlocked("ws_blk", true);
    await reportWorkspaceUsageImmediate(env, "ws_blk", { requests: 1 }, allowedFetch as unknown as typeof fetch);
    expect(sharedPulseUsageBuffer.isBlocked("ws_blk", Date.now())).toBe(false);

    const buffer = new WorkspaceUsageBuffer({ maxRequests: 1 });
    buffer.record("ws_buf", { requests: 1 });
    await buffer.maybeFlush(env, blockedFetch as unknown as typeof fetch);
    expect(buffer.isBlocked("ws_buf", Date.now())).toBe(true);
    buffer.record("ws_buf", { requests: 1 });
    await buffer.maybeFlush(env, allowedFetch as unknown as typeof fetch);
    expect(buffer.isBlocked("ws_buf", Date.now())).toBe(false);
  });

  it("checks /api/internal/usage/status on cold isolates and caches allow/block decisions", async () => {
    sharedPulseUsageBuffer.resetCache();
    const env = baseEnv({
      PLATFORM_SSO_VERIFY_URL: "https://cybersma.org/api/internal/pulse/sso/verify",
      PORTAL_SERVICE_TOKEN: "pulse-tok",
    });
    const config = resolveUsageIngestConfig(env)!;
    expect(resolveUsageStatusUrl(config)).toBe("https://cybersma.org/api/internal/usage/status");

    const blockedStatus = vi.fn(async () =>
      new Response(JSON.stringify({ ok: true, guardrail: { allowed: false } }), { status: 200 }),
    );
    expect(await ensureWorkspaceQuotaAllowed(env, "ws_cold_blk", blockedStatus as unknown as typeof fetch, 1000)).toBe(false);
    expect(await ensureWorkspaceQuotaAllowed(env, "ws_cold_blk", blockedStatus as unknown as typeof fetch, 1000 + 5 * 60_000)).toBe(false);
    expect(blockedStatus).toHaveBeenCalledTimes(1);
    const [url] = blockedStatus.mock.calls[0] as unknown as [string];
    expect(url).toBe("https://cybersma.org/api/internal/usage/status?workspaceId=ws_cold_blk");

    const allowedStatus = vi.fn(async () =>
      new Response(JSON.stringify({ ok: true, guardrail: { allowed: true } }), { status: 200 }),
    );
    expect(await ensureWorkspaceQuotaAllowed(env, "ws_cold_ok", allowedStatus as unknown as typeof fetch, 1000)).toBe(true);
    expect(await ensureWorkspaceQuotaAllowed(env, "ws_cold_ok", allowedStatus as unknown as typeof fetch, 1000 + 5 * 60_000)).toBe(true);
    expect(allowedStatus).toHaveBeenCalledTimes(1);

    const failingStatus = vi.fn(async () => {
      throw new Error("network down");
    });
    expect(await ensureWorkspaceQuotaAllowed(env, "ws_fail_open", failingStatus as unknown as typeof fetch, 1000)).toBe(true);
  });

  it("caches unlimitedSaasLimits flag from /api/internal/usage/status", async () => {
    sharedPulseUsageBuffer.resetCache();
    const env = baseEnv({
      PLATFORM_SSO_VERIFY_URL: "https://cybersma.org/api/internal/pulse/sso/verify",
      PORTAL_SERVICE_TOKEN: "pulse-tok",
    });
    const fetchMock = vi.fn(async (url: string) => {
      const wsId = new URL(url).searchParams.get("workspaceId");
      return new Response(JSON.stringify({ ok: true, guardrail: { allowed: true }, unlimitedSaasLimits: wsId === "ws_vip" }), { status: 200 });
    });
    expect(await isWorkspaceUnlimitedSaasLimits(env, "ws_vip", fetchMock as unknown as typeof fetch, 5000)).toBe(true);
    expect(await isWorkspaceUnlimitedSaasLimits(env, "ws_vip", fetchMock as unknown as typeof fetch, 10_000)).toBe(true);
    expect(await isWorkspaceUnlimitedSaasLimits(env, "ws_std", fetchMock as unknown as typeof fetch, 5000)).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
