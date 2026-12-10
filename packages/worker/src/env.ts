/** Worker bindings (wrangler.toml) + secrets. */
export interface Env {
  /** D1 database binding (points + kv tables). */
  DB: D1Database;
  /** Static dashboard assets. */
  ASSETS: Fetcher;
  /** How often (hours) to refresh the slow SSL + domain probes. Default 6. */
  SSL_REFRESH_HOURS?: string;
  /** HMAC key for signing Pulse session cookies (Worker secret). */
  PULSE_SESSION_SECRET?: string;
  /** Backwards-compatible alias for an existing Blip installation. */
  BLIP_SESSION_SECRET?: string;
  /** CyberSMA Platform SSO start/verify contract. */
  PLATFORM_SSO_START_URL?: string;
  PLATFORM_SSO_VERIFY_URL?: string;
  PLATFORM_SSO_SERVICE_TOKEN?: string;
  PORTAL_SERVICE_TOKEN?: string;
  /** Optional deployment workspace guard for a dedicated Pulse hostname. */
  CYBERSMA_WORKSPACE_ID?: string;
  /**
   * Per-principal passwords, as secrets named BLIP_PW_<ID> (uppercased id).
   * Accessed dynamically; declared via index signature.
   */
  [key: string]: unknown;
}
