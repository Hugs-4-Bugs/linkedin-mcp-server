/**
 * Validated application configuration.
 *
 * Boundary rule (CODING_STANDARDS): all env input is parsed here with zod and
 * nothing else in the codebase reads process.env directly. Invalid config
 * fails fast at startup instead of failing mid-request.
 */
import * as z from 'zod/v4';

export const ENVIRONMENTS = ['local', 'staging', 'production'] as const;
export type Environment = (typeof ENVIRONMENTS)[number];

/** Fixed self-serve scope set (ADR-012, owner decision D-A1). */
export const LINKEDIN_SCOPES = ['openid', 'profile', 'email', 'w_member_social'] as const;

/**
 * Explicit env boolean parsing: accepts ONLY the strings 'true' and 'false'
 * (case-insensitive, trimmed) — and the literal booleans for non-env callers.
 * Anything else is malformed and fails safely (ConfigError at startup) rather
 * than falling back to JS truthiness. This matters because
 * `z.coerce.boolean()` applies `Boolean()`, so the string 'false' would
 * coerce to `true` and silently ENABLE billing for an operator who
 * explicitly disabled it (M9 verification defect 1).
 */
export function parseEnvBoolean(value: string | boolean | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'boolean') return value;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'true') return true;
  if (normalized === 'false') return false;
  // Malformed ('yes', '0', 'off', garbage): fail safely by rejecting.
  throw new ConfigError([
    { path: ['BILLING_ENABLED'], message: `must be 'true' or 'false', got '${value}'` },
  ] as never);
}

/**
 * Zod-backed env string boolean: 'true' → true, 'false' → false, unset →
 * default. Malformed values surface as normal zod validation failures
 * (fail-fast at startup), never truthiness coercion.
 */
function envBoolean(defaultValue: boolean) {
  return z
    .union([z.literal(true), z.literal(false), z.string()])
    .transform((v, ctx) => {
      if (typeof v === 'boolean') return v;
      const normalized = v.trim().toLowerCase();
      if (normalized === 'true') return true;
      if (normalized === 'false') return false;
      ctx.issues.push({ code: 'custom', input: v, message: `must be 'true' or 'false', got '${v}'` });
      return z.NEVER;
    })
    .default(defaultValue);
}

const ConfigSchema = z.object({
  ENVIRONMENT: z.enum(ENVIRONMENTS),
  SERVER_NAME: z.string().min(1).default('linkedin-mcp-server'),
  SERVER_VERSION: z
    .string()
    .regex(/^\d+\.\d+\.\d+$/, 'SERVER_VERSION must be semver')
    .default('0.8.0'),
  HTTP_HOST: z.string().default('127.0.0.1'),
  HTTP_PORT: z.coerce.number().int().min(1).max(65535).default(3333),
  // M2 OAuth provider selection: 'mock' (default in local) or 'linkedin' (real 3LO).
  OAUTH_PROVIDER: z.enum(['mock', 'linkedin']).default('mock'),
  // Real 3LO credentials (linkedin provider): all-or-none.
  LINKEDIN_CLIENT_ID: z.string().min(1).optional(),
  LINKEDIN_CLIENT_SECRET: z.string().min(1).optional(),
  LINKEDIN_REDIRECT_URI: z.url().optional(),
  // Token vault master key (base64, 32 bytes). Optional in local; required
  // whenever a token vault is constructed (ADR-008). Dev fallback: derived
  // ephemeral key generated at startup when unset — tokens then survive only
  // the process lifetime, which is acceptable for local dev only.
  TOKEN_VAULT_KEY: z.base64().optional(),
  // JSON object of previous key ids to base64 keys, retained only during rotation.
  // Example: {\"0123456789abcdef\":\"<base64-32-byte-key>\"}
  TOKEN_VAULT_PREVIOUS_KEYS: z.string().default(''),
  // State store TTL for OAuth 'state' (seconds), default 600 (10 min).
  OAUTH_STATE_TTL_SECONDS: z.coerce.number().int().min(30).max(3600).default(600),
  // --- M4 publishing safety limits (application-level, NOT LinkedIn quotas) ---
  // LinkedIn publishes no numeric per-member/day quota in documentation
  // (Phase 2 finding, ADR-015). These are OUR conservative safety limits:
  // a per-tenant daily publication budget and a duplicate-content window.
  // They can tighten safety; they can NEVER widen authorization, scope or
  // confirmation requirements — those are code-enforced, not configurable.
  PUBLISH_DAILY_LIMIT: z.coerce.number().int().min(1).max(100).default(12),
  PUBLISH_DUPLICATE_WINDOW_MINUTES: z.coerce.number().int().min(1).max(1440).default(10),
  // --- M5 persistence + remote authentication (ADR-018/019) ---
  // DATABASE_URL: postgres://... (staging/prod persistence) or
  // sqlite:file (local dev persistence). Unset = in-memory (M2–M4 behavior).
  DATABASE_URL: z.string().min(1).optional(),
  DATABASE_SSL: envBoolean(false),
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(50).default(8),
  DATABASE_CONNECTION_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60000).default(10000),
  DATABASE_IDLE_TIMEOUT_MS: z.coerce.number().int().min(1000).max(300000).default(30000),
  DATABASE_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120000).default(10000),
  // Auth mode for the remote HTTP surface: 'session' (real, SQL-backed) or
  // 'mock' (deterministic tests only — REJECTED in staging/production).
  AUTH_MODE: z.enum(['session', 'mock']).default('session'),
  // Session lifetime (seconds), default 8h.
  SESSION_TTL_SECONDS: z.coerce.number().int().min(300).max(86400).default(28800),
  // Retention sweeper interval (seconds), default 1h; 0 disables periodic
  // sweeping (a boot sweep still runs) — M7 issue #16, ADR-010.
  RETENTION_SWEEP_INTERVAL_SECONDS: z.coerce.number().int().min(0).max(86400).default(3600),
  // Audit log retention horizon (days), default 90 — M7 issue #16.
  AUDIT_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(90),
  // HTTP request body cap in MiB (default 1; MCP JSON-RPC is small).
  MAX_BODY_MIB: z.coerce.number().min(1).max(16).default(1),
  // Per-IP request rate limit (requests per minute, default 120).
  HTTP_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(10).max(6000).default(120),
  /** Issue #32: only when this is set (e.g. '172.18.0.2') will the
   * server trust X-Forwarded-For from THAT exact peer for rate-limit
   * identity. Unset = socket address only (safe default; no spoofing). */
  HTTP_TRUSTED_PROXY: z.string().regex(/^[0-9a-fA-F.:]+$/).optional(),
  // UI cookie name (session).
  SESSION_COOKIE_NAME: z.string().min(1).default('lkm_session'),
  // --- M9 hosted billing (issues #13/#14) ---
  // Billing is OFF by default: self-hosted installs never touch hosted
  // payment, billing APIs or entitlement services (issue #14 constraint).
  // Enabling requires hosted persistence (DATABASE_URL) + a webhook secret
  // (fail-closed cross-field rule below) — test-mode only (ADR-024).
  // NOTE: explicit envBoolean, NOT z.coerce.boolean — the string 'false'
  // must never coerce to true (M9 verification defect 1).
  BILLING_ENABLED: envBoolean(false),
  // Razorpay webhook secret (dashboard-configured; test mode in staging).
  // Secret material: never logged (billing logger redaction is test-covered).
  RAZORPAY_WEBHOOK_SECRET: z.string().min(16).optional(),
  // Plan limits: planId -> monthly tool-call allowance (hosted tiers).
  BILLING_PLAN_LIMITS: z.string().default('{"pro":500,"team":5000}'),
  // Entitlement read-cache TTL seconds (bounded staleness; purge-on-write).
  BILLING_CACHE_TTL_SECONDS: z.coerce.number().int().min(5).max(600).default(60),
  // --- Batch 2 (issue #40): official media publishing gate ---
  // Fail-closed: media tools operate ONLY when explicitly enabled. Absent
  // LinkedIn app media-upload access, the capability reports not-available
  // rather than attempting calls that would be rejected. Requires the real
  // provider (mock provider is a deterministic test seam, not a live path).
  LINKEDIN_MEDIA_ENABLED: envBoolean(false),
  // Fail-closed Documents API gate; enabled only after LinkedIn app entitlement is approved.
  LINKEDIN_DOCUMENTS_ENABLED: envBoolean(false),
  LINKEDIN_VIDEOS_ENABLED: envBoolean(false),
  // Draft retention (issue #39): days a draft survives from last edit.
  // Fail-safe default 90d; the sweeper enforces it in the deployed
  // runtime (verified by the retention integration tests).
  DRAFT_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(90),
  // --- Batch 4 (issue #42): external research adapters ---
  // Master gate + origin allowlist. Fail-closed: research fetching is OFF
  // until the owner enables it AND lists permitted public origins.
  RESEARCH_ENABLED: envBoolean(false),
  // Comma-separated https host suffixes the public-web adapter may
  // fetch (e.g. 'docs.example.org,www.example.org'). Empty = adapter
  // stays disabled with a truthful reason.
  RESEARCH_ALLOWED_ORIGINS: z.string().default(''),
  // Run 2 closure (#43 privacy): retention horizons for the local
  // user-content records — same semantics/configurability as drafts.
  MESSAGING_DRAFT_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(90),
  METRIC_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(90),
  // --- ChatGPT Cloud MCP connector (issues #52/#10): the server acts as an
  // OAuth 2.1 authorization server for remote MCP clients (RFC 9728 protected
  // resource + MCP authorization spec). The issuer URL is the externally
  // reachable origin (scheme + host + optional port) behind the TLS proxy;
  // the well-known documents, authorization/token/registration endpoints and
  // issued tokens' `iss` are all derived from it. Fail-closed in remote
  // mode: without an issuer there is nothing to advertise, so the OAuth
  // routes report not-configured instead of guessing an internal address.
  MCP_OAUTH_ISSUER: z.url().optional(),
  // Access-token lifetime (seconds). MCP clients refresh transparently, so
  // this can be short; refresh tokens carry the session TTL instead.
  MCP_OAUTH_ACCESS_TTL_SECONDS: z.coerce.number().int().min(60).max(86400).default(900),
  // Dynamic client registration (RFC 7591) for connector clients. Enabled
  // whenever an issuer is set — ChatGPT registers itself once per connection
  // and there is no practical static-client channel for it.
  MCP_OAUTH_DCR_ENABLED: envBoolean(true),
});

export type AppConfig = z.infer<typeof ConfigSchema>;

export class ConfigError extends Error {
  constructor(readonly issues: z.core.$ZodIssue[]) {
    super(`Invalid configuration:\n${issues.map((i) => `  ${String(i.path)}: ${i.message}`).join('\n')}`);
    this.name = 'ConfigError';
  }
}

/**
 * Parse configuration from a raw env-like mapping (default: process.env).
 * Exported for tests; `loadConfig()` is the production entry.
 */
export function parseConfig(raw: Record<string, string | undefined>): AppConfig {
  const result = ConfigSchema.safeParse(raw);
  if (!result.success) {
    throw new ConfigError(result.error.issues);
  }
  const cfg = result.data;
  // Cross-field rule: local must not bind beyond loopback; staging and
  // production may bind 0.0.0.0 (behind a TLS-terminating proxy).
  if (cfg.ENVIRONMENT === 'local' && !['127.0.0.1', 'localhost', '::1'].includes(cfg.HTTP_HOST)) {
    throw new ConfigError([
      { path: ['HTTP_HOST'], message: `local environment must bind loopback, got ${cfg.HTTP_HOST}` },
    ] as never);
  }
  // --- M5 production fail-fast rules (ADR-019) ---
  // Production: no mock anything (auth or OAuth provider), persistence REQUIRED.
  if (cfg.ENVIRONMENT === 'production') {
    if (cfg.AUTH_MODE === 'mock') {
      throw new ConfigError([
        { path: ['AUTH_MODE'], message: 'production rejects mock authentication (fail-fast)' },
      ] as never);
    }
    if (cfg.OAUTH_PROVIDER === 'mock') {
      throw new ConfigError([
        { path: ['OAUTH_PROVIDER'], message: 'production rejects the mock OAuth provider (fail-fast)' },
      ] as never);
    }
    if (cfg.DATABASE_URL === undefined) {
      throw new ConfigError([
        { path: ['DATABASE_URL'], message: 'production requires persistent storage (fail-fast)' },
      ] as never);
    }
    if (cfg.TOKEN_VAULT_KEY === undefined) {
      throw new ConfigError([
        { path: ['TOKEN_VAULT_KEY'], message: 'production requires TOKEN_VAULT_KEY (fail-fast)' },
      ] as never);
    }
    if (!cfg.DATABASE_URL.startsWith('postgres://') && !cfg.DATABASE_URL.startsWith('postgresql://')) {
      throw new ConfigError([
        { path: ['DATABASE_URL'], message: 'production requires PostgreSQL persistence (fail-fast)' },
      ] as never);
    }
    if (!cfg.DATABASE_SSL) {
      throw new ConfigError([
        { path: ['DATABASE_SSL'], message: 'production PostgreSQL connections require certificate-verified TLS (DATABASE_SSL=true)' },
      ] as never);
    }
  }
  // Mock auth is tolerated ONLY in local (tests/local HTTP dev).
  if (cfg.AUTH_MODE === 'mock' && cfg.ENVIRONMENT !== 'local') {
    throw new ConfigError([
      { path: ['AUTH_MODE'], message: 'mock authentication is local-only (fail-fast)' },
    ] as never);
  }
  // --- ChatGPT Cloud MCP OAuth (issues #52/#10) ---
  // The MCP authorization-server surface only exists when an issuer URL is
  // configured. Remote environments that set it MUST run real persistence:
  // OAuth clients, consents and tokens are durable state; an in-memory AS
  // would lose registrations on restart and silently break connectors.
  if (cfg.MCP_OAUTH_ISSUER !== undefined && cfg.DATABASE_URL === undefined && cfg.ENVIRONMENT !== 'local') {
    throw new ConfigError([
      { path: ['MCP_OAUTH_ISSUER'], message: 'MCP OAuth requires persistent storage (DATABASE_URL, fail-closed)' },
    ] as never);
  }
  // --- M9 billing fail-closed cross-field rules (issues #13/#14) ---
  // Enabling billing without hosted persistence or a webhook secret is a
  // misconfiguration: reject at startup instead of failing per-request.
  if (cfg.BILLING_ENABLED) {
    if (cfg.DATABASE_URL === undefined) {
      throw new ConfigError([
        { path: ['BILLING_ENABLED'], message: 'billing requires hosted persistence (DATABASE_URL, fail-closed)' },
      ] as never);
    }
    if (cfg.RAZORPAY_WEBHOOK_SECRET === undefined) {
      throw new ConfigError([
        { path: ['RAZORPAY_WEBHOOK_SECRET'], message: 'billing requires RAZORPAY_WEBHOOK_SECRET (fail-closed)' },
      ] as never);
    }
  }
  // Real LinkedIn provider requires the full credential triple.
  if (cfg.OAUTH_PROVIDER === 'linkedin') {
    const missing = [
      ['LINKEDIN_CLIENT_ID', cfg.LINKEDIN_CLIENT_ID],
      ['LINKEDIN_CLIENT_SECRET', cfg.LINKEDIN_CLIENT_SECRET],
      ['LINKEDIN_REDIRECT_URI', cfg.LINKEDIN_REDIRECT_URI],
    ]
      .filter(([, v]) => v === undefined)
      .map(([k]) => k);
    if (missing.length > 0) {
      throw new ConfigError([
        { path: ['OAUTH_PROVIDER'], message: `linkedin provider requires ${missing.join(', ')}` },
      ] as never);
    }
  }
  return cfg;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  return parseConfig(env);
}
