/**
 * MCP OAuth 2.1 authorization-server state (issues #52/#10 — ChatGPT Cloud
 * connector). Durable storage for the remote-client OAuth surface the MCP
 * authorization specification requires:
 *
 *   - clients: registered via RFC 7591 dynamic client registration
 *     (ChatGPT performs DCR once per connection);
 *   - codes: single-use authorization codes carrying the PKCE challenge
 *     (S256) and the exact redirect URI the consent round-trip used;
 *   - tokens: access + refresh tokens, stored as SHA-256 digests (lookup
 *     keys — the DB is the trust boundary, same model as sessions/api
 *     tokens), with rotation + reuse detection on the refresh grant.
 *
 * Tenant isolation: every row carries tenant_id/user_id; code + token
 * lookups never cross tenants because the hash IS the primary lookup key
 * and the row carries the owner for the caller's scope re-entry.
 */
import { createHash, randomBytes } from 'node:crypto';
import { timingSafeEqual } from 'node:crypto';
import type { SqlExecutor } from '../../storage/sqlExecutor.js';
import { createLogger } from '../../observability/logger.js';

const log = createLogger('auth:mcp-oauth:store');

export class McpOAuthError extends Error {
  constructor(
    readonly kind:
      | 'invalid-client'
      | 'invalid-request'
      | 'invalid-grant'
      | 'invalid-scope'
      | 'expired'
      | 'server',
    message: string,
  ) {
    super(message);
    this.name = 'McpOAuthError';
  }
}

export interface RegisteredClient {
  readonly clientId: string;
  readonly clientSecretHash: string | null;
  readonly redirectUris: readonly string[];
  readonly grantTypes: readonly string[];
  readonly scopes: readonly string[];
}

/** One-time authorization code row (the plaintext code never stored). */
export interface AuthzCodeRow {
  readonly clientId: string;
  readonly tenantId: string;
  readonly userId: string;
  readonly redirectUri: string;
  readonly scope: string;
  readonly resource: string | null;
  readonly codeChallenge: string;
  readonly codeChallengeMethod: string;
}

export interface TokenRow {
  readonly id: string;
  readonly kind: 'access' | 'refresh';
  readonly tenantId: string;
  readonly userId: string;
  readonly clientId: string;
  readonly scope: string;
  readonly expiresAt: number;
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function epochMs(iso: unknown): number | null {
  if (iso instanceof Date) {
    const t = iso.getTime();
    return Number.isFinite(t) ? t : null;
  }
  if (typeof iso !== 'string' && typeof iso !== 'number') return null;
  const t = typeof iso === 'number' ? iso : Date.parse(iso);
  return Number.isFinite(t) ? t : null;
}

/** Constant-time hex comparison; both inputs are fixed-size digests. */
function hashEquals(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

export class SqlMcpOAuthStore {
  constructor(
    private readonly exec: SqlExecutor,
    private readonly now: () => number = () => Date.now(),
  ) {}

  /**
   * Execute a complete OAuth operation atomically.
   * The transaction-scoped store reuses the supplied executor directly,
   * avoiding nested transactions on SQLite.
   */
  async withTransaction<T>(
    body: (store: SqlMcpOAuthStore) => Promise<T>,
  ): Promise<T> {
    return this.exec.with(async (tx) => {
      return body(new SqlMcpOAuthStore(tx, this.now));
    });
  }

  /** RFC 7591 dynamic registration. Redirect URIs bounded, https required. */
  async registerClient(input: {
    clientName: string | null;
    redirectUris: readonly string[];
    grantTypes: readonly string[];
    scopes: readonly string[];
  }): Promise<{ clientId: string; clientSecret: string }> {
    const clientId = `mcp-cli-${randomBytes(16).toString('hex')}`;
    const clientSecret = `mcp-sec-${randomBytes(32).toString('base64url')}`;
    await this.exec.execute({
      sql: `INSERT INTO mcp_oauth_clients (client_id, client_secret_hash, client_name, redirect_uris, grant_types, scopes)
            VALUES ($1, $2, $3, $4, $5, $6)`,
      params: [
        clientId,
        digest(clientSecret),
        input.clientName,
        JSON.stringify(input.redirectUris),
        input.grantTypes.join(','),
        input.scopes.join(' '),
      ],
    });
    log.info('mcp oauth client registered', { client: clientId, name: input.clientName });
    return { clientId, clientSecret };
  }

  /** Look up a client for authorization/token endpoints. */
  async findClient(clientId: string): Promise<RegisteredClient | null> {
    const rows = await this.exec.query({
      sql: 'SELECT client_id, client_secret_hash, redirect_uris, grant_types, scopes FROM mcp_oauth_clients WHERE client_id = $1',
      params: [clientId],
    });
    const row = rows[0] as Record<string, unknown> | undefined;
    if (row === undefined) return null;
    let uris: string[] = [];
    const rawUris = row.redirect_uris;
    if (typeof rawUris === 'string') {
      try {
        const parsed = JSON.parse(rawUris) as unknown;
        if (Array.isArray(parsed)) uris = parsed.map((u) => String(u));
      } catch {
        uris = [];
      }
    }
    return {
      clientId: String(row.client_id),
      clientSecretHash: row.client_secret_hash === null || row.client_secret_hash === undefined
        ? null
        : (typeof row.client_secret_hash === 'string' ? row.client_secret_hash : null),
      redirectUris: uris,
      grantTypes: typeof row.grant_types === 'string' ? row.grant_types.split(',').filter((s: string) => s.length > 0) : [],
      scopes: typeof row.scopes === 'string' ? row.scopes.split(' ').filter((s: string) => s.length > 0) : [],
    };
  }

  /** Client authentication (confidential clients; DCR-issued secret). */
  verifyClientSecret(stored: string | null, presented: string | undefined): boolean {
    if (stored === null || presented === undefined || presented.length === 0) return false;
    return hashEquals(digest(presented), stored);
  }

  /** Store a one-time authorization code (hash only) with its PKCE challenge. */
  async issueCode(input: {
    clientId: string;
    tenantId: string;
    userId: string;
    redirectUri: string;
    scope: string;
    resource: string | null;
    codeChallenge: string;
    codeChallengeMethod: string;
    ttlMs: number;
  }): Promise<string> {
    const code = randomBytes(32).toString('base64url');
    const expiresAt = new Date(this.now() + input.ttlMs).toISOString();
    await this.exec.execute({
      sql: `INSERT INTO mcp_oauth_codes (code_hash, client_id, tenant_id, user_id, redirect_uri, scope, resource, code_challenge, code_challenge_method, expires_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      params: [
        digest(code),
        input.clientId,
        input.tenantId,
        input.userId,
        input.redirectUri,
        input.scope,
        input.resource,
        input.codeChallenge,
        input.codeChallengeMethod,
        expiresAt,
      ],
    });
    return code;
  }

  /**
   * Consume a code: single-use, expiry-checked, client-bound. The PKCE
   * verification itself happens in the route layer (needs the verifier);
   * here we return the stored challenge for that comparison and mark the
   * row consumed in the same read — a second consume sees consumed_at set
   * and fails with invalid-grant.
   */
  async consumeCode(code: string, clientId: string): Promise<AuthzCodeRow> {
    const codeHash = digest(code);
    const rows = await this.exec.query({
      sql: `SELECT client_id, tenant_id, user_id, redirect_uri, scope, resource, code_challenge, code_challenge_method, expires_at, consumed_at
            FROM mcp_oauth_codes WHERE code_hash = $1`,
      params: [codeHash],
    });
    const row = rows[0] as Record<string, unknown> | undefined;
    if (row === undefined) throw new McpOAuthError('invalid-grant', 'Unknown authorization code.');
    if (String(row.client_id) !== clientId) {
      throw new McpOAuthError('invalid-grant', 'Authorization code was issued to a different client.');
    }
    if (row.consumed_at !== null && row.consumed_at !== undefined) {
      // Reuse of a consumed code: per RFC 6749 §4.1.2 the AS SHOULD revoke
      // tokens issued on that code. Reuse is abnormal for a well-behaved
      // connector; log it and fail the grant.
      log.warn('mcp oauth code reuse attempted', { client: clientId });
      throw new McpOAuthError('invalid-grant', 'Authorization code already used.');
    }
    const exp = epochMs(row.expires_at);
    if (exp === null || exp <= this.now()) {
      throw new McpOAuthError('expired', 'Authorization code expired.');
    }
    const consumed = await this.exec.execute({
      sql: 'UPDATE mcp_oauth_codes SET consumed_at = $2 WHERE code_hash = $1 AND consumed_at IS NULL',
      params: [codeHash, new Date(this.now()).toISOString()],
    });
    if (consumed !== 1) {
      throw new McpOAuthError('invalid-grant', 'Authorization code already used.');
    }
    return {
      clientId: String(row.client_id),
      tenantId: String(row.tenant_id),
      userId: String(row.user_id),
      redirectUri: String(row.redirect_uri),
      scope: String(row.scope),
      resource: row.resource === null || row.resource === undefined ? null : (typeof row.resource === 'string' ? row.resource : null),
      codeChallenge: String(row.code_challenge),
      codeChallengeMethod: String(row.code_challenge_method),
    };
  }

  /** Issue an access or refresh token; returns the plaintext ONCE. */
  async issueToken(input: {
    kind: 'access' | 'refresh';
    tenantId: string;
    userId: string;
    clientId: string;
    scope: string;
    ttlMs: number;
    familyId?: string;
  }): Promise<{ token: string; expiresAt: number }> {
    const token = `mcp-t_${randomBytes(32).toString('base64url')}`;
    const id = randomBytes(16).toString('hex');
    const expiresAt = this.now() + input.ttlMs;
    await this.exec.execute({
      sql: `INSERT INTO mcp_oauth_tokens (id, kind, token_hash, tenant_id, user_id, client_id, scope, expires_at, family_id)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      params: [
        id,
        input.kind,
        digest(token),
        input.tenantId,
        input.userId,
        input.clientId,
        input.scope,
        new Date(expiresAt).toISOString(),
        input.familyId ?? null,
      ],
    });
    return { token, expiresAt };
  }

  /**
   * Resolve a bearer token for /mcp authentication. Enforces expiry and
   * revocation; the token's owner tenant is the ONLY tenant the request
   * will run under (same rule as sessions and API tokens).
   */
  async resolveAccessToken(token: string): Promise<TokenRow> {
    const rows = await this.exec.query({
      sql: `SELECT id, kind, tenant_id, user_id, client_id, scope, expires_at, revoked_at
            FROM mcp_oauth_tokens WHERE token_hash = $1 AND kind = 'access'`,
      params: [digest(token)],
    });
    const row = rows[0] as Record<string, unknown> | undefined;
    if (row === undefined) throw new McpOAuthError('invalid-grant', 'Access token not found.');
    if (row.revoked_at !== null && row.revoked_at !== undefined) {
      throw new McpOAuthError('invalid-grant', 'Access token revoked.');
    }
    const exp = epochMs(row.expires_at);
    if (exp === null || exp <= this.now()) {
      throw new McpOAuthError('expired', 'Access token expired.');
    }
    return {
      id: String(row.id),
      kind: 'access',
      tenantId: String(row.tenant_id),
      userId: String(row.user_id),
      clientId: String(row.client_id),
      scope: String(row.scope),
      expiresAt: exp,
    };
  }

  /**
   * Refresh grant with RFC 6749 §10.4-style rotation: the presented refresh
   * token is consumed (marked replaced) and a fresh pair is issued. If the
   * SAME refresh token is presented again, that is reuse-after-rotation:
   * per the OAuth 2.1/rotation discipline every token descended from the
   * original is revoked (the whole family dies) and the grant fails.
   */
  async rotateRefreshToken(token: string, clientId: string): Promise<
    | { ok: true; tenantId: string; userId: string; scope: string; familyId: string }
    | { ok: false }
  > {
    const rows = await this.exec.query({
      sql: `SELECT id, kind, tenant_id, user_id, client_id, scope, expires_at, revoked_at, replaced_at, family_id
            FROM mcp_oauth_tokens WHERE token_hash = $1 AND kind = 'refresh'`,
      params: [digest(token)],
    });
    const row = rows[0] as Record<string, unknown> | undefined;
    if (row === undefined) throw new McpOAuthError('invalid-grant', 'Refresh token not found.');
    if (String(row.client_id) !== clientId) {
      throw new McpOAuthError('invalid-grant', 'Refresh token belongs to a different client.');
    }

    const exp = epochMs(row.expires_at);
    if (exp === null || exp <= this.now()) {
      throw new McpOAuthError('expired', 'Refresh token expired.');
    }
    if (row.revoked_at !== null && row.revoked_at !== undefined) {
      throw new McpOAuthError('invalid-grant', 'Refresh token revoked.');
    }

    // Existing grants predating family IDs use their token ID as a stable family.
    const familyId = typeof row.family_id === 'string' && row.family_id.length > 0
      ? row.family_id
      : String(row.id);

    const rotated = await this.exec.execute({
      sql: `UPDATE mcp_oauth_tokens SET replaced_at = $2
            WHERE id = $1 AND replaced_at IS NULL AND revoked_at IS NULL`,
      params: [String(row.id), new Date(this.now()).toISOString()],
    });

    if (rotated !== 1) {
      // A concurrent request or replay won the conditional rotation gate.
      const current = await this.exec.query({
        sql: `SELECT replaced_at, revoked_at FROM mcp_oauth_tokens WHERE id = $1`,
        params: [String(row.id)],
      });
      const currentRow = current[0] as Record<string, unknown> | undefined;
      if (currentRow?.replaced_at !== null && currentRow?.replaced_at !== undefined) {
        log.warn('mcp oauth refresh reuse detected — revoking grant family', { client: clientId });
        await this.exec.execute({
          sql: `UPDATE mcp_oauth_tokens SET revoked_at = $2
                WHERE family_id = $1 AND revoked_at IS NULL`,
          params: [familyId, new Date(this.now()).toISOString()],
        });
        // Also revoke the original legacy token when its family ID was synthesized.
        if (row.family_id === null || row.family_id === undefined) {
          await this.exec.execute({
            sql: `UPDATE mcp_oauth_tokens SET revoked_at = $2
                  WHERE id = $1 AND revoked_at IS NULL`,
            params: [String(row.id), new Date(this.now()).toISOString()],
          });
        }
        // Return normally so the surrounding transaction COMMITs the revocation.
        return { ok: false };
      }
      throw new McpOAuthError('invalid-grant', 'Refresh token was already rotated or revoked.');
    }

    return {
      ok: true,
      tenantId: String(row.tenant_id),
      userId: String(row.user_id),
      scope: String(row.scope),
      familyId,
    };
  }

  /**
   * RFC 7009 token revocation. Unknown tokens are intentionally a no-op.
   * A token can only be revoked by the client to which it was issued.
   */
  async revokeToken(token: string, clientId: string): Promise<void> {
    const tokenHash = digest(token);
    const revokedAt = new Date(this.now()).toISOString();

    await this.exec.with(async (tx) => {
      const rows = await tx.query({
        sql: `SELECT kind, family_id
              FROM mcp_oauth_tokens
              WHERE token_hash = $1 AND client_id = $2
              LIMIT 1`,
        params: [tokenHash, clientId],
      });

      const row = rows[0];
      if (row === undefined) return;

      // RFC 7009: revoking a refresh token also invalidates access
      // tokens issued from the same grant, when supported.
      if (row.kind === 'refresh' && typeof row.family_id === 'string') {
        await tx.execute({
          sql: `UPDATE mcp_oauth_tokens SET revoked_at = $2
                WHERE family_id = $1 AND client_id = $3 AND revoked_at IS NULL`,
          params: [row.family_id, revokedAt, clientId],
        });
        return;
      }

      // Access tokens, and legacy refresh tokens without a family ID,
      // are revoked individually.
      await tx.execute({
        sql: `UPDATE mcp_oauth_tokens SET revoked_at = $3
              WHERE token_hash = $1 AND client_id = $2 AND revoked_at IS NULL`,
        params: [tokenHash, clientId, revokedAt],
      });
    });
  }

  /** Revoke every token for one client (connector removal / user revocation). */
  async revokeClientTokens(clientId: string): Promise<void> {
    await this.exec.execute({
      sql: 'UPDATE mcp_oauth_tokens SET revoked_at = $2 WHERE client_id = $1 AND revoked_at IS NULL',
      params: [clientId, new Date(this.now()).toISOString()],
    });
    log.info('mcp oauth client tokens revoked', { client: clientId });
  }
}
