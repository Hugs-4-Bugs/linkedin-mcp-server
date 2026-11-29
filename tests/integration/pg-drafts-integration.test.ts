/**
 * Batch 1 (issue #39) — persistent drafts on REAL PostgreSQL.
 *
 * Same engine as pg-integration.test.ts: embedded-postgres (real initdb,
 * real wire protocol — NOT SQLite). Proves the migration m4 + store
 * semantics on the production database dialect:
 *
 *  - migration m4 materializes drafts + index, idempotent re-run
 *  - CRUD + ownership isolation on PG
 *  - optimistic concurrency: stale version rejects typed, concurrent
 *    single-winner under REAL parallel transactions
 *  - keyset pagination stability
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';
import { PostgresExecutor } from '../../src/storage/postgresExecutor.js';
import { applyMigrations } from '../../src/storage/migrations.js';
import { SqlDraftStore } from '../../src/drafts/draftStore.js';

const PG_PORT = 5443 + (process.env.VITEST_POOL_ID ? Number(process.env.VITEST_POOL_ID) : 0);
const DATA_DIR = mkdtempSync(join(tmpdir(), 'lkm-pg-drafts-'));

let pg: InstanceType<typeof EmbeddedPostgres>;
let exec: PostgresExecutor;
let store: SqlDraftStore;

beforeAll(async () => {
  pg = new EmbeddedPostgres({
    databaseDir: join(DATA_DIR, 'db'),
    user: 'lkm',
    password: 'pg-test-fixture-pw',
    port: PG_PORT,
    persistent: true,
  });
  await pg.initialise();
  await pg.start();
  await pg.createDatabase('lkm_drafts_test');
  exec = new PostgresExecutor({ url: `postgres://lkm:pg-test-fixture-pw@127.0.0.1:${String(PG_PORT)}/lkm_drafts_test`, max: 4 });
  await applyMigrations(exec);
  store = new SqlDraftStore(exec);
});

afterAll(async () => {
  await exec.close();
  await pg.stop();
  rmSync(DATA_DIR, { recursive: true, force: true });
});

const T = { tenantId: 'pg-t1', userId: 'pg-u1' };

describe('drafts on PostgreSQL (migration m4 + store semantics)', () => {
  it('migration m4 is applied and idempotent; table + index exist', async () => {
    const ran = await applyMigrations(exec);
    expect(ran).not.toContain('m4:persistent drafts');
    const tables = await exec.query({
      sql: `SELECT tablename FROM pg_tables WHERE tablename = 'drafts'`,
      params: [],
    });
    expect(tables.length).toBe(1);
    const idx = await exec.query({
      sql: `SELECT indexname FROM pg_indexes WHERE indexname = 'idx_drafts_owner_page'`,
      params: [],
    });
    expect(idx.length).toBe(1);
  });

  it('CRUD + ownership isolation on PG', async () => {
    const row = await store.create({ tenantId: T.tenantId, userId: T.userId, text: 'pg draft', title: 't' }, '2026-11-28T11:00:00.000Z');
    const got = await store.get(T.tenantId, T.userId, row.id);
    expect(got.text).toBe('pg draft');
    // Foreign user (same tenant): not-found.
    await expect(store.get(T.tenantId, 'other', row.id)).rejects.toMatchObject({ code: 'not-found' });
    // Foreign tenant: not-found.
    await expect(store.get('other-tenant', T.userId, row.id)).rejects.toMatchObject({ code: 'not-found' });
  });

  it('optimistic concurrency: stale version is a typed conflict; row untouched', async () => {
    const row = await store.create({ tenantId: T.tenantId, userId: T.userId, text: 'base' }, '2026-11-28T11:01:00.000Z');
    const a = await store.update(T.tenantId, T.userId, row.id, 1, { text: 'winner' }, '2026-11-28T11:02:00.000Z');
    expect(a.version).toBe(2);
    await expect(
      store.update(T.tenantId, T.userId, row.id, 1, { text: 'loser' }, '2026-11-28T11:03:00.000Z'),
    ).rejects.toMatchObject({ code: 'version-conflict' });
    const final = await store.get(T.tenantId, T.userId, row.id);
    expect(final.text).toBe('winner');
    expect(final.version).toBe(2);
  });

  it('REAL parallel racing updates: exactly one winner per version step', async () => {
    const row = await store.create({ tenantId: T.tenantId, userId: T.userId, text: 'race' }, '2026-11-28T11:04:00.000Z');
    const attempts = Array.from({ length: 8 }, (_, i) =>
      store
        .update(T.tenantId, T.userId, row.id, 1, { text: `racer-${String(i)}` }, '2026-11-28T11:05:00.000Z')
        .then(() => 'ok')
        .catch((e: unknown) => ((e as { code?: string }).code === 'version-conflict' ? 'conflict' : 'error')),
    );
    const outcomes = await Promise.all(attempts);
    // Exactly ONE racer can move version 1→2; the rest conflict.
    expect(outcomes.filter((o) => o === 'ok')).toHaveLength(1);
    expect(outcomes.filter((o) => o === 'conflict')).toHaveLength(7);
    const final = await store.get(T.tenantId, T.userId, row.id);
    expect(final.version).toBe(2);
  });

  it('keyset pagination walks PG rows newest-first without overlap', async () => {
    for (let i = 0; i < 12; i++) {
      await store.create(
        { tenantId: 'pg-page', userId: 'pg-page', text: `d${String(i)}` },
        new Date(Date.UTC(2026, 5, 1, 0, i)).toISOString(),
      );
    }
    const p1 = await store.list('pg-page', 'pg-page', { limit: 5 });
    expect(p1.drafts.length).toBe(5);
    const p2 = await store.list('pg-page', 'pg-page', { limit: 5, cursor: p1.nextCursor ?? '' });
    expect(p2.drafts.length).toBe(5);
    const ids = new Set([...p1.drafts, ...p2.drafts].map((d) => d.id));
    expect(ids.size).toBe(10);
    const p3 = await store.list('pg-page', 'pg-page', { limit: 5, cursor: p2.nextCursor ?? '' });
    expect(p3.drafts.length).toBe(2);
    expect(p3.nextCursor).toBeNull();
  });
});
