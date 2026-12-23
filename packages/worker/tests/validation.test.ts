import { describe, expect, it } from "vitest";
import {
  uniqueSlug,
  validateChannelInput,
  validateSiteConfig,
  validateWorkspaceSettings,
} from "../src/validation.js";

describe("validateSiteConfig", () => {
  it("accepts minimal http monitor (name + url) with sensible defaults", () => {
    const res = validateSiteConfig({ name: "Main Site", url: "https://example.com" });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.name).toBe("Main Site");
    expect(res.value.url).toBe("https://example.com");
    expect(res.value.type).toBe("http");
    expect(res.value.public).toBe(true);
    expect(res.value.paused).toBe(false);
  });

  it("allows internal/private addresses without SSRF blocking", () => {
    const res = validateSiteConfig({ name: "Homelab", url: "http://192.168.1.10:8080/health" });
    expect(res.ok).toBe(true);
  });

  it("rejects missing name or non-http(s) url", () => {
    expect(validateSiteConfig({ url: "https://example.com" }).ok).toBe(false);
    expect(validateSiteConfig({ name: "Bad", url: "ftp://example.com" }).ok).toBe(false);
    expect(validateSiteConfig({ name: "Bad", url: "not a url" }).ok).toBe(false);
  });

  it("validates tcp monitors with embedded or separate port", () => {
    expect(validateSiteConfig({ name: "DB", type: "tcp", url: "db.local:5432" }).ok).toBe(true);
    expect(validateSiteConfig({ name: "DB", type: "tcp", url: "db.local", port: 5432 }).ok).toBe(true);
    expect(validateSiteConfig({ name: "DB", type: "tcp", url: "db.local" }).ok).toBe(false);
    expect(validateSiteConfig({ name: "DB", type: "tcp", url: "db.local", port: 70000 }).ok).toBe(false);
  });

  it("normalizes bare hostnames for ssl and domain check types", () => {
    const ssl = validateSiteConfig({ name: "Cert", type: "ssl", url: "example.com" });
    expect(ssl.ok).toBe(true);
    if (ssl.ok) {
      expect(ssl.value.url).toBe("https://example.com");
      expect(ssl.value.ssl).toBe(true);
    }

    const dom = validateSiteConfig({ name: "Reg", type: "domain", url: "example.org" });
    expect(dom.ok).toBe(true);
    if (dom.ok) {
      expect(dom.value.url).toBe("https://example.org");
      expect(dom.value.domain).toBe(true);
    }
  });

  it("validates advanced HTTP fields and thresholds", () => {
    const res = validateSiteConfig({
      name: "API",
      url: "https://api.example.com/health",
      method: "post",
      expectedStatus: [200, 201],
      keyword: "healthy",
      headers: { Authorization: "Bearer ${TOKEN}" },
      expectJson: [{ path: "status", equals: "ok" }],
      timeoutMs: 5000,
      retries: 3,
      degradedThresholdMs: 1200,
      ssl: { warnDays: 21 },
      domain: { warnDays: [30, 7] },
      tags: ["prod", "api", "prod"],
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.method).toBe("POST");
    expect(res.value.expectedStatus).toEqual([200, 201]);
    expect(res.value.tags).toEqual(["prod", "api"]);
    expect(res.value.expectJson).toEqual([{ path: "status", equals: "ok" }]);
  });
});

describe("uniqueSlug", () => {
  it("appends numeric suffixes to avoid collisions", () => {
    const existing = new Set(["api", "api-2"]);
    expect(uniqueSlug("API", existing)).toBe("api-3");
    expect(uniqueSlug("Website", existing)).toBe("website");
  });
});

describe("validateWorkspaceSettings", () => {
  it("validates brand color, groups, defaults, and access", () => {
    const ok = validateWorkspaceSettings({
      brand: { name: "Acme Status", primaryColor: "#22c55e", website: "https://acme.com" },
      defaults: { timeoutMs: 8000, retries: 1, degradedThresholdMs: 1500, sslWarnDays: 14 },
      groups: [{ name: "Core APIs" }, { name: "Core APIs" }],
      access: { publicStatusPage: true, publicDashboard: false },
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.value.groups.map((g) => g.id)).toEqual(["core-apis", "core-apis-2"]);
    }

    const badColor = validateWorkspaceSettings({
      brand: { primaryColor: "not-hex" },
    });
    expect(badColor.ok).toBe(false);
  });
});

describe("validateChannelInput", () => {
  it("requires credentials on create and preserves existing secrets on update", () => {
    expect(
      validateChannelInput({ type: "telegram", name: "Ops", settings: { chatId: "-1001" } }).ok,
    ).toBe(false);

    const created = validateChannelInput({
      type: "telegram",
      name: "Ops",
      settings: { chatId: "-1001" },
      secrets: { botToken: "123:secret" },
      events: ["down", "up"],
    });
    expect(created.ok).toBe(true);

    const updated = validateChannelInput(
      { type: "telegram", name: "Ops Renamed", settings: { chatId: "-1002" } },
      { botToken: "123:secret" },
    );
    expect(updated.ok).toBe(true);
    if (updated.ok) {
      expect(updated.value.secrets.botToken).toBe("123:secret");
      expect(updated.value.settings.chatId).toBe("-1002");
    }
  });
});
