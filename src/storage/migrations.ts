/**
 * Migrations (M5, ADR-018): one ordered list of schema steps, applied to
 * both Postgres and SQLite. Dialect differences are confined to type names
 * in each step's two variants. Migration state persists in
 * schema_migrations; apply() is idempotent and safe to run at startup.
 *
 * Every tenant-owned table carries a `tenant_id` column and every query in
 * the persistent stores filters by it — tenant isolation is enforced at
 * the storage boundary, not only at the service boundary.
 *
 * Encryption: tokens are sealed by the SAME AES-256-GCM envelope as M2–M4
 * before insertion (the vault encrypts; the DB stores ciphertext). The
 * DB never sees plaintext access tokens; encryption keys come from env
 * (TOKEN_VAULT_KEY), never from the DB.
 */
import type { SqlExecutor } from './sqlExecutor.js';
import { createLogger } from '../observability/logger.js';

const log = createLogger('storage:migrations');

// SQLite DatabaseSync calls are synchronous. Serialize migration attempts
// within one Node process so a second connection never blocks the event loop
// while the first connection is waiting to resume its transaction. The
// sentinel write below remains the cross-process lock.
let sqliteMigrationQueue: Promise<void> = Promise.resolve();

async function withSqliteMigrationMutex<T>(work: () => Promise<T>): Promise<T> {
  const previous = sqliteMigrationQueue;
  let release!: () => void;
  sqliteMigrationQueue = new Promise<void>((resolve) => { release = resolve; });
  await previous;
  try {
    return await work();
  } finally {
    release();
  }
}

export interface Migration {
  readonly id: number;
  readonly name: string;
  readonly postgres: readonly string[];
  readonly sqlite: readonly string[];
}

export const MIGRATIONS: readonly Migration[] = [

  // m4 (issue #39 / Batch 1): persistent, tenant+user-owned drafts with
  // optimistic versioning. Keyset pagination needs the (updated_at, id)
  // index; retention sweeps delete by updated_at (ADR-010 TTL class).
  {
    id: 4,
    name: 'persistent drafts',
    postgres: [
      `CREATE TABLE IF NOT EXISTS drafts (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        text TEXT NOT NULL,
        title TEXT,
        version INTEGER NOT NULL DEFAULT 1,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX IF NOT EXISTS idx_drafts_owner_page ON drafts(tenant_id, user_id, updated_at DESC, id DESC)`,
    ],
    sqlite: [
      `CREATE TABLE IF NOT EXISTS drafts (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        text TEXT NOT NULL,
        title TEXT,
        version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_drafts_owner_page ON drafts(tenant_id, user_id, updated_at DESC, id DESC)`,
    ],
  },
  {
    id: 1,
    name: 'core tables',
    postgres: [
      `CREATE TABLE IF NOT EXISTS schema_migrations (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        tenant_id TEXT NOT NULL UNIQUE,
        role TEXT NOT NULL DEFAULT 'member',
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        disabled_at TIMESTAMPTZ
      )`,
      `CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        csrf_token_hash TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        expires_at TIMESTAMPTZ NOT NULL,
        revoked_at TIMESTAMPTZ
      )`,
      `CREATE TABLE IF NOT EXISTS linkedin_tokens (
        tenant_id TEXT PRIMARY KEY,
        ciphertext TEXT NOT NULL,
        iv TEXT NOT NULL,
        auth_tag TEXT NOT NULL,
        expires_at BIGINT NOT NULL,
        scopes TEXT NOT NULL,
        member_sub TEXT,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE TABLE IF NOT EXISTS oauth_states (
        state TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        redirect_uri TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        expires_at TIMESTAMPTZ NOT NULL,
        consumed_at TIMESTAMPTZ
      )`,
      `CREATE TABLE IF NOT EXISTS publish_operations (
        tenant_id TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        state TEXT NOT NULL,
        post_urn TEXT,
        attempts INTEGER NOT NULL DEFAULT 1,
        started_at TIMESTAMPTZ NOT NULL,
        ended_at TIMESTAMPTZ,
        PRIMARY KEY (tenant_id, content_hash)
      )`,
      `CREATE TABLE IF NOT EXISTS publish_budgets (
        tenant_id TEXT PRIMARY KEY,
        window_ms BIGINT NOT NULL,
        capacity INTEGER NOT NULL,
        hits TEXT NOT NULL DEFAULT '[]',
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE TABLE IF NOT EXISTS api_tokens (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        token_hash TEXT NOT NULL,
        label TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        last_used_at TIMESTAMPTZ,
        revoked_at TIMESTAMPTZ
      )`,
      `CREATE TABLE IF NOT EXISTS audit_log (
        id BIGSERIAL PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        actor TEXT NOT NULL,
        action TEXT NOT NULL,
        detail TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id)`,
      `CREATE INDEX IF NOT EXISTS idx_sessions_expiry ON sessions(expires_at)`,
      `CREATE INDEX IF NOT EXISTS idx_tokens_tenant ON linkedin_tokens(tenant_id)`,
      `CREATE INDEX IF NOT EXISTS idx_states_tenant ON oauth_states(tenant_id)`,
      `CREATE INDEX IF NOT EXISTS idx_ops_tenant ON publish_operations(tenant_id)`,
      `CREATE INDEX IF NOT EXISTS idx_api_tokens_tenant ON api_tokens(tenant_id)`,
      `CREATE INDEX IF NOT EXISTS idx_audit_tenant_time ON audit_log(tenant_id, created_at DESC)`,
    ],
    sqlite: [
      `CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        tenant_id TEXT NOT NULL UNIQUE,
        role TEXT NOT NULL DEFAULT 'member',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        disabled_at TEXT
      )`,
      `CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        csrf_token_hash TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        expires_at TEXT NOT NULL,
        revoked_at TEXT
      )`,
      `CREATE TABLE IF NOT EXISTS linkedin_tokens (
        tenant_id TEXT PRIMARY KEY,
        ciphertext TEXT NOT NULL,
        iv TEXT NOT NULL,
        auth_tag TEXT NOT NULL,
        expires_at BIGINT NOT NULL,
        scopes TEXT NOT NULL,
        member_sub TEXT,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`,
      `CREATE TABLE IF NOT EXISTS oauth_states (
        state TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        redirect_uri TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        expires_at TEXT NOT NULL,
        consumed_at TEXT
      )`,
      `CREATE TABLE IF NOT EXISTS publish_operations (
        tenant_id TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        state TEXT NOT NULL,
        post_urn TEXT,
        attempts INTEGER NOT NULL DEFAULT 1,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        PRIMARY KEY (tenant_id, content_hash)
      )`,
      `CREATE TABLE IF NOT EXISTS publish_budgets (
        tenant_id TEXT PRIMARY KEY,
        window_ms BIGINT NOT NULL,
        capacity INTEGER NOT NULL,
        hits TEXT NOT NULL DEFAULT '[]',
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`,
      `CREATE TABLE IF NOT EXISTS api_tokens (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        token_hash TEXT NOT NULL,
        label TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        last_used_at TEXT,
        revoked_at TEXT
      )`,
      `CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id TEXT NOT NULL,
        actor TEXT NOT NULL,
        action TEXT NOT NULL,
        detail TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`,
      `CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id)`,
      `CREATE INDEX IF NOT EXISTS idx_sessions_expiry ON sessions(expires_at)`,
      `CREATE INDEX IF NOT EXISTS idx_tokens_tenant ON linkedin_tokens(tenant_id)`,
      `CREATE INDEX IF NOT EXISTS idx_states_tenant ON oauth_states(tenant_id)`,
      `CREATE INDEX IF NOT EXISTS idx_ops_tenant ON publish_operations(tenant_id)`,
      `CREATE INDEX IF NOT EXISTS idx_api_tokens ON api_tokens(tenant_id)`,
      `CREATE INDEX IF NOT EXISTS idx_audit_tenant_time ON audit_log(tenant_id, created_at DESC)`,
    ],
  },
  {
    // M9 (issues #13/#14): billing tables. webhook_events.event_id is the
    // replay/duplicate boundary (unique constraint); entitlements +
    // usage_counters are tenant-scoped like every other tenant-owned table.
    id: 2,
    name: 'billing tables',
    postgres: [
      `CREATE TABLE IF NOT EXISTS webhook_events (
        event_id TEXT PRIMARY KEY,
        code TEXT NOT NULL,
        subscription_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        occurred_at TIMESTAMPTZ NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS subscriptions (
        tenant_id TEXT PRIMARY KEY,
        subscription_id TEXT NOT NULL,
        plan_id TEXT NOT NULL,
        provider_status TEXT NOT NULL,
        entitlement_status TEXT NOT NULL,
        grace_ends_at TIMESTAMPTZ,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE TABLE IF NOT EXISTS entitlements (
        tenant_id TEXT PRIMARY KEY,
        plan_id TEXT NOT NULL,
        status TEXT NOT NULL,
        grace_ends_at TIMESTAMPTZ,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE TABLE IF NOT EXISTS usage_counters (
        tenant_id TEXT NOT NULL,
        counter TEXT NOT NULL,
        window_ms BIGINT NOT NULL,
        hits TEXT NOT NULL DEFAULT '[]',
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (tenant_id, counter)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_webhook_events_tenant ON webhook_events(tenant_id)`,
      `CREATE INDEX IF NOT EXISTS idx_subscriptions_tenant ON subscriptions(tenant_id)`,
      `CREATE INDEX IF NOT EXISTS idx_usage_counters_tenant ON usage_counters(tenant_id)`,
    ],
    sqlite: [
      `CREATE TABLE IF NOT EXISTS webhook_events (
        event_id TEXT PRIMARY KEY,
        code TEXT NOT NULL,
        subscription_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        occurred_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS subscriptions (
        tenant_id TEXT PRIMARY KEY,
        subscription_id TEXT NOT NULL,
        plan_id TEXT NOT NULL,
        provider_status TEXT NOT NULL,
        entitlement_status TEXT NOT NULL,
        grace_ends_at TEXT,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`,
      `CREATE TABLE IF NOT EXISTS entitlements (
        tenant_id TEXT PRIMARY KEY,
        plan_id TEXT NOT NULL,
        status TEXT NOT NULL,
        grace_ends_at TEXT,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`,
      `CREATE TABLE IF NOT EXISTS usage_counters (
        tenant_id TEXT NOT NULL,
        counter TEXT NOT NULL,
        window_ms BIGINT NOT NULL,
        hits TEXT NOT NULL DEFAULT '[]',
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (tenant_id, counter)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_webhook_events_tenant ON webhook_events(tenant_id)`,
      `CREATE INDEX IF NOT EXISTS idx_subscriptions_tenant ON subscriptions(tenant_id)`,
      `CREATE INDEX IF NOT EXISTS idx_usage_counters_tenant ON usage_counters(tenant_id)`,
    ],
  },
  {
    // M10-followup (master assignment steps 12/16): durable post
    // scheduling. scheduled_posts is the durable queue: one row per
    // scheduled publication, claimed atomically for execution so
    // concurrent workers cannot double-publish (the claim sets
    // status='running' + attempt bookkeeping in ONE conditional UPDATE —
    // exactly one worker's UPDATE affects the row). State machine:
    // scheduled -> running -> (published | failed | cancelled).
    id: 3,
    name: 'scheduled posts',
    postgres: [
      `CREATE TABLE IF NOT EXISTS scheduled_posts (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        post_text TEXT NOT NULL,
        run_at TIMESTAMPTZ NOT NULL,
        status TEXT NOT NULL DEFAULT 'scheduled',
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        post_urn TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      // Claim index: the scheduler polls due rows; partial index keeps it
      // tiny (only outstanding work) on both dialects.
      `CREATE INDEX IF NOT EXISTS idx_scheduled_posts_due ON scheduled_posts(tenant_id, run_at) WHERE status = 'scheduled'`,
    ],
    sqlite: [
      `CREATE TABLE IF NOT EXISTS scheduled_posts (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        post_text TEXT NOT NULL,
        run_at TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'scheduled',
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        post_urn TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`,
      `CREATE INDEX IF NOT EXISTS idx_scheduled_posts_due ON scheduled_posts(tenant_id, run_at) WHERE status = 'scheduled'`,
    ],
  },
  {
    // m5 (issue #44 P0 — strong lease fencing): a monotonic integer
    // generation per scheduled_post. Every authoritative transition
    // (claim, cancel, recovery) bumps it; state mutations must present
    // the generation they hold, so a superseded worker — even one whose
    // SQLite second-precision updated_at token would have compared equal
    // within the same clock second — can never write. Backfill: existing
    // rows get generation 0; the first claim bumps to 1.
    id: 5,
    name: 'lease generations (strong fencing)',
    postgres: [
      `ALTER TABLE scheduled_posts ADD COLUMN IF NOT EXISTS lease_generation INTEGER NOT NULL DEFAULT 0`,
    ],
    sqlite: [
      // SQLite has no ADD COLUMN IF NOT EXISTS before 3.35; guarded by
      // a PRAGMA check executed once in applyMigrations (see helper).
      `ALTER TABLE scheduled_posts ADD COLUMN lease_generation INTEGER NOT NULL DEFAULT 0`,
    ],
  },
  {
    // m6 (issue #42 / Batch 4): user-owned job tracking. One row per
    // saved job record, tenant+user-owned like drafts; status stages,
    // append-only notes (JSON), follow-up deadline, research provenance
    // (JSON), dedup hash over (tenant,user,normalized source URL) with
    // a UNIQUE index so duplicate saves become typed conflicts; user
    // documents (resume, cover-letter, checklist...) in a child table.
    id: 6,
    name: 'job tracking',
    postgres: [
      `CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        title TEXT NOT NULL,
        company TEXT,
        source_url TEXT NOT NULL,
        source_provider TEXT NOT NULL DEFAULT 'user-supplied',
        status TEXT NOT NULL DEFAULT 'saved',
        stage_notes TEXT NOT NULL DEFAULT '[]',
        follow_up_at TIMESTAMPTZ,
        research_provenance TEXT NOT NULL DEFAULT '{}',
        dedup_hash TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_jobs_dedup ON jobs(tenant_id, user_id, dedup_hash)`,
      `CREATE INDEX IF NOT EXISTS idx_jobs_tenant_user ON jobs(tenant_id, user_id, updated_at)`,
      `CREATE TABLE IF NOT EXISTS job_documents (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        job_id TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'note',
        label TEXT NOT NULL,
        content TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX IF NOT EXISTS idx_job_documents_job ON job_documents(tenant_id, user_id, job_id)`,
    ],
    sqlite: [
      `CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        title TEXT NOT NULL,
        company TEXT,
        source_url TEXT NOT NULL,
        source_provider TEXT NOT NULL DEFAULT 'user-supplied',
        status TEXT NOT NULL DEFAULT 'saved',
        stage_notes TEXT NOT NULL DEFAULT '[]',
        follow_up_at TEXT,
        research_provenance TEXT NOT NULL DEFAULT '{}',
        dedup_hash TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_jobs_dedup ON jobs(tenant_id, user_id, dedup_hash)`,
      `CREATE INDEX IF NOT EXISTS idx_jobs_tenant_user ON jobs(tenant_id, user_id, updated_at)`,
      `CREATE TABLE IF NOT EXISTS job_documents (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        job_id TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'note',
        label TEXT NOT NULL,
        content TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`,
      `CREATE INDEX IF NOT EXISTS idx_job_documents_job ON job_documents(tenant_id, user_id, job_id)`,
    ],
  },
  {
    // m7 (issue #43 / Batch 5): analytics metric records with provenance.
    // User-supplied/imported metrics are user-owned rows; each row carries
    // its data origin ('user-supplied' | 'calculated') and provenance JSON
    // (source, imported-at, source-URL). Live API metrics are NOT stored
    // here (LinkedIn's data-storage rules cap member social-activity data
    // at 48h; durable rows are user-supplied by design).
    id: 7,
    name: 'analytics metrics',
    postgres: [
      `CREATE TABLE IF NOT EXISTS analytics_metrics (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        metric_key TEXT NOT NULL,
        value NUMERIC NOT NULL,
        recorded_for TEXT NOT NULL,
        data_origin TEXT NOT NULL DEFAULT 'user-supplied',
        provenance TEXT NOT NULL DEFAULT '{}',
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX IF NOT EXISTS idx_analytics_owner ON analytics_metrics(tenant_id, user_id, created_at)`,
    ],
    sqlite: [
      `CREATE TABLE IF NOT EXISTS analytics_metrics (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        metric_key TEXT NOT NULL,
        value REAL NOT NULL,
        recorded_for TEXT NOT NULL,
        data_origin TEXT NOT NULL DEFAULT 'user-supplied',
        provenance TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`,
      `CREATE INDEX IF NOT EXISTS idx_analytics_owner ON analytics_metrics(tenant_id, user_id, created_at)`,
    ],
  },
  {
    // m8 (issue #43 / Batch 5): local message DRAFTS (compose/review/
    // handoff only — never sent anywhere: no messaging API exists).
    id: 8,
    name: 'messaging drafts',
    postgres: [
      `CREATE TABLE IF NOT EXISTS messaging_drafts (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        recipient_hint TEXT NOT NULL,
        body TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX IF NOT EXISTS idx_messaging_drafts_owner ON messaging_drafts(tenant_id, user_id, created_at)`,
    ],
    sqlite: [
      `CREATE TABLE IF NOT EXISTS messaging_drafts (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        recipient_hint TEXT NOT NULL,
        body TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`,
      `CREATE INDEX IF NOT EXISTS idx_messaging_drafts_owner ON messaging_drafts(tenant_id, user_id, created_at)`,
    ],
  },

  // m9 (issues #52/#10 — ChatGPT Cloud connector): OAuth 2.1 authorization
  // server state for remote MCP clients. Clients are registered via RFC 7591
  // dynamic client registration; grants bind one user's consent to one
  // client; codes are single-use PKCE challenges; tokens are stored as
  // SHA-256 digests (lookup keys, same trust model as sessions) with
  // rotation detection on refresh reuse.
  {
    id: 9,
    name: 'mcp oauth authorization server',
    postgres: [
      `CREATE TABLE IF NOT EXISTS mcp_oauth_clients (
        client_id TEXT PRIMARY KEY,
        client_secret_hash TEXT,
        client_name TEXT,
        redirect_uris TEXT NOT NULL,
        grant_types TEXT NOT NULL DEFAULT 'authorization_code,refresh_token',
        scopes TEXT NOT NULL DEFAULT 'mcp',
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE TABLE IF NOT EXISTS mcp_oauth_codes (
        code_hash TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        redirect_uri TEXT NOT NULL,
        scope TEXT NOT NULL,
        resource TEXT,
        code_challenge TEXT NOT NULL,
        code_challenge_method TEXT NOT NULL,
        expires_at TIMESTAMPTZ NOT NULL,
        consumed_at TIMESTAMPTZ
      )`,
      `CREATE TABLE IF NOT EXISTS mcp_oauth_tokens (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        token_hash TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        client_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        expires_at TIMESTAMPTZ NOT NULL,
        revoked_at TIMESTAMPTZ,
        replaced_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_mcp_oauth_tokens_hash ON mcp_oauth_tokens(token_hash)`,
      `CREATE INDEX IF NOT EXISTS idx_mcp_oauth_tokens_owner ON mcp_oauth_tokens(tenant_id, user_id, kind)`,
      `CREATE INDEX IF NOT EXISTS idx_mcp_oauth_codes_expiry ON mcp_oauth_codes(expires_at)`,
      `CREATE INDEX IF NOT EXISTS idx_mcp_oauth_tokens_expiry ON mcp_oauth_tokens(expires_at)`,
    ],
    sqlite: [
      `CREATE TABLE IF NOT EXISTS mcp_oauth_clients (
        client_id TEXT PRIMARY KEY,
        client_secret_hash TEXT,
        client_name TEXT,
        redirect_uris TEXT NOT NULL,
        grant_types TEXT NOT NULL DEFAULT 'authorization_code,refresh_token',
        scopes TEXT NOT NULL DEFAULT 'mcp',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`,
      `CREATE TABLE IF NOT EXISTS mcp_oauth_codes (
        code_hash TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        redirect_uri TEXT NOT NULL,
        scope TEXT NOT NULL,
        resource TEXT,
        code_challenge TEXT NOT NULL,
        code_challenge_method TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        consumed_at TEXT
      )`,
      `CREATE TABLE IF NOT EXISTS mcp_oauth_tokens (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        token_hash TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        client_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        revoked_at TEXT,
        replaced_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_mcp_oauth_tokens_hash ON mcp_oauth_tokens(token_hash)`,
      `CREATE INDEX IF NOT EXISTS idx_mcp_oauth_tokens_owner ON mcp_oauth_tokens(tenant_id, user_id, kind)`,
      `CREATE INDEX IF NOT EXISTS idx_mcp_oauth_codes_expiry ON mcp_oauth_codes(expires_at)`,
      `CREATE INDEX IF NOT EXISTS idx_mcp_oauth_tokens_expiry ON mcp_oauth_tokens(expires_at)`,
    ],
  },
  // Migration 10 (issue #43 — messaging draft lifecycle): drafts gain a
  // monotonic version and an updated_at, so edits are versioned history
  // rather than destructive overwrites; plus an index for keyset-style
  // listing. SQLite ALTER TABLE ADD COLUMN is idempotency-guarded by the
  // runner's 'duplicate column' skip.
  {
    id: 10,
    name: 'messaging draft versioning',
    postgres: [
      `ALTER TABLE messaging_drafts ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1`,
      `ALTER TABLE messaging_drafts ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now()`,
      `CREATE INDEX IF NOT EXISTS idx_messaging_drafts_version ON messaging_drafts(tenant_id, user_id, id, version)`,
    ],
    sqlite: [
      `ALTER TABLE messaging_drafts ADD COLUMN version INTEGER NOT NULL DEFAULT 1`,
      `ALTER TABLE messaging_drafts ADD COLUMN updated_at TEXT NOT NULL DEFAULT (datetime('now'))`,
      `CREATE INDEX IF NOT EXISTS idx_messaging_drafts_version ON messaging_drafts(tenant_id, user_id, id, version)`,
    ],
  },

  // Migration 11: isolate OAuth tokens by grant/session family.
  {
    id: 11,
    name: 'mcp oauth grant family isolation',
    postgres: [
      `ALTER TABLE mcp_oauth_tokens ADD COLUMN IF NOT EXISTS family_id TEXT`,
      `CREATE INDEX IF NOT EXISTS idx_mcp_oauth_tokens_family ON mcp_oauth_tokens(family_id)`,
    ],
    sqlite: [
      `ALTER TABLE mcp_oauth_tokens ADD COLUMN family_id TEXT`,
      `CREATE INDEX IF NOT EXISTS idx_mcp_oauth_tokens_family ON mcp_oauth_tokens(family_id)`,
    ],
  },

  // Migration 12: persist LinkedIn OAuth PKCE verifiers with their
  // single-use state records. This keeps PKCE enabled in SQL-backed
  // deployments, not only the in-memory development store.
  {
    id: 12,
    name: 'persist linkedin oauth pkce verifier',
    postgres: [
      `ALTER TABLE oauth_states ADD COLUMN IF NOT EXISTS code_verifier TEXT`,
    ],
    sqlite: [
      `ALTER TABLE oauth_states ADD COLUMN code_verifier TEXT`,
    ],
  },


  // Migration 13: erase verifier material written by the obsolete LinkedIn
  // PKCE flow. Keep the nullable column for upgrade compatibility; current
  // self-serve LinkedIn OAuth uses confidential-client 3LO and never reads
  // or writes this legacy field. MCP OAuth PKCE is stored separately.
  {
    id: 13,
    name: 'clear obsolete linkedin oauth pkce verifier material',
    postgres: [`UPDATE oauth_states SET code_verifier = NULL WHERE code_verifier IS NOT NULL`],
    sqlite: [`UPDATE oauth_states SET code_verifier = NULL WHERE code_verifier IS NOT NULL`],
  },


  // Migration 14: tenant/user-owned prospect pipeline, manual outreach
  // drafts and append-only workflow events. No message is sent by this schema.
  {
    id: 14,
    name: 'prospect outreach workflow',
    postgres: [
      `CREATE TABLE IF NOT EXISTS outreach_prospects (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        company_name TEXT NOT NULL,
        website TEXT NOT NULL,
        domain_hash TEXT NOT NULL,
        source_url TEXT NOT NULL,
        source_name TEXT NOT NULL,
        retrieved_at TIMESTAMPTZ NOT NULL,
        qualification_score INTEGER,
        stage TEXT NOT NULL DEFAULT 'discovered',
        notes TEXT NOT NULL DEFAULT '',
        next_follow_up_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (tenant_id, user_id, domain_hash)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_outreach_prospects_owner_stage ON outreach_prospects(tenant_id, user_id, stage, updated_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_outreach_prospects_followup ON outreach_prospects(tenant_id, user_id, next_follow_up_at)`,
      `CREATE TABLE IF NOT EXISTS outreach_drafts (
        id TEXT PRIMARY KEY,
        prospect_id TEXT NOT NULL REFERENCES outreach_prospects(id) ON DELETE CASCADE,
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        channel TEXT NOT NULL,
        subject TEXT,
        body TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'draft',
        version INTEGER NOT NULL DEFAULT 1,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX IF NOT EXISTS idx_outreach_drafts_owner ON outreach_drafts(tenant_id, user_id, prospect_id, created_at DESC)`,
      `CREATE TABLE IF NOT EXISTS outreach_events (
        id TEXT PRIMARY KEY,
        prospect_id TEXT NOT NULL REFERENCES outreach_prospects(id) ON DELETE CASCADE,
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        detail TEXT NOT NULL DEFAULT '{}',
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX IF NOT EXISTS idx_outreach_events_owner ON outreach_events(tenant_id, user_id, prospect_id, created_at DESC)`,
    ],
    sqlite: [
      `CREATE TABLE IF NOT EXISTS outreach_prospects (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        company_name TEXT NOT NULL,
        website TEXT NOT NULL,
        domain_hash TEXT NOT NULL,
        source_url TEXT NOT NULL,
        source_name TEXT NOT NULL,
        retrieved_at TEXT NOT NULL,
        qualification_score INTEGER,
        stage TEXT NOT NULL DEFAULT 'discovered',
        notes TEXT NOT NULL DEFAULT '',
        next_follow_up_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE (tenant_id, user_id, domain_hash)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_outreach_prospects_owner_stage ON outreach_prospects(tenant_id, user_id, stage, updated_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_outreach_prospects_followup ON outreach_prospects(tenant_id, user_id, next_follow_up_at)`,
      `CREATE TABLE IF NOT EXISTS outreach_drafts (
        id TEXT PRIMARY KEY,
        prospect_id TEXT NOT NULL REFERENCES outreach_prospects(id) ON DELETE CASCADE,
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        channel TEXT NOT NULL,
        subject TEXT,
        body TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'draft',
        version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`,
      `CREATE INDEX IF NOT EXISTS idx_outreach_drafts_owner ON outreach_drafts(tenant_id, user_id, prospect_id, created_at DESC)`,
      `CREATE TABLE IF NOT EXISTS outreach_events (
        id TEXT PRIMARY KEY,
        prospect_id TEXT NOT NULL REFERENCES outreach_prospects(id) ON DELETE CASCADE,
        tenant_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        detail TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`,
      `CREATE INDEX IF NOT EXISTS idx_outreach_events_owner ON outreach_events(tenant_id, user_id, prospect_id, created_at DESC)`,
    ],
  },

  // Migration 15: version LinkedIn token ciphertext with the keyring id.
  // Existing ciphertext remains byte-for-byte intact and is marked legacy;
  // SqlTokenVault can decrypt it with the active/previous keyring and rewrap.
  {
    id: 15,
    name: 'version linkedin token vault encryption keys',
    postgres: [
      `ALTER TABLE linkedin_tokens ADD COLUMN IF NOT EXISTS key_id TEXT NOT NULL DEFAULT 'legacy'`,
    ],
    sqlite: [
      `ALTER TABLE linkedin_tokens ADD COLUMN key_id TEXT NOT NULL DEFAULT 'legacy'`,
    ],
  },

];

/** Advisory-lock key shared by all instances of this server. */
const MIGRATION_LOCK_KEY = 0x4c4b4d;

/**
 * Apply all pending migrations under one cross-process lock.
 *
 * PostgreSQL uses a transaction-scoped advisory lock. SQLite uses a
 * reserved sentinel write inside the transaction to acquire its database
 * write lock before checking migration state. The check happens AFTER the
 * lock, so two instances starting against an empty database cannot both
 * decide the same migration is pending.
 */
export async function applyMigrations(exec: SqlExecutor): Promise<string[]> {
  const bootstrap =
    exec.kind === 'postgres'
      ? `CREATE TABLE IF NOT EXISTS schema_migrations (
          id INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )`
      : `CREATE TABLE IF NOT EXISTS schema_migrations (
          id INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          applied_at TEXT NOT NULL DEFAULT (datetime('now'))
        )`;
  const ran: string[] = [];

  const apply = async (): Promise<void> => exec.with(async (tx) => {
    if (exec.kind === 'postgres') {
      await tx.query({
        sql: 'SELECT pg_advisory_xact_lock($1)',
        params: [MIGRATION_LOCK_KEY],
      });
    }

    await tx.execute({ sql: bootstrap });

    if (exec.kind === 'sqlite') {
      // BEGIN is deferred. This sentinel write acquires SQLite's database
      // write lock and holds it until the outer transaction commits.
      await tx.execute({
        sql: "INSERT OR IGNORE INTO schema_migrations (id, name) VALUES (-1, '__migration_lock__')",
      });
      await tx.execute({ sql: 'DELETE FROM schema_migrations WHERE id = -1' });
    }

    for (const migration of MIGRATIONS) {
      const existing = await tx.query({
        sql: 'SELECT id FROM schema_migrations WHERE id = $1',
        params: [migration.id],
      });
      if (existing.length > 0) continue;

      const statements = (exec.kind === 'postgres' ? migration.postgres : migration.sqlite)
        .map((sql) => ({ sql }));
      for (const statement of statements) {
        try {
          await tx.execute(statement);
        } catch (err) {
          // SQLite has no ALTER TABLE ADD COLUMN IF NOT EXISTS on all
          // supported versions. A legacy partial apply may already contain
          // the column; tolerate only that precise idempotency case.
          const message = err instanceof Error ? err.message : String(err);
          if (
            exec.kind === 'sqlite' &&
            (migration.id === 5 || migration.id === 10 || migration.id === 11 || migration.id === 12) &&
            message.includes('duplicate column')
          ) {
            continue;
          }
          throw err;
        }
      }
      await tx.execute({
        sql: 'INSERT INTO schema_migrations (id, name) VALUES ($1, $2)',
        params: [migration.id, migration.name],
      });
      ran.push(`m${String(migration.id)}:${migration.name}`);
    }
  });
  if (exec.kind === 'sqlite') await withSqliteMigrationMutex(apply);
  else await apply();

  if (ran.length > 0) {
    log.info('migrations applied', { count: ran.length, backend: exec.kind });
  }
  return ran;
}
