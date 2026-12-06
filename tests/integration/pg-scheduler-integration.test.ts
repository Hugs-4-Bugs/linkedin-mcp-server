/**
 * Scheduler durability on real PostgreSQL (issue #68 / Batch 3).
 *
 * These tests use two independent connection pools against one embedded
 * PostgreSQL database to exercise multi-instance claim/recovery semantics.
 * SQLite-only scheduler tests are not treated as PostgreSQL evidence.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgresExecutor } from '../../src/storage/postgresExecutor.js';
import { applyMigrations } from '../../src/storage/migrations.js';
import { SqlScheduledPostStore } from '../../src/scheduling/scheduledPostStore.js';
import { startPg, type PgFixture } from '../helpers/pgFixture.js';

let pgf: PgFixture;
let execA: PostgresExecutor | undefined;
let execB: PostgresExecutor | undefined;
let storeA: SqlScheduledPostStore;
let storeB: SqlScheduledPostStore;

beforeAll(async () => {
  pgf = await startPg({ prefix: 'lkm-pg-scheduler-' });
  await pgf.pg.createDatabase('lkm_scheduler_test');
  const url = pgf.url('lkm_scheduler_test');
  execA = new PostgresExecutor({ url, max: 4 });
  execB = new PostgresExecutor({ url, max: 4 });
  await applyMigrations(execA);
  storeA = new SqlScheduledPostStore(execA, { maxAttempts: 3, retryBackoffMs: 1_000 });
  storeB = new SqlScheduledPostStore(execB, { maxAttempts: 3, retryBackoffMs: 1_000 });
});

afterAll(async () => {
  await execA?.close().catch(() => undefined);
  await execB?.close().catch(() => undefined);
  await pgf.stop();
  pgf.cleanup();
});

async function row(id: string): Promise<Record<string, unknown> | undefined> {
  const rows = await execA?.query({
    sql: 'SELECT status, attempts, lease_generation, post_urn, last_error FROM scheduled_posts WHERE id = $1',
    params: [id],
  });
  return rows?.[0] as Record<string, unknown> | undefined;
}

describe('scheduler multi-instance correctness on PostgreSQL', () => {
  it('creates the partial due-queue index on the PostgreSQL dialect', async () => {
    const indexes = await execA?.query({
      sql: "SELECT indexdef FROM pg_indexes WHERE indexname = 'idx_scheduled_posts_due'",
      params: [],
    });
    expect(indexes).toHaveLength(1);
    expect(String(indexes?.[0]?.indexdef)).toMatch(/WHERE.*status\s*=\s*'scheduled'/i);
  });

  it('two independent pools race to claim one due row; exactly one lease is issued', async () => {
    const inserted = await storeA.insert({
      tenantId: 'pg-scheduler-race',
      postText: 'one claim only',
      runAtMs: Date.now() - 5_000,
    });
    const outcomes = await Promise.all([
      ...Array.from({ length: 5 }, () => storeA.claimDue(Date.now(), 'pg-scheduler-race')),
      ...Array.from({ length: 5 }, () => storeB.claimDue(Date.now(), 'pg-scheduler-race')),
    ]);
    const winners = outcomes.filter((outcome) => outcome.claimed);
    expect(winners).toHaveLength(1);
    expect(winners[0]?.post?.id).toBe(inserted.id);
    expect(Number((await row(inserted.id))?.attempts)).toBe(1);
  });

  it('stale recovery fences an old worker and only counts a successful transition', async () => {
    const inserted = await storeA.insert({
      tenantId: 'pg-scheduler-recovery',
      postText: 'stale running lease',
      runAtMs: Date.now() - 5_000,
    });
    const claim = await storeA.claimDue(Date.now(), 'pg-scheduler-recovery');
    if (!claim.post) throw new Error('expected first worker to claim the row');
    await execA?.execute({
      sql: "UPDATE scheduled_posts SET updated_at = '2000-01-01T00:00:00.000Z' WHERE id = $1",
      params: [inserted.id],
    });

    const recoveries = await Promise.all([
      storeA.recoverInterrupted(1_000),
      storeB.recoverInterrupted(1_000),
    ]);
    expect(recoveries.reduce((sum, count) => sum + count, 0)).toBe(1);
    expect(await storeB.recoverInterrupted(1_000)).toBe(0);
    expect(await storeA.isLeaseHeld(inserted.id, claim.post.leaseGeneration)).toBe(false);
    expect(await storeA.beginPublication(inserted.id, claim.post.leaseGeneration)).toBe(false);

    const current = await row(inserted.id);
    expect(current?.status).toBe('scheduled');
    expect(Number(current?.lease_generation)).toBe(claim.post.leaseGeneration + 1);
  });

  it('cancellation wins while running and fences the worker before publication', async () => {
    const inserted = await storeA.insert({
      tenantId: 'pg-scheduler-cancel',
      postText: 'cancel before provider boundary',
      runAtMs: Date.now() - 5_000,
    });
    const claim = await storeA.claimDue(Date.now(), 'pg-scheduler-cancel');
    if (!claim.post) throw new Error('expected worker claim');
    expect(await storeB.cancel(inserted.id, 'pg-scheduler-cancel')).toBe(true);
    expect(await storeA.beginPublication(inserted.id, claim.post.leaseGeneration)).toBe(false);
    expect(await storeA.markPublished(inserted.id, 'urn:li:share:must-not-publish', claim.post.leaseGeneration)).toBe(false);
    expect((await row(inserted.id))?.status).toBe('cancelled');
  });

  it('cancellation and publication-boundary transition race with exactly one winner', async () => {
    const inserted = await storeA.insert({
      tenantId: 'pg-scheduler-boundary-race',
      postText: 'race cancellation against publication',
      runAtMs: Date.now() - 5_000,
    });
    const claim = await storeA.claimDue(Date.now(), 'pg-scheduler-boundary-race');
    if (!claim.post) throw new Error('expected worker claim');

    const [cancelled, publishing] = await Promise.all([
      storeB.cancel(inserted.id, 'pg-scheduler-boundary-race'),
      storeA.beginPublication(inserted.id, claim.post.leaseGeneration),
    ]);
    expect(Number(cancelled) + Number(publishing)).toBe(1);
    const current = await row(inserted.id);
    expect(current?.status).toBe(cancelled ? 'cancelled' : 'publishing');
    expect(await storeB.cancel(inserted.id, 'pg-scheduler-boundary-race')).toBe(false);
    expect(await storeA.beginPublication(inserted.id, claim.post.leaseGeneration)).toBe(false);
  });

  it('once publication begins, cancellation loses and stale recovery becomes ambiguous', async () => {
    const inserted = await storeA.insert({
      tenantId: 'pg-scheduler-publishing',
      postText: 'provider call may have started',
      runAtMs: Date.now() - 5_000,
    });
    const claim = await storeA.claimDue(Date.now(), 'pg-scheduler-publishing');
    if (!claim.post) throw new Error('expected worker claim');
    expect(await storeA.beginPublication(inserted.id, claim.post.leaseGeneration)).toBe(true);
    expect(await storeB.cancel(inserted.id, 'pg-scheduler-publishing')).toBe(false);
    await execA?.execute({
      sql: "UPDATE scheduled_posts SET updated_at = '2000-01-01T00:00:00.000Z' WHERE id = $1",
      params: [inserted.id],
    });

    expect(await storeB.recoverInterrupted(1_000)).toBe(1);
    expect(await storeA.markPublished(inserted.id, 'urn:li:share:late-result', claim.post.leaseGeneration)).toBe(false);
    const current = await row(inserted.id);
    expect(current?.status).toBe('ambiguous');
    expect(String(current?.last_error)).toMatch(/outcome unknown; not retried/);
    expect(current?.post_urn).toBeNull();
  });
});
