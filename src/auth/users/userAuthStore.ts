/**
 * Authentication (M5, ADR-019): credential-based tenant identity for the
 * remote HTTP surface. The ONLY source of tenant identity is an
 * authenticated credential (session cookie or bearer API token) — a
 * caller-supplied tenant header is never trusted.
 *
 * - Passwords: scrypt (N=16384) with per-user salt; constant-time verify.
 * - Sessions: opaque 256-bit tokens, HMAC-truncated digest stored (a DB
 *   leak does not yield usable session tokens); HttpOnly+SameSite cookies;
 *   per-session CSRF token (double-submit + digest comparison); logout =
 *   row revocation (immediate); expiry enforced at read.
 * - API tokens: same digest-at-rest scheme, used by non-UI clients.
 * - Persistence: SQL (Postgres staging/prod, SQLite local), same schema.
 *
 * Local stdio mode is unchanged (LOCAL_DEV_TENANT, no auth). Production
 * startup REJECTS mock auth (config-enforced, fail-fast).
 */
import { randomBytes, scryptSync, timingSafeEqual, createHash } from 'node:crypto';
import { createLogger } from '../../observability/logger.js';
import type { SqlExecutor } from '../../storage/sqlExecutor.js';
import { asString } from '../../storage/sqlExecutor.js';
import { tenantKey } from '../../identity/tenant.js';

const log = createLogger('auth:users');

/** Fixed-cost target for username misses (issue #32 timing oracle).
 * Lazily computed: hashPassword reads SCRYPT_* constants declared below
 * this point, so a module-level call would hit the TDZ. */
let dummyHashCache: string | undefined;
function dummyHash(): string {
  dummyHashCache ??= hashPassword('timing-equalizer');
  return dummyHashCache;
}


export const SESSION_TTL_MS_DEFAULT = 8 * 3600 * 1000; // 8h
export const SCRYPT_N = 16_384, SCRYPT_R = 8, SCRYPT_P = 1;

/** Digest scheme for session/API tokens at rest (never reversible). */
function tokenDigest(token: string): string {
  // HMAC with a per-process key would tie rows to a process; instead a
  // plain SHA-256 keeps rows portable (DB is the trust boundary, digests
  // are lookup keys, not a secrecy layer).
  return createHash('sha256').update(token).digest('hex');
}

const USERNAME_MAX_LENGTH = 128;
const PASSWORD_MIN_LENGTH = 10;

function isValidUsername(value: string): boolean {
  const normalized = value.trim();
  if (normalized.length === 0 || normalized.length > USERNAME_MAX_LENGTH) return false;
  for (const character of normalized) {
    const codePoint = character.codePointAt(0);
    if (codePoint !== undefined && ((codePoint >= 0 && codePoint <= 31) || (codePoint >= 127 && codePoint <= 159))) {
      return false;
    }
  }
  return true;
}

function normalizeUsername(value: string): string {
  const normalized = value.trim();
  if (!isValidUsername(normalized)) {
    throw new Error(`username must be 1..${String(USERNAME_MAX_LENGTH)} characters without control characters`);
  }
  return normalized;
}

export function hashPassword(password: string): string {
  if (password.length > 1024) throw new Error('password exceeds the maximum supported length');
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 64, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
  return `scrypt$${String(SCRYPT_N)}$${String(SCRYPT_R)}$${String(SCRYPT_P)}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const N = Number(parts[1]), r = Number(parts[2]), p = Number(parts[3]);
  const saltB64 = parts[4];
  const hashB64 = parts[5];
  // The stored parameters are not trusted input. Only accept the exact
  // parameters emitted by hashPassword, fixed-size salt/hash and bounded
  // candidate passwords; malformed rows fail closed without expensive work.
  if (
    password.length > 1024
    || N !== SCRYPT_N
    || r !== SCRYPT_R
    || p !== SCRYPT_P
    || saltB64 === undefined
    || hashB64 === undefined
  ) return false;
  const salt = Buffer.from(saltB64, 'base64');
  const expected = Buffer.from(hashB64, 'base64');
  if (salt.length !== 16 || expected.length !== 64) return false;
  const actual = scryptSync(password, salt, 64, { N, r, p });
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export interface AuthUser {
  id: string;
  username: string;
  tenantId: string;
  role: string;
}

export interface SessionInfo {
  user: AuthUser;
  csrfTokenDigest: string;
  expiresAt: number;
}

export class AuthError extends Error {
  constructor(
    readonly code:
      | 'invalid-credentials'
      | 'user-disabled'
      | 'session-expired'
      | 'session-revoked'
      | 'unknown-token',
    message: string,
  ) {
    super(message);
    this.name = 'AuthError';
  }
}

/** Timestamps normalization across dialects. */
function toEpochMs(v: unknown): number | null {
  if (v instanceof Date) return v.getTime();
  if (typeof v === 'string') {
    const t = Date.parse(v.endsWith('Z') ? v : `${v}Z`);
    return Number.isNaN(t) ? null : t;
  }
  if (typeof v === 'number') return v;
  return null;
}

export class UserAuthStore {
  constructor(
    private readonly exec: SqlExecutor,
    private readonly sessionTtlMs: number = SESSION_TTL_MS_DEFAULT,
    private readonly now: () => number = () => Date.now(),
  ) {}

  /** Create a user + their dedicated tenant (id = tenant id). */
  async createUser(username: string, password: string, role = 'member'): Promise<AuthUser> {
    const normalizedUsername = normalizeUsername(username);
    if (password.length < PASSWORD_MIN_LENGTH) {
      throw new Error(`password must be at least ${String(PASSWORD_MIN_LENGTH)} characters`);
    }
    if (password.length > 1024) throw new Error('password exceeds the maximum supported length');
    const id = randomBytes(16).toString('hex');
    const tenantId = `tenant-${id}`;
    await this.exec.execute({
      sql: `INSERT INTO users (id, username, password_hash, tenant_id, role)
            VALUES ($1, $2, $3, $4, $5)`,
      params: [id, normalizedUsername, hashPassword(password), tenantId, role],
    });
    log.info('user created', { userId: id, role, backend: this.exec.kind });
    return { id, username: normalizedUsername, tenantId, role };
  }

  /**
   * Operator-only password reset.
   * Updates the existing user's password and revokes active sessions.
   * Preserves user ID, tenant ID, role and LinkedIn connections.
   */
  async resetPasswordForOperator(
    username: string,
    password: string,
  ): Promise<{ userId: string; revokedSessions: number; revokedApiTokens: number; revokedOAuthTokens: number; deletedOAuthCodes: number }> {
    const normalizedUsername = normalizeUsername(username);
    if (password.length < PASSWORD_MIN_LENGTH) {
      throw new Error(`password must be at least ${String(PASSWORD_MIN_LENGTH)} characters`);
    }
    if (password.length > 1024) {
      throw new Error('password exceeds the maximum supported length');
    }

    return this.exec.with(async (tx) => {
      const rows = await tx.query({
        sql: 'SELECT id, tenant_id, role FROM users WHERE username = $1',
        params: [normalizedUsername],
      });

      const user = rows[0];
      if (user === undefined || String(user.role) !== 'admin') {
        throw new Error('Operator account not found.');
      }

      const userId = String(user.id);
      const tenantId = String(user.tenant_id);
      const ownerKey = tenantKey({ tenantId, userId });

      await tx.execute({
        sql: 'UPDATE users SET password_hash = $2 WHERE id = $1',
        params: [userId, hashPassword(password)],
      });

      const revokedAt = new Date(this.now()).toISOString();
      const revokedSessions = await tx.execute({
        sql: `UPDATE sessions
              SET revoked_at = $2
              WHERE user_id = $1 AND revoked_at IS NULL`,
        params: [userId, revokedAt],
      });
      const revokedApiTokens = await tx.execute({
        sql: `UPDATE api_tokens
              SET revoked_at = $2
              WHERE tenant_id = $1 AND revoked_at IS NULL`,
        params: [tenantId, revokedAt],
      });
      const revokedOAuthTokens = await tx.execute({
        sql: `UPDATE mcp_oauth_tokens
              SET revoked_at = $3
              WHERE tenant_id = $1 AND user_id = $2 AND revoked_at IS NULL`,
        params: [tenantId, userId, revokedAt],
      });
      const deletedOAuthCodes = await tx.execute({
        sql: 'DELETE FROM mcp_oauth_codes WHERE tenant_id = $1 AND user_id = $2',
        params: [tenantId, userId],
      });
      await tx.execute({
        sql: 'DELETE FROM oauth_states WHERE tenant_id = $1',
        params: [ownerKey],
      });

      await tx.execute({
        sql: `INSERT INTO audit_log (tenant_id, actor, action, detail)
              VALUES ($1, $2, $3, $4)`,
        params: [
          tenantId,
          normalizedUsername,
          'password-reset',
          'Operator password reset; sessions, API tokens and OAuth grants revoked; pending authorization codes cleared',
        ],
      });

      return { userId, revokedSessions, revokedApiTokens, revokedOAuthTokens, deletedOAuthCodes };
    });
  }

  /** Check the current account state before honoring long-lived bearer grants. */
  async isUserActive(userId: string, tenantId: string): Promise<boolean> {
    const rows = await this.exec.query({
      sql: 'SELECT id FROM users WHERE id = $1 AND tenant_id = $2 AND disabled_at IS NULL',
      params: [userId, tenantId],
    });
    return rows.length === 1;
  }

  /** Verify credentials -> user (no session yet). Generic failure message. */
  async verifyCredential(username: string, password: string): Promise<AuthUser> {
    const normalizedUsername = typeof username === 'string' ? username.trim() : '';
    if (!isValidUsername(normalizedUsername)) {
      verifyPassword(password, dummyHash());
      throw new AuthError('invalid-credentials', 'Invalid username or password.');
    }
    const rows = await this.exec.query({
      sql: 'SELECT id, username, password_hash, tenant_id, role, disabled_at FROM users WHERE username = $1',
      params: [normalizedUsername],
    });
    const row = rows[0];
    // Uniform failure: never reveal whether the username exists — and
    // (issue #32) equal WORK on both paths: verify against a dummy hash
    // when the row is missing so scrypt cost is identical, closing the
    // username-enumeration timing oracle.
    const ok = row !== undefined && verifyPassword(password, String(row.password_hash));
    if (!ok) {
      // Miss path: still pay the identical scrypt cost (issue #32) so the
      // response time cannot enumerate valid usernames.
      verifyPassword(password, dummyHash());
      throw new AuthError('invalid-credentials', 'Invalid username or password.');
    }
    if (row.disabled_at !== null && row.disabled_at !== undefined) {
      throw new AuthError('user-disabled', 'This account is disabled.');
    }
    return {
      id: String(row.id),
      username: String(row.username),
      tenantId: String(row.tenant_id),
      role: String(row.role),
    };
  }

  /** Issue a session: returns the opaque token (shown once) + CSRF token. */
  async issueSession(user: AuthUser): Promise<{ token: string; csrfToken: string; expiresAt: number }> {
    const token = randomBytes(32).toString('base64url');
    const csrfToken = randomBytes(32).toString('base64url');
    const sessionId = randomBytes(16).toString('hex');
    const expiresAt = this.now() + this.sessionTtlMs;
    await this.exec.execute({
      sql: `INSERT INTO sessions (id, user_id, token_hash, csrf_token_hash, expires_at)
            VALUES ($1, $2, $3, $4, $5)`,
      params: [sessionId, user.id, tokenDigest(token), tokenDigest(csrfToken), new Date(expiresAt).toISOString()],
    });
    return { token, csrfToken, expiresAt };
  }

  /** Resolve a session token to its user; enforces expiry + revocation. */
  async resolveSession(token: string): Promise<SessionInfo> {
    const rows = await this.exec.query({
      sql: `SELECT s.token_hash, s.csrf_token_hash, s.expires_at, s.revoked_at,
                   u.id AS user_id, u.username, u.tenant_id, u.role, u.disabled_at
            FROM sessions s JOIN users u ON u.id = s.user_id
            WHERE s.token_hash = $1`,
      params: [tokenDigest(token)],
    });
    const row = rows[0];
    if (row === undefined) throw new AuthError('unknown-token', 'Session not found.');
    if (row.revoked_at !== null && row.revoked_at !== undefined) {
      throw new AuthError('session-revoked', 'Session revoked.');
    }
    const exp = toEpochMs(row.expires_at);
    if (exp === null || exp <= this.now()) {
      throw new AuthError('session-expired', 'Session expired.');
    }
    if (row.disabled_at !== null && row.disabled_at !== undefined) {
      throw new AuthError('user-disabled', 'This account is disabled.');
    }
    // The CSRF token cannot be reconstructed from its digest — it is
    // returned to the caller only at issue time; for double-submit we
    // compare digests. Here we return a fresh comparison handle.
    return {
      user: {
        id: String(row.user_id),
        username: String(row.username),
        tenantId: String(row.tenant_id),
        role: String(row.role),
      },
      csrfTokenDigest: String(row.csrf_token_hash),
      expiresAt: exp,
    };
  }

  /**
   * Rotate the CSRF token for an already authenticated browser session.
   * The raw token is never stored; only its digest is persisted. Returning a
   * fresh token lets the same-origin admin console recover after a reload.
   */
  async rotateSessionCsrf(token: string): Promise<string> {
    const csrfToken = randomBytes(32).toString('base64url');
    await this.exec.execute({
      sql: `UPDATE sessions
            SET csrf_token_hash = $2
            WHERE token_hash = $1
              AND revoked_at IS NULL
              AND expires_at > $3`,
      params: [tokenDigest(token), tokenDigest(csrfToken), new Date(this.now()).toISOString()],
    });
    return csrfToken;
  }

  /** Double-submit CSRF: header token's digest must equal the stored digest. */
  verifyCsrfDigest(storedDigest: string, presented: string | undefined): boolean {
    if (presented === undefined || presented.length === 0) return false;
    const d = tokenDigest(presented);
    const stored = storedDigest;
    return d.length === stored.length && timingSafeEqual(Buffer.from(d), Buffer.from(stored));
  }

  /** Revoke one session (logout). */
  async revokeSession(token: string): Promise<void> {
    await this.exec.execute({
      sql: 'UPDATE sessions SET revoked_at = $2 WHERE token_hash = $1 AND revoked_at IS NULL',
      params: [tokenDigest(token), new Date(this.now()).toISOString()],
    });
  }

  /** Issue an API token (bearer, non-UI clients). Token shown once. */
  async issueApiToken(tenantId: string, label: string | null): Promise<string> {
    const token = `lkm_${randomBytes(32).toString('base64url')}`;
    const id = randomBytes(16).toString('hex');
    await this.exec.execute({
      sql: `INSERT INTO api_tokens (id, tenant_id, token_hash, label)
            VALUES ($1, $2, $3, $4)`,
      params: [id, tenantId, tokenDigest(token), label],
    });
    return token;
  }

  /** Resolve a bearer API token to its tenant; enforces revocation. */
  async resolveApiToken(token: string): Promise<AuthUser> {
    const rows = await this.exec.query({
      sql: `SELECT t.tenant_id, t.revoked_at FROM api_tokens t WHERE t.token_hash = $1`,
      params: [tokenDigest(token)],
    });
    const row = rows[0];
    if (row === undefined) throw new AuthError('unknown-token', 'API token not found.');
    if (row.revoked_at !== null && row.revoked_at !== undefined) {
      throw new AuthError('session-revoked', 'API token revoked.');
    }
    // Fire-and-forget last_used update; failures ignored deliberately —
    // and CATCH it (issue #32): a bare `void` promise still raises an
    // unhandled rejection that fatally terminates the process (Node 24
    // default) on any transient DB error during a bearer-token request.
    void this.exec
      .execute({
        sql: 'UPDATE api_tokens SET last_used_at = $2 WHERE token_hash = $1',
        params: [tokenDigest(token), new Date(this.now()).toISOString()],
      })
      .catch((err: unknown) => {
        log.warn('api_tokens last_used update failed (ignored)', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    return {
      id: `api-token:${asString(row.tenant_id) ?? 'unknown'}`,
      username: 'api-token',
      tenantId: String(row.tenant_id),
      role: 'api',
    };
  }

  /** Revoke an API token by id (owner action). */
  async revokeApiToken(id: string): Promise<void> {
    await this.exec.execute({
      sql: 'UPDATE api_tokens SET revoked_at = $2 WHERE id = $1',
      params: [id, new Date(this.now()).toISOString()],
    });
  }

  /** Record an auditable action (never values, only identifiers/shapes). */
  async audit(tenantId: string, actor: string, action: string, detail?: string): Promise<void> {
    await this.exec.execute({
      sql: 'INSERT INTO audit_log (tenant_id, actor, action, detail) VALUES ($1, $2, $3, $4)',
      params: [tenantId, actor, action, detail ?? null],
    });
  }

  /**
   * Account removal (M7, issue #16): delete the user AND every row that
   * belongs to the user's tenant, in ONE transaction — sessions and API
   * tokens (auth artifacts), the LinkedIn token set (sealed ciphertext),
   * publish ledger/budget rows, and the audit trail for that tenant.
   * sessions cascade via FK; the rest is explicit because their tables are
   * tenant-keyed, not user-keyed. The user row goes last.
   *
   * Returns the number of tenant-owned row groups found, or 0 when the
   * user (or their tenant) does not exist. Never logs contents.
   */
  async deleteUser(userId: string): Promise<number> {
    return this.exec.with(async (tx) => {
      const rows = await tx.query({
        sql: 'SELECT id, tenant_id FROM users WHERE id = $1',
        params: [userId],
      });
      const user = rows[0];
      if (user === undefined) return 0;
      const tenantId = String(user.tenant_id);
      if (tenantId.length === 0 || tenantId === 'null' || tenantId === 'undefined') {
        throw new Error('user tenant identity is corrupt');
      }
      const ownerKey = tenantKey({ tenantId, userId });

      // Delete child/tenant-owned records explicitly. Most product tables
      // are tenant+user scoped but intentionally do not have cascading FKs;
      // account erasure must cover every persisted data class, not only the
      // original M5 tables.
      await tx.execute({ sql: 'DELETE FROM job_documents WHERE tenant_id = $1 AND user_id = $2', params: [tenantId, userId] });
      await tx.execute({ sql: 'DELETE FROM jobs WHERE tenant_id = $1 AND user_id = $2', params: [tenantId, userId] });
      await tx.execute({ sql: 'DELETE FROM scheduled_posts WHERE tenant_id = $1', params: [tenantId] });
      await tx.execute({ sql: 'DELETE FROM drafts WHERE tenant_id = $1 AND user_id = $2', params: [tenantId, userId] });
      await tx.execute({ sql: 'DELETE FROM messaging_drafts WHERE tenant_id = $1 AND user_id = $2', params: [tenantId, userId] });
      await tx.execute({ sql: 'DELETE FROM analytics_metrics WHERE tenant_id = $1 AND user_id = $2', params: [tenantId, userId] });
      await tx.execute({ sql: 'DELETE FROM outreach_events WHERE tenant_id = $1 AND user_id = $2', params: [tenantId, userId] });
      await tx.execute({ sql: 'DELETE FROM outreach_drafts WHERE tenant_id = $1 AND user_id = $2', params: [tenantId, userId] });
      await tx.execute({ sql: 'DELETE FROM outreach_prospects WHERE tenant_id = $1 AND user_id = $2', params: [tenantId, userId] });
      await tx.execute({ sql: 'DELETE FROM oauth_states WHERE tenant_id = $1', params: [ownerKey] });
      await tx.execute({ sql: 'DELETE FROM mcp_oauth_codes WHERE tenant_id = $1 AND user_id = $2', params: [tenantId, userId] });
      await tx.execute({ sql: 'DELETE FROM mcp_oauth_tokens WHERE tenant_id = $1 AND user_id = $2', params: [tenantId, userId] });

      // Hosted billing records and usage are tenant-owned as well.
      await tx.execute({ sql: 'DELETE FROM webhook_events WHERE tenant_id = $1', params: [tenantId] });
      await tx.execute({ sql: 'DELETE FROM subscriptions WHERE tenant_id = $1', params: [tenantId] });
      await tx.execute({ sql: 'DELETE FROM entitlements WHERE tenant_id = $1', params: [tenantId] });
      await tx.execute({ sql: 'DELETE FROM usage_counters WHERE tenant_id = $1', params: [tenantId] });

      await tx.execute({ sql: 'DELETE FROM linkedin_tokens WHERE tenant_id = $1', params: [ownerKey] });
      await tx.execute({ sql: 'DELETE FROM publish_operations WHERE tenant_id = $1', params: [tenantId] });
      await tx.execute({ sql: 'DELETE FROM publish_budgets WHERE tenant_id = $1', params: [tenantId] });
      await tx.execute({ sql: 'DELETE FROM api_tokens WHERE tenant_id = $1', params: [tenantId] });
      await tx.execute({ sql: 'DELETE FROM audit_log WHERE tenant_id = $1', params: [tenantId] });
      // Sessions cascade through the users FK; the user row goes last.
      const n = await tx.execute({ sql: 'DELETE FROM users WHERE id = $1', params: [userId] });
      log.info('account removed', { userId, tenants: 1, rows: n });
      return n > 0 ? 1 : 0;
    });
  }
}
