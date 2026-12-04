/**
 * Run 1 acceptance (issue #44 P0 §2.1–§2.4) — STRONG lease fencing via
 * monotonically increasing lease_generation. Deterministic: no sleeps on
 * the critical paths; same-second supersession is forced EXPLICITLY
 * (the exact weakness of the previous timestamp token).
 *
 * Sections:
 *  A. SQLite — generation semantics, same-second supersession, late
 *     worker mutation/publication, cancellation races, pre-flight fence,
 *     recovery accounting, restart, two instances.
 *  B. Real embedded PostgreSQL — the same semantics on PG (microsecond
 *     timestamps, row-level locking): claim/late/cancel/recovery.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteExecutor } from '../../src/storage/sqliteExecutor.js';
import { PostgresExecutor } from '../../src/storage/postgresExecutor.js';
import { applyMigrations } from '../../src/storage/migrations.js';
import { SqlScheduledPostStore } from '../../src/scheduling/scheduledPostStore.js';
import { PostScheduler, type PublishOutcome } from '../../src/scheduling/postScheduler.js';

/** Narrow a claim's generation (fail-loudly if the shape changed). */
function genOf(c: { claimed: boolean; post?: { leaseGeneration?: number } }): number {
  const g = c.post?.leaseGeneration;
  if (typeof g !== 'number') throw new Error('claim carried no generation');
  return g;
}

// ===========================================================================
// A. SQLite
// ===========================================================================
const DIR = mkdtempSync(join(tmpdir(), 'lkm-p0-'));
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

async function fresh(text: string): Promise<string> {
  const r = await store.insert({ tenantId: 'p0t', postText: text, runAtMs: Date.now() - 1 });
  return r.id;
}

describe('generation semantics (§2.1)', () => {
  it('rejects worker mutations when the lease generation is omitted', async () => {
    const id = await fresh('missing-fence');
    const claim = await store.claimDue(Date.now());
    expect(claim.claimed).toBe(true);
    expect(await store.markPublished(id, 'urn:li:share:unfenced')).toBe(false);
    await store.markFailed(id, 'unfenced failure', false, Date.now());
    const row = (await exec.query({
      sql: 'SELECT status, post_urn, last_error FROM scheduled_posts WHERE id = $1',
      params: [id],
    }))[0];
    expect(row?.status).toBe('running');
    expect(row?.post_urn).toBeNull();
    expect(row?.last_error).toBeNull();
  });

  it('every claim establishes a DISTINCT fencing generation', async () => {
    const id = await fresh('distinct-gens');
    const g1 = await store.claimDue(Date.now());
    // supersede: cancel bumps the generation; the next claim bumps again.
    await store.cancel(id, 'p0t');
    await exec.execute({ sql: `UPDATE scheduled_posts SET run_at = '2000-01-01 00:00:00', status = 'scheduled' WHERE id = $1`, params: [id] });
    const g2 = await store.claimDue(Date.now());
    expect(g1.post?.leaseGeneration).toBeGreaterThan(0);
    expect(g2.post?.leaseGeneration).toBeGreaterThan(genOf(g1));
    expect(g2.post?.leaseGeneration).not.toBe(g1.post?.leaseGeneration);
  });

  it('SAME-SECOND supersession: two claims in one clock second still get distinct authority', async () => {
    // This is the EXACT scenario the timestamp token failed: SQLite's
    // datetime('now') has second precision, so both claims below write
    // the SAME updated_at. The generations MUST still differ, and the
    // older worker's write MUST be discarded.
    const id = await fresh('same-second');
    const first = await store.claimDue(Date.now());
    expect(first.claimed).toBe(true);
    const staleGen = genOf(first);
    // Simulate lease expiry (crash) + re-claim, all within the same
    // wall-clock second: backdate updated_at ONLY (as time passes), then
    // a recovery+claim path that bumps the generation.
    await exec.execute({ sql: `UPDATE scheduled_posts SET updated_at = '2000-01-01 00:00:00' WHERE id = $1`, params: [id] });
    await store.recoverInterrupted(300_000); // bumps generation, reschedules
    await exec.execute({ sql: `UPDATE scheduled_posts SET run_at = '2000-01-01 00:00:00' WHERE id = $1`, params: [id] });
    const second = await store.claimDue(Date.now());
    expect(second.claimed).toBe(true);
    const newGen = genOf(second);
    expect(newGen).toBeGreaterThan(staleGen);
    expect(await store.beginPublication(id, newGen)).toBe(true);
    // The STALE worker (staleGen) tries to mutate — discarded:
    const latePub = await store.markPublished(id, 'urn:li:share:stale', staleGen);
    expect(latePub).toBe(false);
    // The CURRENT worker (newGen) succeeds:
    const ok = await store.markPublished(id, 'urn:li:share:new', newGen);
    expect(ok).toBe(true);
    const row = (await exec.query({ sql: `SELECT status, post_urn FROM scheduled_posts WHERE id = $1`, params: [id] }))[0];
    expect(row?.status).toBe('published');
    expect(String(row?.post_urn)).toBe('urn:li:share:new');
  });

  it('isLeaseHeld: pre-flight fence detects supersession instantly', async () => {
    const id = await fresh('preflight');
    const c = await store.claimDue(Date.now());
    const gen = genOf(c);
    expect(await store.isLeaseHeld(id, gen)).toBe(true);
    expect(await store.isLeaseHeld(id, gen + 1)).toBe(false);
    // cancel invalidates authority (§2.1 requirement):
    await store.cancel(id, 'p0t');
    expect(await store.isLeaseHeld(id, gen)).toBe(false);
  });

  it('publication boundary and cancellation race are serialized', async () => {
    const id = await fresh('publishing-cancel-race');
    const claim = await store.claimDue(Date.now());
    const gen = genOf(claim);
    expect(await store.beginPublication(id, gen)).toBe(true);
    // Once publication starts, cancel must not report success or revoke
    // the worker while the external provider request may be in flight.
    expect(await store.cancel(id, 'p0t')).toBe(false);
    expect(await store.markPublished(id, 'urn:li:share:boundary', gen)).toBe(true);
    const row = (await exec.query({ sql: 'SELECT status, post_urn FROM scheduled_posts WHERE id = $1', params: [id] }))[0];
    expect(row?.status).toBe('published');
    expect(row?.post_urn).toBe('urn:li:share:boundary');
  });

  it('crash after publication boundary becomes ambiguous and is never retried', async () => {
    const id = await fresh('publishing-crash');
    const claim = await store.claimDue(Date.now());
    const gen = genOf(claim);
    expect(await store.beginPublication(id, gen)).toBe(true);
    await exec.execute({ sql: "UPDATE scheduled_posts SET updated_at = '2000-01-01 00:00:00' WHERE id = $1", params: [id] });
    expect(await store.recoverInterrupted(300_000)).toBe(1);
    const row = (await exec.query({ sql: 'SELECT status, last_error, lease_generation FROM scheduled_posts WHERE id = $1', params: [id] }))[0];
    expect(row?.status).toBe('ambiguous');
    expect(String(row?.last_error)).toContain('outcome unknown');
    expect(Number(row?.lease_generation)).toBeGreaterThan(gen);
    expect((await store.claimDue(Date.now())).claimed).toBe(false);
  });

  it('records an ambiguous provider outcome as terminal without requeue', async () => {
    const id = await fresh('provider-ambiguous');
    const claim = await store.claimDue(Date.now());
    const gen = genOf(claim);
    expect(await store.beginPublication(id, gen)).toBe(true);
    expect(await store.markAmbiguous(id, 'provider timeout; outcome unknown', gen)).toBe(true);
    const row = (await exec.query({ sql: 'SELECT status, last_error FROM scheduled_posts WHERE id = $1', params: [id] }))[0];
    expect(row?.status).toBe('ambiguous');
    expect(String(row?.last_error)).toContain('outcome unknown');
    expect((await store.claimDue(Date.now())).claimed).toBe(false);
  });
});

describe('late-worker mutations (§2.2)', () => {
  it('late worker cannot markPublished after a NEWER claim superseded it (retry path)', async () => {
    const id = await fresh('late-pub');
    const first = await store.claimDue(Date.now());
    const staleGen = genOf(first);
    expect(await store.beginPublication(id, staleGen)).toBe(true);
    // worker 1 fails retryable -> row back to 'scheduled' (gen bumped)
    await store.markFailed(id, 'net err', true, Date.now(), staleGen);
    // a NEW worker claims the retry:
    await exec.execute({ sql: `UPDATE scheduled_posts SET run_at = '2000-01-01 00:00:00' WHERE id = $1`, params: [id] });
    const second = await store.claimDue(Date.now());
    expect(second.claimed).toBe(true);
    const cur = genOf(second);
    expect(await store.beginPublication(id, cur)).toBe(true);
    // LATE worker 1 (crashed mid-flight, came back) tries to publish-mark:
    const late = await store.markPublished(id, 'urn:li:share:late', staleGen);
    expect(late).toBe(false);
    // current owner finishes:
    expect(await store.markPublished(id, 'urn:li:share:cur', cur)).toBe(true);
  });

  it('late worker cannot markFailed (either branch) after a newer claim', async () => {
    const id = await fresh('late-fail');
    const first = await store.claimDue(Date.now());
    const staleGen = genOf(first);
    expect(await store.beginPublication(id, staleGen)).toBe(true);
    await store.markFailed(id, 'boom', true, Date.now(), staleGen); // reschedules
    await exec.execute({ sql: `UPDATE scheduled_posts SET run_at = '2000-01-01 00:00:00' WHERE id = $1`, params: [id] });
    const second = await store.claimDue(Date.now());
    const currentGen = genOf(second);
    expect(await store.beginPublication(id, currentGen)).toBe(true);
    // late stale worker retries a failure mark (retry branch):
    await store.markFailed(id, 'late-worker err', true, Date.now(), staleGen);
    let row = (await exec.query({ sql: `SELECT status, last_error FROM scheduled_posts WHERE id = $1`, params: [id] }))[0];
    expect(String(row?.status)).toBe('publishing'); // newer owner unaffected
    const lastErr: unknown = row?.last_error;
    expect(lastErr).not.toBe('late-worker err');
    // and the terminal branch:
    await store.markFailed(id, 'late-worker refusal', false, Date.now(), staleGen);
    row = (await exec.query({ sql: `SELECT status FROM scheduled_posts WHERE id = $1`, params: [id] }))[0];
    expect(String(row?.status)).toBe('publishing');
    // current owner's terminal mark applies:
    await store.markFailed(id, 'real refusal', false, Date.now(), currentGen);
    row = (await exec.query({ sql: `SELECT status, last_error FROM scheduled_posts WHERE id = $1`, params: [id] }))[0];
    expect(String(row?.status)).toBe('failed');
    expect(String(row?.last_error)).toBe('real refusal');
  });
});

describe('cancellation races (§2.1/§2.4)', () => {
  it('cancel BEFORE the worker mutation: worker write discarded, cancelled state stands', async () => {
    const id = await fresh('cancel-before-mut');
    const c = await store.claimDue(Date.now());
    const gen = genOf(c);
    await store.cancel(id, 'p0t'); // bumps generation, invalidates authority
    expect(await store.beginPublication(id, gen)).toBe(false);
    expect(await store.markPublished(id, 'urn:li:x', gen)).toBe(false);
    const row = (await exec.query({ sql: `SELECT status, post_urn FROM scheduled_posts WHERE id = $1`, params: [id] }))[0];
    expect(String(row?.status)).toBe('cancelled');
    const postUrn: unknown = row?.post_urn;
    expect(postUrn === null || postUrn === undefined || postUrn === '').toBe(true);
  });

  it('pre-flight fence skips the provider call when cancel lands before publication (§2.2)', async () => {
    const id = await fresh('cancel-before-pub');
    const c = await store.claimDue(Date.now());
    const gen = genOf(c);
    await store.cancel(id, 'p0t');
    // This is exactly what executeOne does BEFORE invoking the executor:
    const held = await store.beginPublication(id, gen);
    expect(held).toBe(false); // -> scheduler skips the LinkedIn call
    // The doc'd limit: if the cancel had landed DURING the provider call,
    // the DB guards still keep STATE correct (verified above).
  });

  it('recovery never resurrects cancelled or completed jobs', async () => {
    const id = await fresh('no-resurrect');
    await store.cancel(id, 'p0t');
    const r1 = await store.recoverInterrupted(300_000);
    expect(r1).toBe(0);
    const row = (await exec.query({ sql: `SELECT status FROM scheduled_posts WHERE id = $1`, params: [id] }))[0];
    expect(String(row?.status)).toBe('cancelled');
  });
});

describe('recovery accounting + multi-instance (§2.3/§2.4)', () => {
  it('two concurrent recovery workers: exactly one mutation counted (truthful accounting)', async () => {
    const db = new SqliteExecutor(join(DIR, 'two.db'));
    await applyMigrations(db);
    const st = new SqlScheduledPostStore(db, { maxAttempts: 3 });
    const ins = await st.insert({ tenantId: 'mi', postText: 'r', runAtMs: Date.now() - 1 });
    await st.claimDue(Date.now());
    await db.execute({ sql: `UPDATE scheduled_posts SET updated_at = '2000-01-01 00:00:00' WHERE id = $1`, params: [ins.id] });
    const [a, b] = await Promise.all([st.recoverInterrupted(300_000), st.recoverInterrupted(300_000)]);
    expect(a + b).toBe(1);
    await db.close();
  });

  it('two scheduler instances competing for the same job: exactly one claims', async () => {
    const db = new SqliteExecutor(join(DIR, 'compete.db'));
    await applyMigrations(db);
    const st = new SqlScheduledPostStore(db, { maxAttempts: 3 });
    await st.insert({ tenantId: 'mi2', postText: 'c', runAtMs: Date.now() - 1 });
    const results = await Promise.allSettled([st.claimDue(Date.now()), st.claimDue(Date.now()), st.claimDue(Date.now())]);
    const claims = results.filter((r) => r.status === 'fulfilled' && r.value.claimed);
    expect(claims.length).toBe(1);
    await db.close();
  });

  it('failed conditional update (stale generation) counts as NOT recovered', async () => {
    const id = await fresh('cond-fail');
    const c = await store.claimDue(Date.now());
    const gen = genOf(c);
    await exec.execute({ sql: `UPDATE scheduled_posts SET updated_at = '2000-01-01 00:00:00' WHERE id = $1`, params: [id] });
    // A stale-generation "recovery-like" conditional update fails ->
    // 0 rows -> not counted:
    const affected = await exec.execute({
      sql: `UPDATE scheduled_posts SET status = 'scheduled' WHERE id = $1 AND status = 'running' AND lease_generation = $2`,
      params: [id, gen + 99],
    });
    expect(affected).toBe(0);
    const row = (await exec.query({ sql: `SELECT status FROM scheduled_posts WHERE id = $1`, params: [id] }))[0];
    expect(String(row?.status)).toBe('running');
  });

  it('restart recovery: crashed running row recovered with generation bump; old worker dead', async () => {
    const db1 = new SqliteExecutor(join(DIR, 'restart.db'));
    await applyMigrations(db1);
    const st1 = new SqlScheduledPostStore(db1, { maxAttempts: 3 });
    const ins = await st1.insert({ tenantId: 'rs', postText: 'x', runAtMs: Date.now() - 1 });
    const c = await st1.claimDue(Date.now());
    const oldGen = genOf(c);
    await db1.close(); // "crash"
    // restart on the same file:
    const db2 = new SqliteExecutor(join(DIR, 'restart.db'));
    const st2 = new SqlScheduledPostStore(db2, { maxAttempts: 3 });
    await db2.execute({ sql: `UPDATE scheduled_posts SET updated_at = '2000-01-01 00:00:00' WHERE id = $1`, params: [ins.id] });
    const recovered = await st2.recoverInterrupted(300_000);
    expect(recovered).toBe(1);
    const row = (await db2.query({ sql: `SELECT status, lease_generation FROM scheduled_posts WHERE id = $1`, params: [ins.id] }))[0];
    expect(String(row?.status)).toBe('scheduled');
    expect(Number(row?.lease_generation)).toBeGreaterThan(oldGen); // bumped: old worker dead
    // the pre-crash worker's write is fenced out:
    const late = await st2.markPublished(ins.id, 'urn:li:ghost', oldGen);
    expect(late).toBe(false);
    await db2.close();
  });
});

// ===========================================================================
// B. Real embedded PostgreSQL
// ===========================================================================
const describePG = process.env.SKIP_PG === '1' ? describe.skip : describe;
const PG_PORT = 5441 + (process.env.VITEST_POOL_ID ? Number(process.env.VITEST_POOL_ID) : 0);
const PG_DIR = mkdtempSync(join(tmpdir(), 'lkm-p0-pg-'));
let pg: InstanceType<typeof import('embedded-postgres').default> | undefined;
let pgExec: PostgresExecutor | undefined;

describePG('lease generations on real PostgreSQL (§2.1–§2.3)', () => {
  let st: SqlScheduledPostStore;

  beforeAll(async () => {
    const { default: EmbeddedPostgres } = await import('embedded-postgres');
    pg = new EmbeddedPostgres({
      databaseDir: join(PG_DIR, 'db'),
      user: 'lkm', password: 'pg-test-fixture-pw', port: PG_PORT, persistent: true,
    });
    await pg.initialise();
    await pg.start();
    await pg.createDatabase('lkm_p0');
    pgExec = new PostgresExecutor({ url: `postgres://lkm:pg-test-fixture-pw@127.0.0.1:${String(PG_PORT)}/lkm_p0`, max: 4 });
    await applyMigrations(pgExec);
    st = new SqlScheduledPostStore(pgExec, { maxAttempts: 3 });
  }, 120_000);

  afterAll(async () => {
    await pgExec?.close().catch(() => undefined);
    await pg?.stop().catch(() => undefined);
    rmSync(PG_DIR, { recursive: true, force: true });
  });

  it('claim mints distinct generations; late worker fenced on PG', async () => {
    const ins = await st.insert({ tenantId: 'pgt', postText: 'pg', runAtMs: Date.now() - 1000 });
    const first = await st.claimDue(Date.now());
    expect(first.claimed).toBe(true);
    const gen1 = genOf(first);
    expect(await st.isLeaseHeld(ins.id, gen1)).toBe(true);
    // cancel invalidates:
    await st.cancel(ins.id, 'pgt');
    expect(await st.isLeaseHeld(ins.id, gen1)).toBe(false);
    expect(await st.beginPublication(ins.id, gen1)).toBe(false);
    expect(await st.markPublished(ins.id, 'urn:li:pg-late', gen1)).toBe(false);
    // re-schedule + new claim gets a HIGHER generation:
    await pgExec?.execute({ sql: `UPDATE scheduled_posts SET run_at = now() - interval '1 hour', status = 'scheduled' WHERE id = $1`, params: [ins.id] });
    const second = await st.claimDue(Date.now());
    expect(second.claimed).toBe(true);
    expect(genOf(second)).toBeGreaterThan(gen1);
    expect(await st.beginPublication(ins.id, genOf(second))).toBe(true);
    expect(await st.markPublished(ins.id, 'urn:li:pg-new', genOf(second))).toBe(true);
    const rows = await st.list('pgt'); // typed store read (no raw pgExec narrowing needed)
    const row = rows.find((x) => x.id === ins.id);
    expect(row).toBeDefined();
    expect(row?.status).toBe('published');
    expect(row?.postUrn).toBe('urn:li:pg-new');
  });

  it('atomic conditional recovery with truthful counts on PG', async () => {
    const ins = await st.insert({ tenantId: 'pgt', postText: 'r', runAtMs: Date.now() - 1000 });
    const c = await st.claimDue(Date.now());
    expect(c.claimed).toBe(true);
    // make stale:
    await pgExec?.execute({ sql: `UPDATE scheduled_posts SET updated_at = now() - interval '10 minutes' WHERE id = $1`, params: [ins.id] });
    const [a, b] = await Promise.all([st.recoverInterrupted(300_000), st.recoverInterrupted(300_000)]);
    expect(a + b).toBe(1);
    const rows2 = await st.list('pgt');
    const row2 = rows2.find((x) => x.id === ins.id);
    expect(row2?.status).toBe('scheduled');
  });

  it('PostgreSQL recovery marks interrupted publication ambiguous, not scheduled', async () => {
    const ins = await st.insert({ tenantId: 'pgt-ambiguous', postText: 'publish-may-have-landed', runAtMs: Date.now() - 1000 });
    const claim = await st.claimDue(Date.now(), 'pgt-ambiguous');
    expect(claim.claimed).toBe(true);
    const generation = genOf(claim);
    expect(await st.beginPublication(ins.id, generation)).toBe(true);
    await pgExec?.execute({ sql: `UPDATE scheduled_posts SET updated_at = now() - interval '10 minutes' WHERE id = $1`, params: [ins.id] });
    expect(await st.recoverInterrupted(300_000)).toBeGreaterThanOrEqual(1);
    const row = (await st.list('pgt-ambiguous')).find((x) => x.id === ins.id);
    expect(row?.status).toBe('ambiguous');
    expect(row?.lastError).toContain('outcome unknown');
    expect((await st.claimDue(Date.now(), 'pgt-ambiguous')).claimed).toBe(false);
  });

  it('a live PG scheduler instance periodically recovers stale work without restart', async () => {
    const database = pgExec;
    if (database === undefined) throw new Error('PostgreSQL fixture was not initialized.');
    await database.execute({ sql: 'DELETE FROM scheduled_posts', params: [] });
    let clock = Date.now();
    let executions = 0;
    const scheduler = new PostScheduler({ exec: database }, {
      pollMs: 1000,
      maxAttempts: 3,
      now: () => clock,
      recoveryIntervalMs: 30_000,
      executor: (): Promise<PublishOutcome> => {
        executions += 1;
        return Promise.resolve({ published: false, error: 'controlled PG refusal' });
      },
    });
    try {
      // Boot recovery completes before the simulated worker crash.
      await scheduler.recover();
      const ins = await st.insert({
        tenantId: 'pgt-periodic-recovery',
        postText: 'stale before publication',
        runAtMs: clock - 1000,
      });
      const abandoned = await st.claimDue(clock, 'pgt-periodic-recovery');
      expect(abandoned.claimed).toBe(true);
      await database.execute({
        sql: "UPDATE scheduled_posts SET updated_at = now() - interval '10 minutes' WHERE id = $1",
        params: [ins.id],
      });
      clock += 31_000;
      expect(await scheduler.drain()).toBe(1);
      expect(executions).toBe(1);
      const row = (await st.list('pgt-periodic-recovery')).find((x) => x.id === ins.id);
      expect(row?.status).toBe('failed');
      expect(row?.attempts).toBe(2);
      expect(row?.lastError).toBe('controlled PG refusal');
    } finally {
      await scheduler.stop();
    }
  });

  it('two PG scheduler instances: exactly one claim wins', async () => {
    const tenantId = 'pgt-concurrent-claim';
    const database = pgExec;
    if (database === undefined) {
      throw new Error('PostgreSQL fixture was not initialized.');
    }

    await st.insert({ tenantId, postText: 'c', runAtMs: Date.now() - 1000 });

    // Separate store instances share the PostgreSQL executor but compete
    // through independent pooled database operations.
    const secondStore = new SqlScheduledPostStore(database, { maxAttempts: 3 });
    const now = Date.now();
    const results = await Promise.allSettled([
      st.claimDue(now, tenantId),
      secondStore.claimDue(now, tenantId),
    ]);
    const claims = results.filter((r) => r.status === 'fulfilled' && r.value.claimed);
    expect(claims.length).toBe(1);
  });
});
