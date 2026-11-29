/**
 * Run 2 closure — Batch 4/5 stores on REAL PostgreSQL (issue #42/#43,
 * #44 SQLite/PostgreSQL parity gate).
 *
 * Same engine as pg-drafts-integration.test.ts: embedded-postgres (real
 * initdb, real wire protocol — NOT SQLite). Proves migrations m6/m7/m8
 * and the store semantics on the production dialect:
 *
 *  - migrations m6 (jobs + job_documents), m7 (analytics_metrics),
 *    m8 (messaging_drafts) materialize idempotently on PG
 *  - job CRUD + dedup (UNIQUE index fires as a typed duplicate) +
 *    ownership isolation on PG
 *  - keyset pagination + owner-bound cursor refusal on PG
 *  - messaging drafts isolation; metrics provenance + calculated label;
 *    retention sweep deletes only expired rows on PG
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';
import { PostgresExecutor } from '../../src/storage/postgresExecutor.js';
import { applyMigrations } from '../../src/storage/migrations.js';
import { SqlJobStore, JobError } from '../../src/jobs/jobStore.js';
import { SqlMessagingDraftStore } from '../../src/messaging/messagingDraftStore.js';
import { SqlAnalyticsStore } from '../../src/analytics/analyticsStore.js';
import { RetentionSweeper, type RetentionPolicy } from '../../src/storage/retention.js';

const PG_PORT = 5463 + (process.env.VITEST_POOL_ID ? Number(process.env.VITEST_POOL_ID) : 0);
const DATA_DIR = mkdtempSync(join(tmpdir(), 'lkm-pg-run2-'));

let pg: InstanceType<typeof EmbeddedPostgres>;
let exec: PostgresExecutor;
let jobs: SqlJobStore;
let msgDrafts: SqlMessagingDraftStore;
let metrics: SqlAnalyticsStore;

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
  await pg.createDatabase('lkm_run2_test');
  exec = new PostgresExecutor({ url: `postgres://lkm:pg-test-fixture-pw@localhost:${String(PG_PORT)}/lkm_run2_test` });
  const ran = await applyMigrations(exec);
  expect(ran.some((m) => m.includes('job tracking'))).toBe(true);
  expect(ran.some((m) => m.includes('analytics metrics'))).toBe(true);
  expect(ran.some((m) => m.includes('messaging drafts'))).toBe(true);
  jobs = new SqlJobStore(exec);
  msgDrafts = new SqlMessagingDraftStore(exec);
  metrics = new SqlAnalyticsStore(exec);
});

afterAll(async () => {
  await exec.close();
  await pg.stop();
  rmSync(DATA_DIR, { recursive: true, force: true });
});

describe('jobs on real PostgreSQL (m6, issue #42)', () => {
  it('idempotent migration re-run: applying again changes nothing', async () => {
    const again = await applyMigrations(exec);
    expect(again.some((m) => m.includes('job tracking'))).toBe(false);
  });

  it('create → get with provenance; status stages; notes append', async () => {
    const job = await jobs.create(
      {
        tenantId: 'pgt', userId: 'u1', title: 'PG Engineer', company: 'PG Corp',
        sourceUrl: 'https://boards.example.com/pg/1',
        provenance: {
          sourceName: 's', provider: 'user-data', sourceUrl: 'https://boards.example.com/pg/1',
          retrievedAt: '2026-11-29T00:00:00.000Z', dataOrigin: 'user-supplied',
          providerLimitations: 'user record',
        },
      },
      '2026-11-29T00:00:00.000Z',
    );
    const got = await jobs.get('pgt', 'u1', job.id);
    expect(got?.provenance?.provider).toBe('user-data');
    const staged = await jobs.setStatus('pgt', 'u1', job.id, 'researching', '2026-11-29T01:00:00.000Z');
    expect(staged.status).toBe('researching');
    const noted = await jobs.addNote('pgt', 'u1', job.id, 'pg note', '2026-11-29T02:00:00.000Z');
    expect(noted.notes.map((n) => n.note)).toEqual(['pg note']);
  });

  it('dedup: FIRST-INSERT race — N simultaneous contenders on a FRESH key, exactly one winner, others typed duplicate (real PG concurrency)', async () => {
    // Review remediation: the previous version pre-inserted the row and
    // then raced, which only exercised the already-existing path. This
    // one uses a fresh unique URL and launches N contenders that all
    // begin their INSERT as close to simultaneously as the event loop
    // allows (shared start barrier), against the REAL PostgreSQL server.
    const FRESH = `https://boards.example.com/pg/first-insert-race/${String(Date.now())}-${String(Math.trunc(Math.random() * 1e6))}`;
    const N = 8;
    const TENANT = 'pgt';
    const USER = 'u2';
    let started = 0;
    let go = (): void => { /* set below */ };
    const gate = new Promise<void>((resolve) => { go = resolve; });
    const contenders = Array.from({ length: N }, (_, i) =>
      (async () => {
        started += 1;
        if (started === N) go(); // last one releases the barrier
        await gate; // ALL contenders are in-flight before any INSERT runs
        return jobs.create({ tenantId: TENANT, userId: USER, title: `contender-${String(i)}`, sourceUrl: FRESH }, '2026-11-29T00:00:00.000Z');
      })(),
    );
    const settled = await Promise.allSettled(contenders);

    // exactly ONE winner:
    const winners = settled.filter((r) => r.status === 'fulfilled');
    expect(winners).toHaveLength(1);
    // every other contender gets the TYPED duplicate outcome:
    const losers = settled.filter((r) => r.status === 'rejected');
    expect(losers).toHaveLength(N - 1);
    for (const l of losers) {
      expect(l.reason).toBeInstanceOf(JobError);
      expect(l.reason).toMatchObject({ code: 'duplicate' });
    }
    // exactly one persisted record for the fresh key:
    const rows = await exec.query({
      sql: `SELECT COUNT(*)::int AS n FROM jobs WHERE tenant_id = $1 AND user_id = $2 AND source_url = $3`,
      params: [TENANT, USER, FRESH],
    });
    expect((rows[0] as { n: number }).n).toBe(1);
    // and the stored record is the winner's:
    if (winners[0]?.status === 'fulfilled') {
      const w = (winners[0] as PromiseFulfilledResult<{ id: string }>).value;
      const again = await jobs.get(TENANT, USER, w.id);
      expect(again?.sourceUrl).toBe(FRESH);
    }

    // Same URL, DIFFERENT owner: allowed (per-user dedup):
    const other = await jobs.create({ tenantId: 'pgt2', userId: 'uX', title: 'other-owner', sourceUrl: FRESH }, '2026-11-29T00:00:00.000Z');
    expect(other.id).toBeTruthy();
    // and a SECOND sequential insert for the same owner is still a typed duplicate:
    await expect(
      jobs.create({ tenantId: TENANT, userId: USER, title: 'late', sourceUrl: FRESH }, '2026-11-29T00:00:00.000Z'),
    ).rejects.toMatchObject({ code: 'duplicate' });
  });

  it('ownership isolation: cross-owner access is not-found on PG', async () => {
    const job = await jobs.create({ tenantId: 'pgt', userId: 'iso', title: 'ISO', sourceUrl: 'https://boards.example.com/pg/iso' }, '2026-11-29T00:00:00.000Z');
    expect(await jobs.get('pgt', 'someone-else', job.id)).toBeNull();
    await expect(jobs.setStatus('pgt', 'not-owner', job.id, 'applied', '2026-11-29T00:00:00.000Z')).rejects.toMatchObject({ code: 'not-found' });
    expect(await jobs.delete('other-tenant', 'iso', job.id)).toBe(false);
  });

  it('documents + keyset pagination + cross-owner cursor refusal', async () => {
    const job = await jobs.create({ tenantId: 'pgt', userId: 'p2', title: 'P', sourceUrl: 'https://boards.example.com/pg/p' }, '2026-11-29T00:00:00.000Z');
    const doc = await jobs.addDocument('pgt', 'p2', job.id, { kind: 'resume', label: 'PG resume' }, '2026-11-29T00:00:00.000Z');
    expect((await jobs.listDocuments('pgt', 'p2', job.id)).length).toBe(1);
    expect(await jobs.deleteDocument('pgt', 'p2', job.id, doc.id)).toBe(true);

    for (let i = 0; i < 4; i++) {
      await jobs.create({ tenantId: 'pgt', userId: 'p2', title: `J${String(i)}`, sourceUrl: `https://boards.example.com/pg/p2/${String(i)}` }, `2026-11-29T0${String(i)}:00:00.000Z`);
    }
    const page1 = await jobs.list('pgt', 'p2', { limit: 3 });
    expect(page1.jobs).toHaveLength(3);
    expect(page1.nextCursor).not.toBeNull();
    const page2 = await jobs.list('pgt', 'p2', { limit: 3, cursor: page1.nextCursor ?? '' });
    const ids = [...page1.jobs, ...page2.jobs].map((j) => j.id);
    expect(new Set(ids).size).toBe(ids.length);
    await expect(jobs.list('pgt', 'intruder', { cursor: page1.nextCursor ?? '' })).rejects.toMatchObject({ code: 'invalid-input' });
  });
});

describe('messaging drafts + analytics metrics on real PostgreSQL (m7/m8, issue #43)', () => {
  it('messaging drafts: owner-scoped create/list/delete', async () => {
    const d = await msgDrafts.create({ tenantId: 'pgm', userId: 'u1', recipientHint: 'h', body: 'b' }, '2026-11-29T00:00:00.000Z');
    expect((await msgDrafts.list('pgm', 'u1')).length).toBe(1);
    expect(await msgDrafts.list('pgm', 'other')).toEqual([]);
    expect(await msgDrafts.delete('pgm', 'u1', d.id)).toBe(true);
  });

  it('metrics: provenance mandatory for user-supplied; calculated distinct; aggregates sum only user-supplied rows', async () => {
    await expect(
      metrics.record({ tenantId: 'pga', userId: 'u1', metricKey: 'views', value: 1, recordedFor: 'x', dataOrigin: 'user-supplied' }, '2026-11-29T00:00:00.000Z'),
    ).rejects.toMatchObject({ code: 'invalid-input' });
    await metrics.record(
      { tenantId: 'pga', userId: 'u1', metricKey: 'views', value: 10, recordedFor: 'x', dataOrigin: 'user-supplied', provenance: { source: 'user', importedAt: '2026-11-29T00:00:00.000Z' } },
      '2026-11-29T00:00:00.000Z',
    );
    await metrics.record(
      { tenantId: 'pga', userId: 'u1', metricKey: 'views', value: 32, recordedFor: 'y', dataOrigin: 'user-supplied', provenance: { source: 'user', importedAt: '2026-11-29T00:00:00.000Z' } },
      '2026-11-29T00:00:00.000Z',
    );
    await metrics.record(
      { tenantId: 'pga', userId: 'u1', metricKey: 'views', value: 999, recordedFor: 'z', dataOrigin: 'calculated' },
      '2026-11-29T00:00:00.000Z',
    );
    const agg = await metrics.aggregate('pga', 'u1', 'views');
    expect(agg.sum).toBe(42); // 10+32 — the calculated row is excluded
    expect(agg.count).toBe(2);
  });

  it('retention sweep on PG: only expired messaging drafts and metrics are deleted', async () => {
    const OLD = '2020-01-01T00:00:00.000Z';
    const RECENT = new Date().toISOString();
    await msgDrafts.create({ tenantId: 'pgr', userId: 'u1', recipientHint: 'old', body: 'x' }, OLD);
    await msgDrafts.create({ tenantId: 'pgr', userId: 'u2', recipientHint: 'new', body: 'y' }, RECENT);
    await metrics.record(
      { tenantId: 'pgr', userId: 'u1', metricKey: 'views', value: 1, recordedFor: 'x', dataOrigin: 'user-supplied', provenance: { source: 'user', importedAt: OLD } },
      OLD,
    );
    const sweeper = new RetentionSweeper(exec, {
      sessionTtlMs: 86_400_000,
      oauthStateTtlMs: 600_000,
      publishOpHorizonMs: 600_000,
      auditRetentionMs: 90 * 86_400_000,
      apiTokenRevokedGraceMs: 86_400_000,
      budgetWindowMs: 86_400_000,
      scheduledPostRetentionMs: 90 * 86_400_000,
      draftRetentionMs: 90 * 86_400_000,
      messagingDraftRetentionMs: 30 * 86_400_000,
      metricRetentionMs: 30 * 86_400_000,
    } satisfies RetentionPolicy);
    const report = await sweeper.sweep();
    expect(report.deleted.messaging_drafts).toBe(1);
    expect(report.deleted.analytics_metrics).toBe(1);
    expect((await msgDrafts.list('pgr', 'u2')).length).toBe(1);
  });
});
