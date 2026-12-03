/** Batch 1 retention semantics on real PostgreSQL. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgresExecutor } from '../../src/storage/postgresExecutor.js';
import { applyMigrations } from '../../src/storage/migrations.js';
import { RetentionSweeper } from '../../src/storage/retention.js';
import { SqlDraftStore } from '../../src/drafts/draftStore.js';
import { startPg, type PgFixture } from '../helpers/pgFixture.js';

let pgf: PgFixture;
let exec: PostgresExecutor | undefined;
let store: SqlDraftStore;

beforeAll(async () => {
  pgf = await startPg({ prefix: 'lkm-pg-retention-' });
  await pgf.pg.createDatabase('lkm_retention_test');
  exec = new PostgresExecutor({ url: pgf.url('lkm_retention_test'), max: 3 });
  await applyMigrations(exec);
  store = new SqlDraftStore(exec, 'pg-retention-test-signing-key-32-bytes-minimum');
});

afterAll(async () => {
  await exec?.close().catch(() => undefined);
  await pgf.stop();
  pgf.cleanup();
});

describe('retention sweeper on PostgreSQL', () => {
  it('hard-deletes drafts beyond TTL and preserves drafts inside TTL', async () => {
    const old = await store.create(
      { tenantId: 'pg-retention', userId: 'pg-retention', text: 'expired' },
      '2026-12-02T23:59:58.000Z',
    );
    const fresh = await store.create(
      { tenantId: 'pg-retention', userId: 'pg-retention', text: 'fresh' },
      '2026-12-02T23:59:59.500Z',
    );
    const activeExec = exec;
    if (activeExec === undefined) throw new Error('PostgreSQL executor was not initialized.');
    const sweeper = new RetentionSweeper(activeExec, { draftRetentionMs: 1000 });
    const report = await sweeper.sweep(Date.parse('2026-12-03T00:00:00.000Z'));
    expect(report.deleted.drafts).toBe(1);
    await expect(store.get('pg-retention', 'pg-retention', old.id)).rejects.toMatchObject({ code: 'not-found' });
    await expect(store.get('pg-retention', 'pg-retention', fresh.id)).resolves.toMatchObject({ text: 'fresh' });
  });
});
