/**
 * M6 Issue #11 — REAL PostgreSQL integration tests (ADR-021).
 *
 * Engine: PostgreSQL 19 (embedded-postgres dev-dependency; real initdb,
 * real server, real pg wire protocol — NOT SQLite, NOT a mock).
 * Compose deployment pins postgres:17-alpine; the Postgres dialect surface
 * exercised here (DDL, INSERT ... ON CONFLICT, TIMESTAMPTZ, transactions,
 * numbered placeholders $1..n) is identical across PG 17/19. A live 17.x
 * bring-up remains part of the owner's staging deploy (deploy/README.md).
 *
 * Covers: migrations idempotency on real PG; PostgresExecutor query/execute/
 * with() incl. ROLLBACK; SQL vault round-trip + ciphertext-only + tenant
 * isolation; state store atomic single-use + replay + TTL; op ledger +
 * budget transactions under concurrency; user auth lifecycle; restart
 * survival on the SAME database (stop server, start a new one).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startPg, type PgFixture } from '../helpers/pgFixture.js';
import { PostgresExecutor } from '../../src/storage/postgresExecutor.js';
import { applyMigrations } from '../../src/storage/migrations.js';
import { SqlTokenVault, vaultKeyId } from '../../src/auth/linkedin/sqlTokenVault.js';
import { SqlOAuthStateStore } from '../../src/auth/linkedin/sqlStateStore.js';
import {
  SqlPostOperationStore,
  SqlPublishBudget,
} from '../../src/auth/linkedin/sqlPublishStores.js';
import { UserAuthStore } from '../../src/auth/users/userAuthStore.js';
import { SqlMcpOAuthStore } from '../../src/auth/mcpOAuth/store.js';
import { LOCAL_DEV_TENANT, type TenantContext } from '../../src/identity/tenant.js';
import { generateVaultKey } from '../../src/auth/linkedin/tokenVault.js';

const OTHER: TenantContext = { tenantId: 'tenant-other', userId: 'tenant-other' };
const KEY = generateVaultKey();
// Dynamic free port + failure-safe lifecycle (see helpers/pgFixture.ts):
// same latent collision/lifecycle defect fixed here as in pg-drafts.
const DB_NAME = 'lkm_test';

let pgf: PgFixture;
let exec: PostgresExecutor | undefined;

beforeAll(async () => {
  pgf = await startPg({ prefix: 'lkm-pg-' }); // persistent: keep the data dir across stop/start (restart tests)
  await pgf.pg.createDatabase(DB_NAME);
  exec = new PostgresExecutor({ url: pgf.url(DB_NAME), max: 4 });
  await applyMigrations(exec);
}, 120_000);

afterAll(async () => {
  // the restart test stops the servers; ensure exec pool is closed too
  await exec?.close().catch(() => undefined);
  await pgf.stop();
  pgf.cleanup();
});

describe('migrations on real PostgreSQL', () => {
  it('re-running applies nothing (idempotent)', async () => {
    const ran = await applyMigrations(exec);
    expect(ran).toEqual([]);
  });
  it('records applied ids', async () => {
    const rows = await exec.query({ sql: 'SELECT id, name FROM schema_migrations ORDER BY id' });
    expect(rows.length).toBeGreaterThan(0);
    expect(String(rows[0]?.name)).toBe('core tables');
  });
});

describe('PostgresExecutor semantics', () => {
  it('query returns rows; execute returns affected count', async () => {
    const rows = await exec.query({ sql: 'SELECT 1 AS one' });
    expect(Number(rows[0]?.one)).toBe(1);
    const n = await exec.execute({
      sql: `INSERT INTO oauth_states (state, tenant_id, redirect_uri, expires_at)
            VALUES ($1, $2, 'pending', now() + interval '10 minutes') RETURNING state`,
      params: ['exec-probe-state', 'tenant-exec'],
    });
    expect(n).toBe(1);
    const got = await exec.query({ sql: 'SELECT tenant_id FROM oauth_states WHERE state = $1', params: ['exec-probe-state'] });
    expect(String(got[0]?.tenant_id)).toBe('tenant-exec');
  });
  it('statement_timeout actually applies to NON-transactional queries (SET LOCAL regression)', async () => {
    // Regression for the 'SET LOCAL can only be used in transaction blocks'
    // warnings: plain query() previously emitted SET LOCAL outside a
    // transaction, which PostgreSQL IGNORES — the timeout never applied.
    // Now set session-level at pool connect; a slow statement must abort.
    const slow = new PostgresExecutor({
      url: pgf.url(DB_NAME),
      statementTimeoutMs: 500,
    });
    try {
      await expect(
        slow.query({ sql: "SELECT pg_sleep(3) AS slept" }),
      ).rejects.toThrow(/statement timeout|canceling|timeout/i);
    } finally {
      await slow.close();
    }
  });
  it('statement_timeout applies inside with() transactions (SET LOCAL path)', async () => {
    const slow = new PostgresExecutor({
      url: pgf.url(DB_NAME),
      statementTimeoutMs: 500,
    });
    try {
      await expect(
        slow.with(async (tx) => { await tx.query({ sql: 'SELECT pg_sleep(3) AS slept' }); }),
      ).rejects.toThrow(/statement timeout|canceling|timeout/i);
    } finally {
      await slow.close();
    }
  });
  it('with() commits on success and rolls back on throw', async () => {
    await exec.with(async (tx) => {
      await tx.execute({
        sql: `INSERT INTO oauth_states (state, tenant_id, redirect_uri, expires_at)
              VALUES ($1, $2, 'pending', now() + interval '1 minute')`,
        params: ['tx-ok-state', 'tenant-tx'],
      });
    });
    const ok = await exec.query({ sql: 'SELECT * FROM oauth_states WHERE state = $1', params: ['tx-ok-state'] });
    expect(ok.length).toBe(1);
    await expect(
      exec.with(async (tx) => {
        await tx.execute({
          sql: `INSERT INTO oauth_states (state, tenant_id, redirect_uri, expires_at)
                VALUES ($1, $2, 'pending', now() + interval '1 minute')`,
          params: ['tx-bad-state', 'tenant-tx'],
        });
        throw new Error('force rollback');
      }),
    ).rejects.toThrow('force rollback');
    const bad = await exec.query({ sql: 'SELECT * FROM oauth_states WHERE state = $1', params: ['tx-bad-state'] });
    expect(bad.length).toBe(0);
  });
  it('numbered placeholders bind correctly regardless of SQL order (SET $2 WHERE $1)', async () => {
    await exec.execute({
      sql: `INSERT INTO oauth_states (state, tenant_id, redirect_uri, expires_at)
            VALUES ($1, $2, 'pending', now() + interval '10 minutes')`,
      params: ['bind-state', 'tenant-bind'],
    });
    const n = await exec.execute({
      sql: 'UPDATE oauth_states SET consumed_at = $2 WHERE state = $1 AND consumed_at IS NULL',
      params: ['bind-state', new Date().toISOString()],
    });
    expect(n).toBe(1);
  });
});

describe('SQL token vault on PostgreSQL', () => {
  it('round-trips a TokenSet (real PG roundtrip of sealed envelope)', async () => {
    const vault = new SqlTokenVault(exec, KEY);
    const tokens = {
      accessToken: 'AQV-pg-token-xyz',
      expiresAt: Date.now() + 3_600_000,
      scopes: ['openid', 'profile', 'email', 'w_member_social'],
      memberSub: 'pg-member-1',
    };
    await vault.put(LOCAL_DEV_TENANT, tokens);
    expect(await vault.get(LOCAL_DEV_TENANT)).toEqual(tokens);
  });
  it('rewraps legacy token ciphertext with the active key on real PostgreSQL', async () => {
    const rotationDb = 'lkm_vault_rotation';
    await pgf.pg.createDatabase(rotationDb);
    const rotationExec = new PostgresExecutor({ url: pgf.url(rotationDb), max: 2 });
    try {
      await applyMigrations(rotationExec);
      const oldKey = generateVaultKey();
      const newKey = generateVaultKey();
      const tenant: TenantContext = { tenantId: 'pg-key-rotation-tenant', userId: 'pg-key-rotation-user' };
      const original = {
        accessToken: 'pg-rotation-canary-token',
        expiresAt: Date.now() + 60_000,
        scopes: ['openid', 'profile'],
        memberSub: 'pg-rotation-member',
      };
      await new SqlTokenVault(rotationExec, oldKey).put(tenant, original);
      await rotationExec.execute({
        sql: "UPDATE linkedin_tokens SET key_id = 'legacy' WHERE tenant_id = $1",
        params: [tenant.tenantId + '/' + tenant.userId],
      });

      const oldId = vaultKeyId(Buffer.from(oldKey, 'base64'));
      const rotatedVault = new SqlTokenVault(rotationExec, newKey, JSON.stringify({ [oldId]: oldKey }));
      expect(await rotatedVault.rotateAll()).toEqual({ scanned: 1, rotated: 1, remaining: 0 });
      const row = (await rotationExec.query({
        sql: 'SELECT key_id, ciphertext FROM linkedin_tokens WHERE tenant_id = $1',
        params: [tenant.tenantId + '/' + tenant.userId],
      }))[0];
      expect(String(row.key_id)).toBe(vaultKeyId(Buffer.from(newKey, 'base64')));
      expect(String(row.ciphertext)).not.toContain(original.accessToken);
      expect(await rotatedVault.get(tenant)).toEqual(original);
    } finally {
      await rotationExec.close();
    }
  });
  it('stores ONLY ciphertext (plaintext never reaches the table)', async () => {
    const rows = await exec.query({
      sql: 'SELECT ciphertext, iv, scopes, member_sub FROM linkedin_tokens WHERE tenant_id = $1',
      params: ['local-tenant/local-user'],
    });
    const row = rows[0];
    expect(String(row.ciphertext)).not.toContain('AQV-pg-token-xyz');
    expect(String(row.scopes)).toContain('w_member_social');
    expect(String(row.member_sub)).toBe('pg-member-1');
  });
  it('tenant isolation: OTHER tenant sees nothing of ours and vice versa', async () => {
    const vault = new SqlTokenVault(exec, KEY);
    expect(await vault.get(OTHER)).toBeUndefined();
    await vault.put(OTHER, { accessToken: 'other-pg', expiresAt: Date.now() + 60_000, scopes: ['openid'] });
    const mine = await vault.get(LOCAL_DEV_TENANT);
    expect(mine?.accessToken).toBe('AQV-pg-token-xyz');
    await vault.delete(OTHER);
    expect(await vault.get(OTHER)).toBeUndefined();
    expect(await vault.get(LOCAL_DEV_TENANT)).toMatchObject({ memberSub: 'pg-member-1' });
  });
});

describe('SQL OAuth state store on PostgreSQL', () => {
  it('create + consume works; replay rejected; TTL enforced; tenant-bound', async () => {
    let clock = Date.now();
    const store = new SqlOAuthStateStore(exec, 600_000, () => clock);
    const s1 = await store.create(LOCAL_DEV_TENANT);
    await store.consume(s1, LOCAL_DEV_TENANT);
    await expect(store.consume(s1, LOCAL_DEV_TENANT)).rejects.toMatchObject({ code: 'consumed' });
    const s2 = await store.create(LOCAL_DEV_TENANT);
    await expect(store.consume(s2, OTHER)).rejects.toMatchObject({ code: 'tenant-mismatch' });
    await store.consume(s2, LOCAL_DEV_TENANT);
    const shortTtl = new SqlOAuthStateStore(exec, 1_000, () => clock);
    const s3 = await shortTtl.create(LOCAL_DEV_TENANT);
    clock += 5_000;
    await expect(shortTtl.consume(s3, LOCAL_DEV_TENANT)).rejects.toMatchObject({ code: 'expired' });
  });
});

describe('SQL publish ledger + budget on PostgreSQL', () => {
  const TEN = 'pg-tenant-pub';
  it('enter/exit persists; duplicate window refuses identical; in-flight locks', async () => {
    const ledger = new SqlPostOperationStore(exec, 600_000);
    const h1 = await ledger.enter(TEN, 'first pg post');
    await ledger.exit(TEN, h1, 'success', 'urn:li:share:pg-1');
    await expect(ledger.enter(TEN, 'first pg post')).rejects.toMatchObject({ reason: 'recent-identical' });
    const h2 = await ledger.enter(TEN, 'second pg post');
    const second = await ledger.enter(TEN, 'second pg post').catch((e: unknown) => e as { reason?: string });
    expect(second.reason).toBe('in-flight');
    await ledger.exit(TEN, h2, 'ambiguous');
    await expect(ledger.enter(TEN, 'second pg post')).rejects.toMatchObject({ reason: 'suspect-after-ambiguous' });
  });
  it('budget capacity enforced transactionally on real PG', async () => {
    const budget = new SqlPublishBudget(exec, 2, 60_000);
    expect(await budget.take(TEN)).toBe(true);
    expect(await budget.take(TEN)).toBe(true);
    expect(await budget.take(TEN)).toBe(false);
    expect(await budget.available(TEN)).toBe(0);
  });
  it('concurrent take() calls never exceed capacity (real PG locking)', async () => {
    const budget = new SqlPublishBudget(exec, 3, 60_000);
    const results = await Promise.all([
      budget.take('concurrent-tenant'),
      budget.take('concurrent-tenant'),
      budget.take('concurrent-tenant'),
      budget.take('concurrent-tenant'),
      budget.take('concurrent-tenant'),
    ]);
    expect(results.filter((r) => r).length).toBe(3);
    expect(results.filter((r) => !r).length).toBe(2);
  });
  // M9 remediation defect 2 regression (shared SqlPublishBudget race):
  // fresh-tenant first-materialization — the exact scenario that
  // over-consumed before the fix (14 concurrent takes, 0 pre-existing row).
  // Exact assertions, repeated across fresh tenants; no retries, no slack.
  it('concurrent FIRST-time take() (fresh tenant) never exceeds capacity', async () => {
    for (let round = 1; round <= 10; round++) {
      const budget = new SqlPublishBudget(exec, 5, 60_000);
      const tenant = `pb-fresh-${String(round)}`;
      const results = await Promise.all(
        Array.from({ length: 14 }, () => budget.take(tenant)),
      );
      const allowed = results.filter((r) => r).length;
      expect(allowed, `round ${String(round)}: must equal capacity exactly`).toBe(5);
      expect(results.filter((r) => !r).length).toBe(9);
      expect(await budget.available(tenant)).toBe(0);
    }
  });
});


describe('MCP OAuth refresh rotation on real PostgreSQL', () => {
  it('concurrent refresh replay commits family revocation and invalidates every issued token', async () => {
    const store = new SqlMcpOAuthStore(exec);
    const { clientId } = await store.registerClient({
      clientName: 'PostgreSQL refresh concurrency test',
      redirectUris: ['https://client.example/callback'],
      grantTypes: ['authorization_code', 'refresh_token'],
      scopes: ['openid', 'profile'],
    });

    const original = await store.issueToken({
      kind: 'refresh',
      tenantId: 'pg-oauth-tenant',
      userId: 'pg-oauth-user',
      clientId,
      scope: 'openid profile',
      ttlMs: 60_000,
    });

    const rotateAndIssue = async () => store.withTransaction(async (tx) => {
      const family = await tx.rotateRefreshToken(original.token, clientId);
      if (!family.ok) return { ok: false as const };

      const access = await tx.issueToken({
        kind: 'access',
        tenantId: family.tenantId,
        userId: family.userId,
        clientId,
        scope: family.scope,
        ttlMs: 60_000,
        familyId: family.familyId,
      });
      const refresh = await tx.issueToken({
        kind: 'refresh',
        tenantId: family.tenantId,
        userId: family.userId,
        clientId,
        scope: family.scope,
        ttlMs: 60_000,
        familyId: family.familyId,
      });

      return {
        ok: true as const,
        familyId: family.familyId,
        accessToken: access.token,
        refreshToken: refresh.token,
      };
    });

    const results = await Promise.all([rotateAndIssue(), rotateAndIssue()]);
    const winners = results.filter((result) => result.ok);
    const replays = results.filter((result) => !result.ok);

    expect(winners).toHaveLength(1);
    expect(replays).toHaveLength(1);

    const winner = winners[0];
    // The losing replay must commit revocation of the original token and
    // every descendant, including the pair issued by the winning transaction.
    const familyRows = await exec.query({
      sql: `SELECT id, kind, revoked_at
            FROM mcp_oauth_tokens
            WHERE id = $1 OR family_id = $1
            ORDER BY kind, id`,
      params: [winner.familyId],
    });

    expect(familyRows).toHaveLength(3);
    expect(familyRows.every((row) => row.revoked_at !== null)).toBe(true);
    expect(familyRows.map((row) => row.kind).sort()).toEqual([
      'access',
      'refresh',
      'refresh',
    ]);

    await expect(store.resolveAccessToken(winner.accessToken))
      .rejects.toMatchObject({ kind: 'invalid-grant' });

    const originalRows = await exec.query({
      sql: `SELECT revoked_at FROM mcp_oauth_tokens WHERE id = $1`,
      params: [winner.familyId],
    });
    expect(originalRows).toHaveLength(1);
    expect(originalRows[0]?.revoked_at).not.toBeNull();
  });
});

describe('user auth store on PostgreSQL', () => {
  it('full lifecycle: create → verify → session → resolve → revoke; uniform errors; digests only', async () => {
    const store = new UserAuthStore(exec, 3_600_000);
    const user = await store.createUser('pg-alice', 'pg-strong-pass-123');
    expect(user.tenantId).toMatch(/^tenant-/);
    const bad = await store.verifyCredential('pg-alice', 'nope').catch((e: unknown) => e as { code?: string });
    expect(bad.code).toBe('invalid-credentials');
    const unknown = await store.verifyCredential('pg-nobody', 'x').catch((e: unknown) => e as { code?: string });
    expect(unknown.code).toBe('invalid-credentials');
    const good = await store.verifyCredential('pg-alice', 'pg-strong-pass-123');
    const s = await store.issueSession(good);
    expect(s.token.length).toBeGreaterThan(40);
    const resolved = await store.resolveSession(s.token);
    expect(resolved.user.tenantId).toBe(user.tenantId);
    // digest-at-rest: raw token never appears in the table
    const rows = await exec.query({ sql: 'SELECT token_hash FROM sessions' });
    const blob = JSON.stringify(rows.map((r) => String(r.token_hash)));
    expect(blob).not.toContain(s.token);
    await store.revokeSession(s.token);
    const revoked = await store.resolveSession(s.token).catch((e: unknown) => e as { code?: string });
    expect(revoked.code).toBe('session-revoked');
  });
  it('API tokens resolve to their tenant and revoke cleanly', async () => {
    const store = new UserAuthStore(exec, 3_600_000);
    const u = await store.createUser('pg-bob', 'pg-bob-pass-123');
    const tok = await store.issueApiToken(u.tenantId, 'pg-test');
    const who = await store.resolveApiToken(tok);
    expect(who.tenantId).toBe(u.tenantId);
    const rows = await exec.query({
      sql: 'SELECT id FROM api_tokens WHERE label = $1',
      params: ['pg-test'],
    });
    await store.revokeApiToken(String(rows[0]?.id));
    const after = await store.resolveApiToken(tok).catch((e: unknown) => e as { code?: string });
    expect(after.code).toBe('session-revoked');
  });
});

describe('M7 retention on real PostgreSQL (issue #16)', () => {
  const sweepTenant = 'pg-sweep-tenant';
  it('RetentionSweeper deletes expired rows per class on PG', async () => {
    const { RetentionSweeper } = await import('../../src/storage/retention.js');
    const sw = new RetentionSweeper(exec);
    // expired oauth_state
    const sweepNow = Date.now();
    const expiredState = 'pg-sweep-state';

    await exec.execute({
      sql: `INSERT INTO oauth_states (state, tenant_id, redirect_uri, expires_at)
            VALUES ($1, $2, 'pending', $3)`,
      params: [expiredState, sweepTenant, new Date(sweepNow - 60_000).toISOString()],
    });
    // ended publish op past the horizon
    await exec.execute({
      sql: `INSERT INTO publish_operations (tenant_id, content_hash, state, ended_at, started_at)
            VALUES ($1, 'pg-sweep-hash', 'success', $2, $2)`,
      params: [sweepTenant, new Date(Date.now() - 3_600_000).toISOString()],
    });
    // audit row past retention
    await exec.execute({
      sql: 'INSERT INTO audit_log (tenant_id, actor, action) VALUES ($1, $2, $3)',
      params: [sweepTenant, 'probe', 'retention'],
    });
    await exec.execute({
      sql: 'UPDATE audit_log SET created_at = $1 WHERE tenant_id = $2 AND actor = $3',
      params: [new Date(Date.now() - (90 * 86_400_000 + 3_600_000)).toISOString(), sweepTenant, 'probe'],
    });
    const r = await sw.sweep(sweepNow);
    expect(r.deleted.oauth_states).toBeGreaterThanOrEqual(1);
    expect(r.deleted.publish_operations).toBe(1);
    expect(r.deleted.audit_log).toBe(1);

    const expiredStateAfterSweep = await exec.query({
      sql: 'SELECT state FROM oauth_states WHERE state = $1',
      params: [expiredState],
    });
    expect(expiredStateAfterSweep).toHaveLength(0);

    // Idempotence: the state inserted by this test is already gone.
    const r2 = await sw.sweep(sweepNow);
    expect(r2.deleted.oauth_states).toBe(0);
  });

  it('account removal cascades on PG (transactional deleteUser)', async () => {
    const store = new UserAuthStore(exec, 3_600_000);
    const u = await store.createUser('pg-rm-user', 'pg-rm-pass-12345');
    await store.issueSession(u);
    await store.issueApiToken(u.tenantId, 'pg-rm');
    await store.audit(u.tenantId, 'user', 'login', 'probe');
    await exec.execute({
      sql: `INSERT INTO publish_budgets (tenant_id, window_ms, capacity, hits)
            VALUES ($1, 86400000, 2, '[]')`,
      params: [u.tenantId],
    });
    expect(await store.deleteUser(u.id)).toBe(1);
    const rows = await exec.query({ sql: 'SELECT id FROM users WHERE id = $1', params: [u.id] });
    expect(rows.length).toBe(0);
    // tenant-owned rows all gone
    for (const sql of [
      'SELECT * FROM api_tokens WHERE tenant_id = $1',
      'SELECT * FROM audit_log WHERE tenant_id = $1',
      'SELECT * FROM publish_budgets WHERE tenant_id = $1',
    ]) {
      const r = await exec.query({ sql, params: [u.tenantId] });
      expect(r.length).toBe(0);
    }
    // this user's sessions cascaded (earlier tests' sessions may remain)
    const sess = await exec.query({
      sql: 'SELECT * FROM sessions s JOIN users u ON s.user_id = u.id WHERE u.username = $1',
      params: ['pg-rm-user'],
    });
    expect(sess.length).toBe(0);
  });
});

describe('restart survival on PostgreSQL (stop server, start new one)', () => {
  it('tokens/ledger/budget survive a server restart', async () => {
    // Stop the shared server, start a NEW instance on the SAME data dir
    // (restart/crash simulation), verify persisted rows, then leave a
    // running instance for afterAll teardown. embedded-postgres stop()
    // can reject with non-Error values — tolerate and press on: what
    // matters is that a fresh server on the same cluster sees the data.
    await exec.close();
    await pgf.stop();
    // Restart on the SAME data dir + port the fixture owns (crash/restart
    // simulation) via the fixture's restart() — keeps teardown coherent.
    const pg2 = await pgf.restart();
    const exec2 = new PostgresExecutor({
      url: pgf.url(DB_NAME),
    });
    // migrations already applied → no-op on the restarted server
    expect(await applyMigrations(exec2)).toEqual([]);
    const vault2 = new SqlTokenVault(exec2, KEY);
    const got = await vault2.get(LOCAL_DEV_TENANT);
    expect(got?.accessToken).toBe('AQV-pg-token-xyz');
    expect(got?.memberSub).toBe('pg-member-1');
    const budget2 = new SqlPublishBudget(exec2, 2, 60_000);
    expect(await budget2.available('pg-tenant-pub')).toBe(0); // both hits persisted
    await exec2.close();
    await pg2.stop().catch(() => undefined);
  }, 180_000);
});

