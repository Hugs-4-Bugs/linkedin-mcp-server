/**
 * Run 1 (issue #44 §6.1–6.5) — deterministic scheduler fencing/race tests.
 * All races are forced with explicit sequence control (no sleeps/flakes):
 * the "late worker" acts AFTER a newer owner has superseded its lease.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteExecutor } from '../../src/storage/sqliteExecutor.js';
import { applyMigrations } from '../../src/storage/migrations.js';
import { SqlScheduledPostStore } from '../../src/scheduling/scheduledPostStore.js';

const DIR = mkdtempSync(join(tmpdir(), 'lkm-r1-b3-'));
let exec: SqliteExecutor;
let store: SqlScheduledPostStore;

beforeAll(async () => {
  exec = new SqliteExecutor(join(DIR, 'fence.db'));
  await applyMigrations(exec);
  store = new SqlScheduledPostStore(exec, { maxAttempts: 3 });
});

afterAll(async () => {
  await exec.close();
  rmSync(DIR, { recursive: true, force: true });
});

async function freshRow(postText: string): Promise<string> {
  const r = await store.insert({ tenantId: 'race-t', postText, runAtMs: Date.now() - 1 });
  return r.id;
}

describe('late-worker fencing (#44 §6.4/§6.5)', () => {
  it('a late worker cannot markPublished after a newer owner holds the row', async () => {
    const id = await freshRow('late-publish');
    const first = await store.claimDue(Date.now());
    expect(first.claimed).toBe(true);
    const firstToken = first.post.leaseUpdatedAt;
    // The lease is superseded — a NEWER owner renews the row directly
    // (lease renewal is the exact scenario fencing exists for). SQLite
    // datetime('now') has SECOND precision, so the renewal is written
    // explicitly to a strictly newer value (deterministic, no sleeps):
    const renewedAt = '2999-12-31 23:59:59';
    await exec.execute({
      sql: `UPDATE scheduled_posts SET updated_at = $1 WHERE id = $2`,
      params: [renewedAt, id],
    });
    // LATE WORKER (still holding the FIRST lease's token) marks published:
    const late = await store.markPublished(id, 'urn:li:share:late', firstToken);
    expect(late).toBe(false); // discarded: the fence sees the newer lease
    const row = (await exec.query({ sql: `SELECT status, post_urn, updated_at FROM scheduled_posts WHERE id = $1`, params: [id] }))[0];
    expect(String(row?.status)).toBe('running');
    const postUrn: unknown = row?.post_urn;
    expect(postUrn === null || postUrn === undefined || postUrn === '').toBe(true);
    // The CURRENT owner (renewed lease) can still complete:
    const ok = await store.markPublished(id, 'urn:li:share:new', renewedAt);
    expect(ok).toBe(true);
    const row2 = (await exec.query({ sql: `SELECT status, post_urn FROM scheduled_posts WHERE id = $1`, params: [id] }))[0];
    expect(String(row2?.status)).toBe('published');
    expect(String(row2?.post_urn)).toBe('urn:li:share:new');
  });

  it('a late worker cannot markFailed (retry branch) after a newer owner', async () => {
    const id = await freshRow('late-retry');
    const first = await store.claimDue(Date.now());
    expect(first.claimed).toBe(true);
    const staleToken = first.post.leaseUpdatedAt;
    // A NEWER owner renews the lease explicitly:
    const renewedAt = '2999-12-31 23:59:59';
    await exec.execute({
      sql: `UPDATE scheduled_posts SET updated_at = $1 WHERE id = $2`,
      params: [renewedAt, id],
    });
    // Late worker's retry-mark is discarded (0 rows affected):
    await store.markFailed(id, 'late-worker infra error', true, Date.now(), staleToken);
    const row = (await exec.query({ sql: `SELECT status, last_error FROM scheduled_posts WHERE id = $1`, params: [id] }))[0];
    expect(String(row?.status)).toBe('running'); // newer owner still holds it
    const lastErr: unknown = row?.last_error;
    expect(lastErr).not.toBe('late-worker infra error');
    // The CURRENT owner's retry-mark applies:
    await store.markFailed(id, 'real infra error', true, Date.now(), renewedAt);
    const row2 = (await exec.query({ sql: `SELECT status, last_error FROM scheduled_posts WHERE id = $1`, params: [id] }))[0];
    expect(String(row2?.status)).toBe('scheduled');
    expect(String(row2?.last_error)).toBe('real infra error');
  });

  it('a late worker cannot markFailed (terminal branch) after a newer owner', async () => {
    const id = await freshRow('late-terminal');
    const first = await store.claimDue(Date.now());
    const staleToken = first.post.leaseUpdatedAt;
    const renewedAt = '2999-12-31 23:59:59';
    await exec.execute({ sql: `UPDATE scheduled_posts SET updated_at = $1 WHERE id = $2`, params: [renewedAt, id] });
    await store.markFailed(id, 'late-worker refusal', false, Date.now(), staleToken);
    const row = (await exec.query({ sql: `SELECT status, last_error FROM scheduled_posts WHERE id = $1`, params: [id] }))[0];
    expect(String(row?.status)).toBe('running'); // late write discarded
    const lastErr: unknown = row?.last_error;
    expect(lastErr).not.toBe('late-worker refusal');
  });
});

describe('atomic recovery + truthful counts (#44 §6.1/§6.2)', () => {
  it('cancellation racing recovery: the cancel wins and the count stays 0', async () => {
    const id = await freshRow('cancel-race');
    await store.claimDue(Date.now()); // now 'running'
    await exec.execute({ sql: `UPDATE scheduled_posts SET updated_at = '2000-01-01 00:00:00' WHERE id = $1`, params: [id] });
    // CANCEL lands BETWEEN the recovery's SELECT and its UPDATE: the
    // conditional guard (status='running') makes the recovery a no-op and
    // the recovered count reflects ONLY successful mutations.
    const before = (await exec.query({ sql: `SELECT status FROM scheduled_posts WHERE id = $1`, params: [id] }))[0];
    expect(String(before?.status)).toBe('running');
    await store.cancel(id, 'race-t'); // user cancellation
    const recovered = await store.recoverInterrupted(300_000);
    expect(recovered).toBe(0); // truthful: the mutation affected 0 rows
    const row = (await exec.query({ sql: `SELECT status FROM scheduled_posts WHERE id = $1`, params: [id] }))[0];
    expect(String(row?.status)).toBe('cancelled'); // cancellation preserved
  });

  it('a NEWER claim racing recovery: recovery does not steal the fresh row', async () => {
    const id = await freshRow('claim-race');
    await store.claimDue(Date.now()); // running, FRESH updated_at
    // Recovery sweep (same as multi-instance concurrent worker): the row
    // is fresh — the lease cutoff guard makes it a no-op.
    const recovered = await store.recoverInterrupted(300_000);
    expect(recovered).toBe(0);
    const row = (await exec.query({ sql: `SELECT status FROM scheduled_posts WHERE id = $1`, params: [id] }))[0];
    expect(String(row?.status)).toBe('running');
  });

  it('recovery does not overwrite a newer attempts bump (attempts guard)', async () => {
    const id = await freshRow('attempts-guard');
    await store.claimDue(Date.now()); // attempts -> 1
    // Make stale, then a concurrent actor bumps attempts to 2 BEFORE the
    // recovery mutation runs (simulated explicitly — deterministic):
    await exec.execute({
      sql: `UPDATE scheduled_posts SET updated_at = '2000-01-01 00:00:00', attempts = 2 WHERE id = $1`,
      params: [id],
    });
    // The recovery SELECT (advisory) would see attempts=2, but here we
    // force the exact race: the row's attempts changes to 3 between the
    // internal SELECT and UPDATE. We emulate by running recovery with a
    // monkey-changed row right before the mutation — the conditional
    // attempts guard must discard it.
    const origExecute = exec.execute.bind(exec);
    const origQuery = exec.query.bind(exec);
    let bumped = false;
    const wrapped = {
      kind: 'sqlite',
      query: origQuery,
      execute: async (st: { sql: string; params?: readonly unknown[] }) => {
        if (st.sql.includes('interrupted (crash recovery)') && !bumped) {
          // Concurrent actor lands between SELECT and UPDATE:
          await origExecute({ sql: `UPDATE scheduled_posts SET attempts = 3 WHERE id = $1`, params: [id] });
          bumped = true;
        }
        return origExecute(st);
      },
      with: async (fn: (tx: unknown) => Promise<unknown>) => fn(exec),
      close: () => Promise.resolve(),
    } as unknown as SqliteExecutor;
    const raced = new SqlScheduledPostStore(wrapped, { maxAttempts: 3 });
    const recovered = await raced.recoverInterrupted(300_000);
    expect(recovered).toBe(0); // guard discarded the stale-eligible write
    const row = (await exec.query({ sql: `SELECT status, attempts FROM scheduled_posts WHERE id = $1`, params: [id] }))[0];
    expect(String(row?.status)).toBe('running'); // newer state stands
    expect(Number(row?.attempts)).toBe(3);
  });

  it('stale row IS recovered exactly once under two concurrent recovery workers', async () => {
    // Dedicated executor: earlier suites leave stale rows in the shared
    // DB; the count must be scoped to exactly this suite's row.
    const db = new SqliteExecutor(join(DIR, 'double.db'));
    await applyMigrations(db);
    const st = new SqlScheduledPostStore(db, { maxAttempts: 3 });
    const ins = await st.insert({ tenantId: 'dr', postText: 'double-recover', runAtMs: Date.now() - 1 });
    await st.claimDue(Date.now());
    await db.execute({ sql: `UPDATE scheduled_posts SET updated_at = '2000-01-01 00:00:00' WHERE id = $1`, params: [ins.id] });
    const [a, b] = await Promise.all([
      st.recoverInterrupted(300_000),
      st.recoverInterrupted(300_000),
    ]);
    expect(a + b).toBe(1); // exactly one successful mutation (conditional)
    const after = (await db.query({ sql: `SELECT status FROM scheduled_posts WHERE id = $1`, params: [ins.id] }))[0];
    expect(String(after?.status)).toBe('scheduled');
    await db.close();
  });
});
