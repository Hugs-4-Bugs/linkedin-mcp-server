import { describe, expect, it } from 'vitest';
import { SqliteExecutor } from '../../src/storage/sqliteExecutor.js';
import { applyMigrations } from '../../src/storage/migrations.js';
import { UserAuthStore } from '../../src/auth/users/userAuthStore.js';
import { SqlTokenVault } from '../../src/auth/linkedin/sqlTokenVault.js';
import { generateVaultKey } from '../../src/auth/linkedin/tokenVault.js';
import { tenantKey } from '../../src/identity/tenant.js';

describe('UserAuthStore account erasure', () => {
  it('deletes tenant-owned records across newer product tables atomically', async () => {
    const exec = new SqliteExecutor(':memory:');
    await applyMigrations(exec);
    const auth = new UserAuthStore(exec);
    const user = await auth.createUser('erase-me', 'test-password');
    const other = await auth.createUser('keep-me', 'test-password');
    const session = await auth.issueSession(user);
    const vault = new SqlTokenVault(exec, generateVaultKey());
    const tenantContext = { tenantId: user.tenantId, userId: user.id };
    await vault.put(tenantContext, {
      accessToken: 'encrypted-linkedin-token',
      expiresAt: Date.now() + 60_000,
      scopes: ['w_member_social'],
    });
    await expect(vault.get(tenantContext)).resolves.toMatchObject({
      accessToken: 'encrypted-linkedin-token',
    });
    const otherTenantContext = { tenantId: other.tenantId, userId: other.id };
    await vault.put(otherTenantContext, {
      accessToken: 'other-linkedin-token',
      expiresAt: Date.now() + 60_000,
      scopes: ['w_member_social'],
    });

    await exec.execute({
      sql: 'INSERT INTO scheduled_posts (id, tenant_id, post_text, run_at) VALUES ($1, $2, $3, $4)',
      params: ['scheduled-1', user.tenantId, 'post', new Date().toISOString()],
    });
    await exec.execute({
      sql: 'INSERT INTO jobs (id, tenant_id, user_id, title, source_url, dedup_hash) VALUES ($1, $2, $3, $4, $5, $6)',
      params: ['job-1', user.tenantId, user.id, 'Engineer', 'https://example.test/job', 'hash-1'],
    });
    await exec.execute({
      sql: 'INSERT INTO job_documents (id, tenant_id, user_id, job_id, label) VALUES ($1, $2, $3, $4, $5)',
      params: ['doc-1', user.tenantId, user.id, 'job-1', 'resume'],
    });
    await exec.execute({
      sql: 'INSERT INTO drafts (id, tenant_id, user_id, text, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6)',
      params: ['draft-1', user.tenantId, user.id, 'private draft', new Date().toISOString(), new Date().toISOString()],
    });
    await exec.execute({
      sql: 'INSERT INTO messaging_drafts (id, tenant_id, user_id, recipient_hint, body) VALUES ($1, $2, $3, $4, $5)',
      params: ['message-1', user.tenantId, user.id, 'recipient', 'private message'],
    });
    await exec.execute({
      sql: 'INSERT INTO analytics_metrics (id, tenant_id, user_id, metric_key, value, recorded_for) VALUES ($1, $2, $3, $4, $5, $6)',
      params: ['metric-1', user.tenantId, user.id, 'views', 10, '2026-12-01'],
    });
    await exec.execute({
      sql: 'INSERT INTO outreach_prospects (id, tenant_id, user_id, company_name, website, domain_hash, source_url, source_name, retrieved_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
      params: ['prospect-1', user.tenantId, user.id, 'Example Co', 'https://example.test', 'domain-hash', 'https://example.test/about', 'website', new Date().toISOString()],
    });
    await exec.execute({
      sql: 'INSERT INTO outreach_drafts (id, prospect_id, tenant_id, user_id, channel, body) VALUES ($1, $2, $3, $4, $5, $6)',
      params: ['outreach-draft-1', 'prospect-1', user.tenantId, user.id, 'email', 'private outreach body'],
    });
    await exec.execute({
      sql: 'INSERT INTO outreach_events (id, prospect_id, tenant_id, user_id, event_type) VALUES ($1, $2, $3, $4, $5)',
      params: ['outreach-event-1', 'prospect-1', user.tenantId, user.id, 'draft-created'],
    });
    await exec.execute({
      sql: 'INSERT INTO mcp_oauth_codes (code_hash, client_id, tenant_id, user_id, redirect_uri, scope, code_challenge, code_challenge_method, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
      params: ['code-hash', 'client', user.tenantId, user.id, 'https://client.test/cb', 'mcp', 'challenge', 'S256', new Date(Date.now() + 60_000).toISOString()],
    });
    await exec.execute({
      sql: 'INSERT INTO mcp_oauth_tokens (id, kind, token_hash, tenant_id, user_id, client_id, scope, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
      params: ['oauth-token', 'access', 'token-hash', user.tenantId, user.id, 'client', 'mcp', new Date(Date.now() + 60_000).toISOString()],
    });

    await expect(auth.deleteUser(user.id)).resolves.toBe(1);
    await expect(auth.resolveSession(session.token)).rejects.toThrow();
    await expect(vault.get(tenantContext)).resolves.toBeUndefined();
    await expect(vault.get(otherTenantContext)).resolves.toMatchObject({
      accessToken: 'other-linkedin-token',
    });
    const checks = [
      ['scheduled_posts', 'tenant_id', user.tenantId],
      ['jobs', 'tenant_id', user.tenantId],
      ['job_documents', 'tenant_id', user.tenantId],
      ['drafts', 'tenant_id', user.tenantId],
      ['messaging_drafts', 'tenant_id', user.tenantId],
      ['analytics_metrics', 'tenant_id', user.tenantId],
      ['outreach_events', 'tenant_id', user.tenantId],
      ['outreach_drafts', 'tenant_id', user.tenantId],
      ['outreach_prospects', 'tenant_id', user.tenantId],
      ['mcp_oauth_codes', 'tenant_id', user.tenantId],
      ['mcp_oauth_tokens', 'tenant_id', user.tenantId],
    ] as const;
    for (const [table, column, tenantId] of checks) {
      const rows = await exec.query({
        sql: `SELECT COUNT(*) AS count FROM ${table} WHERE ${column} = $1`,
        params: [tenantId],
      });
      expect(Number(rows[0]?.count), table).toBe(0);
    }

    // Deleting one user must not erase another tenant's account.
    await expect(auth.verifyCredential('keep-me', 'test-password')).resolves.toMatchObject({
      id: other.id,
      tenantId: other.tenantId,
    });
    await exec.close();
  });
});


describe('UserAuthStore account state', () => {
  it('does not treat disabled or deleted users as active', async () => {
    const exec = new SqliteExecutor(':memory:');
    await applyMigrations(exec);
    const auth = new UserAuthStore(exec);
    const user = await auth.createUser('state-user', 'test-password');
    await expect(auth.isUserActive(user.id, user.tenantId)).resolves.toBe(true);
    await exec.execute({
      sql: 'UPDATE users SET disabled_at = $1 WHERE id = $2',
      params: [new Date().toISOString(), user.id],
    });
    await expect(auth.isUserActive(user.id, user.tenantId)).resolves.toBe(false);
    await auth.deleteUser(user.id);
    await expect(auth.isUserActive(user.id, user.tenantId)).resolves.toBe(false);
    await exec.close();
  });
});


describe('password hash input bounds', () => {
  it('rejects malformed or excessive stored scrypt parameters without deriving a hash', async () => {
    const { hashPassword, verifyPassword } = await import('../../src/auth/users/userAuthStore.js');
    const valid = hashPassword('bounded-password');
    expect(verifyPassword('bounded-password', valid)).toBe(true);
    expect(verifyPassword('bounded-password', valid.replace('scrypt$16384$8$1$', 'scrypt$999999999$8$1$'))).toBe(false);
    expect(verifyPassword('x'.repeat(1025), valid)).toBe(false);
    expect(() => hashPassword('x'.repeat(1025))).toThrow(/maximum supported length/);
  });
});


describe('account creation input bounds', () => {
  it('normalizes valid usernames and rejects blank, control, overlong and weak inputs', async () => {
    const exec = new SqliteExecutor(':memory:');
    await applyMigrations(exec);
    const auth = new UserAuthStore(exec);

    await expect(auth.createUser('   ', 'test-password')).rejects.toThrow(/username/);
    await expect(auth.createUser('bad\nname', 'test-password')).rejects.toThrow(/control characters/);
    await expect(auth.createUser('x'.repeat(129), 'test-password')).rejects.toThrow(/username/);
    await expect(auth.createUser('weak-user', 'short')).rejects.toThrow(/at least 10 characters/);

    const user = await auth.createUser('  normalized-user  ', 'test-password');
    expect(user.username).toBe('normalized-user');
    await expect(auth.verifyCredential(' normalized-user ', 'test-password')).resolves.toMatchObject({
      id: user.id,
      username: 'normalized-user',
    });
    await exec.close();
  });
});


describe('operator password reset revocation', () => {
  it('revokes sessions, API tokens and MCP OAuth grants atomically', async () => {
    const exec = new SqliteExecutor(':memory:');
    await applyMigrations(exec);
    const auth = new UserAuthStore(exec);
    const user = await auth.createUser('reset-operator', 'old-password-123', 'admin');
    await auth.createUser('reset-member', 'member-password-123');
    await expect(auth.resetPasswordForOperator('reset-member', 'new-password-456'))
      .rejects.toMatchObject({ code: 'user-not-found' });
    const session = await auth.issueSession(user);
    const apiToken = await auth.issueApiToken(user.tenantId, 'operator-reset');

    await exec.execute({
      sql: `INSERT INTO mcp_oauth_tokens
        (id, kind, token_hash, tenant_id, user_id, client_id, scope, expires_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      params: [
        'reset-oauth-token', 'access', 'reset-oauth-hash', user.tenantId, user.id,
        'reset-client', 'mcp', new Date(Date.now() + 60_000).toISOString(),
      ],
    });
    await exec.execute({
      sql: `INSERT INTO mcp_oauth_codes
        (code_hash, client_id, tenant_id, user_id, redirect_uri, scope, code_challenge, code_challenge_method, expires_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      params: [
        'reset-code-hash', 'reset-client', user.tenantId, user.id,
        'https://client.example/callback', 'mcp', 'challenge', 'S256',
        new Date(Date.now() + 60_000).toISOString(),
      ],
    });
    const ownerKey = tenantKey({ tenantId: user.tenantId, userId: user.id });
    await exec.execute({
      sql: 'INSERT INTO oauth_states (state, tenant_id, redirect_uri, expires_at) VALUES ($1, $2, $3, $4)',
      params: ['pending-linkedin-state', ownerKey, 'https://client.example/callback', new Date(Date.now() + 60_000).toISOString()],
    });

    const result = await auth.resetPasswordForOperator(' reset-operator ', 'new-password-456');
    expect(result).toMatchObject({
      userId: user.id,
      revokedSessions: 1,
      revokedApiTokens: 1,
      revokedOAuthTokens: 1,
      deletedOAuthCodes: 1,
    });
    await expect(auth.resolveSession(session.token)).rejects.toMatchObject({ code: 'session-revoked' });
    await expect(auth.resolveApiToken(apiToken)).rejects.toMatchObject({ code: 'session-revoked' });
    await expect(auth.verifyCredential('reset-operator', 'old-password-123'))
      .rejects.toMatchObject({ code: 'invalid-credentials' });
    await expect(auth.verifyCredential('reset-operator', 'new-password-456'))
      .resolves.toMatchObject({ id: user.id });

    const oauthRows = await exec.query({
      sql: 'SELECT revoked_at FROM mcp_oauth_tokens WHERE id = $1',
      params: ['reset-oauth-token'],
    });
    expect(oauthRows[0]?.revoked_at).not.toBeNull();
    const codeRows = await exec.query({
      sql: 'SELECT code_hash FROM mcp_oauth_codes WHERE code_hash = $1',
      params: ['reset-code-hash'],
    });
    expect(codeRows).toHaveLength(0);
    const stateRows = await exec.query({
      sql: 'SELECT state FROM oauth_states WHERE tenant_id = $1',
      params: [ownerKey],
    });
    expect(stateRows).toHaveLength(0);
    const auditRows = await exec.query({
      sql: "SELECT actor, action, detail FROM audit_log WHERE tenant_id = $1 AND action = 'password-reset'",
      params: [user.tenantId],
    });
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]).toMatchObject({ actor: 'reset-operator', action: 'password-reset' });
    expect(String(auditRows[0]?.detail)).toContain('sessions, API tokens and OAuth grants revoked');
    await exec.close();
  });
});
