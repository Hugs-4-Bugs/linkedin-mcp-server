import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteExecutor } from '../../src/storage/sqliteExecutor.js';
import { applyMigrations } from '../../src/storage/migrations.js';

const DIR = mkdtempSync(join(tmpdir(), 'lkm-oauth-legacy-'));
const DB = join(DIR, 'oauth.db');
let exec: SqliteExecutor;

beforeAll(async () => {
  exec = new SqliteExecutor(DB);
  await applyMigrations(exec);
});

afterAll(async () => {
  await exec.close();
  rmSync(DIR, { recursive: true, force: true });
});

describe('LinkedIn OAuth legacy PKCE cleanup (migration 13)', () => {
  it('clears verifier values already persisted by the obsolete LinkedIn PKCE flow', async () => {
    await exec.execute({
      sql: `INSERT INTO oauth_states (state, tenant_id, redirect_uri, expires_at, code_verifier)
            VALUES ($1, $2, 'pending', $3, $4)`,
      params: ['legacy-state', 'legacy-tenant', new Date(Date.now() + 60_000).toISOString(), 'legacy-verifier-secret'],
    });
    // Recreate an installation upgraded only through migration 12.
    await exec.execute({ sql: 'DELETE FROM schema_migrations WHERE id = $1', params: [13] });
    const applied = await applyMigrations(exec);
    expect(applied).toContain('m13:clear obsolete linkedin oauth pkce verifier material');
    const rows = await exec.query({
      sql: 'SELECT code_verifier FROM oauth_states WHERE state = $1',
      params: ['legacy-state'],
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.code_verifier).toBeNull();
    // Re-running is idempotent and does not restore the secret.
    expect(await applyMigrations(exec)).toEqual([]);
  });
});
