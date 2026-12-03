/**
 * Batch 5 (issue #43) tests: truthful capability gates, messaging
 * provider seam (no fake sending), messaging drafts (local only),
 * analytics provenance and user-supplied metric handling, persistence +
 * restart, tenant isolation, and the official-feasibility contract.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteExecutor } from '../../src/storage/sqliteExecutor.js';
import { applyMigrations } from '../../src/storage/migrations.js';
import { SqlAnalyticsStore } from '../../src/analytics/analyticsStore.js';
import { SqlMessagingDraftStore } from '../../src/messaging/messagingDraftStore.js';
import { RetentionSweeper, type RetentionPolicy } from '../../src/storage/retention.js';
import { buildMessagingRegistry } from '../../src/messaging/messagingProvider.js';

const DIR = mkdtempSync(join(tmpdir(), 'lkm-b5-'));

// ===========================================================================
// 1. Messaging capability truth (§B/§C)
// ===========================================================================
describe('messaging capability truthfulness (issue #43 §B/§C)', () => {
  it('the only registered channel reports NOT available, with the precise reason', () => {
    const reg = buildMessagingRegistry();
    const report = reg.capabilityReport();
    expect(report.messagingAvailable).toBe(false);
    expect(report.channels).toHaveLength(1);
    const ch = report.channels[0];
    expect(ch?.available).toBe(false);
    expect(ch?.reason).toMatch(/no member messaging API/i);
    expect(ch?.reason).toMatch(/Messages\/Invitation APIs are not a requestable product/i);
  });

  it('the provider can NEVER pretend to send: send() returns sent:false', async () => {
    const reg = buildMessagingRegistry();
    const provider = reg.list()[0];
    if (provider === undefined) throw new Error('registry must carry the truthful channel');
    const result = await provider.send();
    expect(result.sent).toBe(false);
    expect(result.error).toMatch(/not available/);
  });

  it('status is stable across calls (no flap between available/unavailable)', () => {
    const reg = buildMessagingRegistry();
    const p = reg.list()[0];
    if (p === undefined) throw new Error('registry must carry the truthful channel');
    expect(p.status().available).toBe(false);
    expect(p.status().available).toBe(false);
  });
});

// ===========================================================================
// 2. Messaging drafts (local compose/review/handoff only)
// ===========================================================================
describe('messaging drafts (local only, issue #43 §C)', () => {
  let exec: SqliteExecutor;
  let store: SqlMessagingDraftStore;

  beforeAll(async () => {
    exec = new SqliteExecutor(join(DIR, 'msg.db'));
    await applyMigrations(exec);
    store = new SqlMessagingDraftStore(exec);
  });

  it('create + list round-trip; owner-scoped', async () => {
    const d = await store.create(
      { tenantId: 't1', userId: 'u1', recipientHint: 'Jane Doe — hiring manager', body: 'Hello Jane, ...' },
      '2026-11-29T00:00:00.000Z',
    );
    const mine = await store.list('t1', 'u1');
    expect(mine.drafts).toHaveLength(1);
    expect(mine.drafts[0]?.recipientHint).toContain('Jane Doe');
    // cross-owner: empty list, not a leak:
    expect((await store.list('tX', 'uY')).drafts).toHaveLength(0);
    expect(await store.delete('tX', 'uY', d.id)).toBe(false);
    expect(await store.delete('t1', 'u1', d.id)).toBe(true);
  });

  it('draft lifecycle: get by id, versioned update, conflict on stale version', async () => {
    const d = await store.create(
      { tenantId: 'v1', userId: 'u1', recipientHint: 'Rec A', body: 'first' },
      '2026-11-29T01:00:00.000Z',
    );
    expect(d.version).toBe(1);

    // get: owner-scoped not-found for other users.
    await expect(store.get('v1', 'uX', d.id)).rejects.toMatchObject({ code: 'not-found' });
    const got = await store.get('v1', 'u1', d.id);
    expect(got.body).toBe('first');
    expect(got.version).toBe(1);

    // edit: version bumps, updated_at moves, body/hint replace.
    const edited = await store.update('v1', 'u1', d.id, { body: 'second' }, 1, '2026-11-29T02:00:00.000Z');
    expect(edited.version).toBe(2);
    expect(edited.body).toBe('second');
    expect(edited.recipientHint).toBe('Rec A');
    expect(edited.updatedAt).toBe('2026-11-29T02:00:00.000Z');
    expect(edited.createdAt).toBe('2026-11-29T01:00:00.000Z');

    // stale expectedVersion -> conflict (optimistic concurrency).
    await expect(
      store.update('v1', 'u1', d.id, { body: 'third' }, 1, '2026-11-29T03:00:00.000Z'),
    ).rejects.toMatchObject({ code: 'conflict' });
    // persisted state is the winning edit, not the rejected one:
    expect((await store.get('v1', 'u1', d.id)).body).toBe('second');
  });

  it('keyset pagination: cursor walks pages without skipping or duplicating', async () => {
    for (let i = 0; i < 5; i += 1) {
      await store.create(
        { tenantId: 'p1', userId: 'u1', recipientHint: `r${String(i)}`, body: `b${String(i)}` },
        new Date(Date.parse('2026-11-29T00:00:00.000Z') + i * 60_000).toISOString(),
      );
    }
    const seen: string[] = [];
    let cursor: string | null | undefined;
    let pages = 0;
    do {
      const page = await store.list('p1', 'u1', { limit: 2, cursor });
      seen.push(...page.drafts.map((d) => d.id));
      cursor = page.nextCursor ?? undefined;
      pages += 1;
    } while (cursor !== undefined && pages < 10);
    expect(pages).toBe(3); // 2 + 2 + 1
    expect(seen).toHaveLength(5);
    expect(new Set(seen).size).toBe(5); // no duplicates
    // newest first:
    expect(seen[0]).not.toBe(seen[4]);
    const bodiesInOrder = (await store.list('p1', 'u1', { limit: 5 })).drafts.map((d) => d.body);
    expect(bodiesInOrder[0]).toBe('b4');
    expect(bodiesInOrder[4]).toBe('b0');
  });

  it('input bounds enforced (empty/too-long recipient/body)', async () => {
    await expect(store.create({ tenantId: 't', userId: 'u', recipientHint: '   ', body: 'x' }, '2026-11-29T00:00:00.000Z')).rejects.toMatchObject({ code: 'invalid-input' });
    await expect(store.create({ tenantId: 't', userId: 'u', recipientHint: 'r', body: 'x'.repeat(3001) }, '2026-11-29T00:00:00.000Z')).rejects.toMatchObject({ code: 'invalid-input' });
  });

  it('restart durability: drafts survive a reopen of the same file', async () => {
    await store.create({ tenantId: 'rd', userId: 'ur', recipientHint: 'h', body: 'b' }, '2026-11-29T00:00:00.000Z');
    await exec.close();
    const e2 = new SqliteExecutor(join(DIR, 'msg.db'));
    const s2 = new SqlMessagingDraftStore(e2);
    expect((await s2.list('rd', 'ur')).drafts).toHaveLength(1);
    await e2.close();
  });
});

// ===========================================================================
// 3. Analytics: provenance, user-supplied vs calculated, isolation
// ===========================================================================
describe('analytics metrics (issue #43 §D)', () => {
  let exec: SqliteExecutor;
  let store: SqlAnalyticsStore;

  beforeAll(async () => {
    exec = new SqliteExecutor(join(DIR, 'metrics.db'));
    await applyMigrations(exec);
    store = new SqlAnalyticsStore(exec);
  });
  afterAll(async () => {
    await exec.close();
  });

  it('records user-supplied metrics WITH mandatory provenance', async () => {
    const m = await store.record(
      {
        tenantId: 't1', userId: 'u1', metricKey: 'impressions', value: 1234,
        recordedFor: 'urn:li:share:123', dataOrigin: 'user-supplied',
        provenance: { source: 'LinkedIn app (user-reported)', importedAt: '2026-11-29T00:00:00.000Z' },
      },
      '2026-11-29T00:00:00.000Z',
    );
    expect(m.dataOrigin).toBe('user-supplied');
    expect(m.provenance?.source).toBe('LinkedIn app (user-reported)');
    expect(m.provenance?.importedAt).toBe('2026-11-29T00:00:00.000Z');
  });

  it('user-supplied metrics WITHOUT provenance are refused (no silent origin)', async () => {
    await expect(store.record(
      { tenantId: 't1', userId: 'u1', metricKey: 'clicks', value: 5, recordedFor: 'x', dataOrigin: 'user-supplied' },
      '2026-11-29T00:00:00.000Z',
    )).rejects.toMatchObject({ code: 'invalid-input' });
  });

  it('calculated origin is storable but distinct from actual/user-supplied rows', async () => {
    const m = await store.record(
      { tenantId: 't1', userId: 'u1', metricKey: 'impressions.total', value: 1234, recordedFor: 'profile', dataOrigin: 'calculated' },
      '2026-11-29T00:00:00.000Z',
    );
    expect(m.dataOrigin).toBe('calculated');
  });

  it('aggregates ONLY user-supplied rows and are labeled calculated by the tool layer', async () => {
    await store.record(
      { tenantId: 'tA', userId: 'uA', metricKey: 'views', value: 10, recordedFor: 'p1', dataOrigin: 'user-supplied',
        provenance: { source: 'user', importedAt: '2026-11-29T00:00:00.000Z' } },
      '2026-11-29T00:00:00.000Z',
    );
    await store.record(
      { tenantId: 'tA', userId: 'uA', metricKey: 'views', value: 32, recordedFor: 'p2', dataOrigin: 'user-supplied',
        provenance: { source: 'user', importedAt: '2026-11-29T00:00:00.000Z' } },
      '2026-11-29T00:00:00.000Z',
    );
    const agg = await store.aggregate('tA', 'uA', 'views');
    expect(agg.sum).toBe(42);
    expect(agg.count).toBe(2);
    // tenant isolation: another owner's aggregate is 0, never a leak:
    expect((await store.aggregate('tB', 'uB', 'views')).sum).toBe(0);
  });

  it('list is owner-scoped and key-filterable', async () => {
    const { metrics } = await store.list('t1', 'u1', { metricKey: 'impressions' });
    expect(metrics.every((m) => m.metricKey === 'impressions')).toBe(true);
    expect((await store.list('tX', 'uY')).metrics).toHaveLength(0);
  });

  it('period summary: current vs previous window with delta; validation and isolation', async () => {
    // Window under test: [Nov 1, Nov 8). Previous window: [Oct 25, Nov 1).
    // Current rows: 100 + 50 = 150 (2 rows). Previous rows: 30 + 70 = 100.
    for (const v of [100, 50]) {
      await store.record(
        { tenantId: 'tS', userId: 'uS', metricKey: 'impressions', value: v, recordedFor: 'p', dataOrigin: 'user-supplied',
          provenance: { source: 'user', importedAt: '2026-11-01T00:00:00.000Z' } },
        '2026-11-05T12:00:00.000Z',
      );
    }
    for (const v of [30, 70]) {
      await store.record(
        { tenantId: 'tS', userId: 'uS', metricKey: 'impressions', value: v, recordedFor: 'p', dataOrigin: 'user-supplied',
          provenance: { source: 'user', importedAt: '2026-10-25T00:00:00.000Z' } },
        '2026-10-28T12:00:00.000Z',
      );
    }
    const s = await store.summary('tS', 'uS', 'impressions', '2026-11-01T00:00:00.000Z', '2026-11-08T00:00:00.000Z');
    expect(s.current.sum).toBe(150);
    expect(s.current.count).toBe(2);
    expect(s.previous.sum).toBe(100);
    expect(s.previous.count).toBe(2);
    expect(s.delta).toBe(50);
    expect(s.previous.from).toBe('2026-10-25T00:00:00.000Z'); // equally-sized previous window

    // boundary: `to` is exclusive — an edge row at exactly `to` counts to the NEXT window, not this one.
    await store.record(
      { tenantId: 'tS', userId: 'uS', metricKey: 'impressions', value: 999, recordedFor: 'p', dataOrigin: 'user-supplied',
        provenance: { source: 'user', importedAt: '2026-11-08T00:00:00.000Z' } },
      '2026-11-08T00:00:00.000Z',
    );
    const s2 = await store.summary('tS', 'uS', 'impressions', '2026-11-01T00:00:00.000Z', '2026-11-08T00:00:00.000Z');
    expect(s2.current.sum).toBe(150); // 999 NOT included in current

    // tenant isolation: another owner's summary is zeroed, never a leak:
    const other = await store.summary('tX', 'uY', 'impressions', '2026-11-01T00:00:00.000Z', '2026-11-08T00:00:00.000Z');
    expect(other.current.sum).toBe(0);
    expect(other.previous.sum).toBe(0);

    // invalid periods rejected:
    await expect(store.summary('tS', 'uS', 'impressions', '2026-11-08T00:00:00.000Z', '2026-11-01T00:00:00.000Z'))
      .rejects.toMatchObject({ code: 'invalid-input' });
    await expect(store.summary('tS', 'uS', 'impressions', 'garbage', '2026-11-08T00:00:00.000Z'))
      .rejects.toMatchObject({ code: 'invalid-input' });
  });

  it('delete is owner-scoped; invalid keys/values rejected', async () => {
    const m = await store.record(
      { tenantId: 'tD', userId: 'uD', metricKey: 'saves', value: 3, recordedFor: 'x', dataOrigin: 'user-supplied',
        provenance: { source: 'user', importedAt: '2026-11-29T00:00:00.000Z' } },
      '2026-11-29T00:00:00.000Z',
    );
    expect(await store.delete('tX', 'uY', m.id)).toBe(false);
    expect(await store.delete('tD', 'uD', m.id)).toBe(true);
    await expect(store.record(
      { tenantId: 'tD', userId: 'uD', metricKey: 'BAD KEY!', value: 1, recordedFor: 'x', dataOrigin: 'calculated' },
      '2026-11-29T00:00:00.000Z',
    )).rejects.toMatchObject({ code: 'invalid-input' });
    await expect(store.record(
      { tenantId: 'tD', userId: 'uD', metricKey: 'ok', value: Number.POSITIVE_INFINITY, recordedFor: 'x', dataOrigin: 'calculated' },
      '2026-11-29T00:00:00.000Z',
    )).rejects.toMatchObject({ code: 'invalid-input' });
  });

  it('retention sweep: messaging drafts + metrics past the horizon are deleted; fresh rows survive (Run 2 closure #43)', async () => {
    // Reopen a dedicated DB so the sweeper acts on known rows only.
    const rtExec = new SqliteExecutor(join(DIR, 'retention.db'));
    await applyMigrations(rtExec);
    const msgStore = new SqlMessagingDraftStore(rtExec);
    const metricStore = new SqlAnalyticsStore(rtExec);
    const OLD = '2025-01-01T00:00:00.000Z';
    const RECENT = new Date(Date.now() - 60_000).toISOString();
    await msgStore.create({ tenantId: 'rt', userId: 'u1', recipientHint: 'old', body: 'x' }, OLD);
    await msgStore.create({ tenantId: 'rt', userId: 'u2', recipientHint: 'new', body: 'y' }, RECENT);
    await metricStore.record(
      { tenantId: 'rt', userId: 'u1', metricKey: 'views', value: 1, recordedFor: 'x', dataOrigin: 'user-supplied',
        provenance: { source: 'user', importedAt: OLD } },
      OLD,
    );
    await metricStore.record(
      { tenantId: 'rt', userId: 'u2', metricKey: 'views', value: 2, recordedFor: 'x', dataOrigin: 'user-supplied',
        provenance: { source: 'user', importedAt: RECENT } },
      RECENT,
    );
    const sweeper = new RetentionSweeper(rtExec, {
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
    // fresh rows survive:
    expect((await msgStore.list('rt', 'u2')).drafts.length).toBe(1);
    expect((await metricStore.list('rt', 'u2')).metrics.length).toBe(1);
    await rtExec.close();
  });

});

// Analytics restart durability (Run 2 closure rework): its own file +
// executor + teardown — no shared mutable executor, no 'closed' flag,
// no ordering coupling with the suite above.
describe('analytics restart durability (isolated file)', () => {
  it('batch import is atomic, owner-scoped and records shared provenance for every imported row', async () => {
    const e = new SqliteExecutor(join(DIR, 'metrics-batch-import.db'));
    await applyMigrations(e);
    const s = new SqlAnalyticsStore(e);
    const importedAt = '2026-12-03T00:00:00.000Z';
    const rows = await s.recordBatch([
      { tenantId: 'batch-tenant', userId: 'batch-user', metricKey: 'impressions', value: 120, recordedFor: 'urn:li:share:1', dataOrigin: 'user-supplied', provenance: { source: 'LinkedIn analytics export', sourceUrl: 'https://example.com/export.csv', importedAt } },
      { tenantId: 'batch-tenant', userId: 'batch-user', metricKey: 'clicks', value: 8, recordedFor: 'urn:li:share:1', dataOrigin: 'user-supplied', provenance: { source: 'LinkedIn analytics export', sourceUrl: 'https://example.com/export.csv', importedAt } },
    ], importedAt);
    expect(rows).toHaveLength(2);
    expect(rows.every(row => row.dataOrigin === 'user-supplied' && row.provenance?.source === 'LinkedIn analytics export')).toBe(true);
    expect((await s.list('other-tenant', 'batch-user')).metrics).toHaveLength(0);
    await expect(s.recordBatch([
      { tenantId: 'batch-tenant', userId: 'batch-user', metricKey: 'valid', value: 1, recordedFor: 'post', dataOrigin: 'user-supplied', provenance: { source: 'import', importedAt } },
      { tenantId: 'batch-tenant', userId: 'batch-user', metricKey: 'INVALID KEY', value: 2, recordedFor: 'post', dataOrigin: 'user-supplied', provenance: { source: 'import', importedAt } },
    ], importedAt)).rejects.toMatchObject({ code: 'invalid-input' });
    expect((await s.list('batch-tenant', 'batch-user')).metrics).toHaveLength(2);
    await e.close();
  });

  it('metrics survive a close/reopen of the same database file', async () => {
    // Scoped fully inside the test: open, write, CLOSE (the restart),
    // reopen, read, close. afterAll has nothing to double-close —
    // that was the brittle pattern this closure removed.
    const e1 = new SqliteExecutor(join(DIR, 'metrics-restart.db'));
    await applyMigrations(e1);
    const s1 = new SqlAnalyticsStore(e1);
    await s1.record(
      { tenantId: 'tR', userId: 'uR', metricKey: 'views', value: 7, recordedFor: 'x', dataOrigin: 'user-supplied',
        provenance: { source: 'user', importedAt: '2026-11-29T00:00:00.000Z' } },
      '2026-11-29T00:00:00.000Z',
    );
    await e1.close();
    const e2 = new SqliteExecutor(join(DIR, 'metrics-restart.db'));
    const s2 = new SqlAnalyticsStore(e2);
    expect((await s2.list('tR', 'uR')).metrics).toHaveLength(1);
    await e2.close();
  });
});

// Final cleanup: remove the temp tree once every suite above finished.
// (vitest runs describes sequentially in one file.)
afterAll(async () => {
  await Promise.resolve();
  rmSync(DIR, { recursive: true, force: true });
});
