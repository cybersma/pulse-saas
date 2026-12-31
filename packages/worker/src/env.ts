/** Worker bindings (wrangler.toml) + secrets. */
export interface Env {
  /** D1 database binding (points + kv tables). */
  DB: D1Database;
  /** Static dashboard assets. */
  ASSETS: Fetcher;
  /** R2 bucket hosting public Pulse Local Agent binaries, MSI, and checksums. */
  AGENT_RELEASES?: R2Bucket;
  /** Cloudflare Service Binding to cybersma-platform for cross-SaaS events. */
  PLATFORM_SERVICE?: Fetcher;
  /** How often (hours) to refresh the slow SSL + domain probes. Default 6. */
  SSL_REFRESH_HOURS?: string;
  /** HMAC key for signing Pulse session cookies (Worker secret). */
  PULSE_SESSION_SECRET?: string;
  /** Backwards-compatible alias for an existing Blip installation. */
  BLIP_SESSION_SECRET?: string;
  /** Dedicated encryption key for workspace channel secrets in D1. */
  PULSE_CONFIG_ENCRYPTION_KEY?: string;
  /** Optional monitor quota per workspace (defaults to 20 when unset). */
  PULSE_MAX_MONITORS?: string;
  /** Optional Local Agent quota per workspace (defaults to 3 when unset). */
  PULSE_MAX_AGENTS?: string;
  /** GitHub repository (`owner/repo`) hosting Pulse Local Agent release binaries & MSI. */
  PULSE_AGENT_RELEASE_REPO?: string;
  /** Cap raw history points kept per monitor (defaults to 288 = 24h @ 5 min for Free Plan). */
  PULSE_MAX_HISTORY_POINTS?: string;
  /** Soft cap on external fetch subrequests per scheduled run (defaults to 40 for Free Plan 50-subrequest limit). */
  PULSE_SUBREQUEST_BUDGET?: string;
  /** Optional cap on per-check retries to conserve subrequests on Free Plan (defaults to 1). */
  PULSE_MAX_RETRIES?: string;
  /** Opt-in: set "true" to also append audit rows to the `points` table (disabled by default to cut D1 writes by 75%). */
  PULSE_WRITE_RAW_POINTS?: string;
  /** CyberSMA Platform SSO start/verify contract. */
  PLATFORM_SSO_START_URL?: string;
  PLATFORM_SSO_VERIFY_URL?: string;
  PLATFORM_SSO_SERVICE_TOKEN?: string;
  PLATFORM_USAGE_INGEST_URL?: string;
  PORTAL_USAGE_INGEST_TOKEN?: string;
  PORTAL_SERVICE_TOKEN?: string;
  /** Optional deployment workspace guard for a dedicated Pulse hostname. */
  CYBERSMA_WORKSPACE_ID?: string;
  /** Optional BYOC workspace isolation guard (when running in customer Cloudflare account). */
  BYOC_MODE?: string;
  BYOC_WORKSPACE_ID?: string;
  /** Optional comma-separated hostname(s) that serve a standalone public status page at `/`. */
  PULSE_STATUS_HOSTNAME?: string;
  /** Workspace ID served on PULSE_STATUS_HOSTNAME (defaults to "cybersma-status"). */
  PULSE_STATUS_WORKSPACE_ID?: string;
  /** Optional comma-separated hostname(s) that serve a read-only public demo dashboard at `/`. */
  PULSE_DEMO_HOSTNAME?: string;
  /** Workspace ID served on PULSE_DEMO_HOSTNAME (defaults to "cybersma-demo"). */
  PULSE_DEMO_WORKSPACE_ID?: string;
  /** Allow the embedded demo configuration only in an explicit local setup. */
  PULSE_ALLOW_LEGACY_CONFIG?: string;
  /**
   * Per-principal passwords, as secrets named BLIP_PW_<ID> (uppercased id).
   * Accessed dynamically; declared via index signature.
   */
  [key: string]: unknown;
}
