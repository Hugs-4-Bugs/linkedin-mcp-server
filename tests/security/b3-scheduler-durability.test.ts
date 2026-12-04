/**
 * Batch 3 (issue #41) — scheduler durability semantics.
 * Truthful timeout (no blind retry after uncertain outcome) +
 * lease-guarded recovery (fresh running rows never stolen).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteExecutor } from '../../src/storage/sqliteExecutor.js';
import { applyMigrations } from '../../src/storage/migrations.js';
import { PostScheduler } from '../../src/scheduling/postScheduler.js';
import type { PublishOutcome } from '../../src/scheduling/postScheduler.js';
import { SqlScheduledPostStore } from '../../src/scheduling/scheduledPostStore.js';
import type { SqlExecutor } from '../../src/storage/sqlExecutor.js';

const DIR = mkdtempSync(join(tmpdir(), 'lkm-b3-'));
let exec: SqliteExecutor;

beforeAll(async () => {
  exec = new SqliteExecutor(join(DIR, 'sched.db'));
  await applyMigrations(exec);
});

afterAll(async () => {
  await exec.close();
  rmSync(DIR, { recursive: true, force: true });
});

describe('watchdog timeout truthfulness (#41 §4.3)', () => {
  it('a timed-out execution is terminally ambiguous — never re-scheduled for blind retry', async () => {
    const exec2 = new SqliteExecutor(join(DIR, 't1.db'));
    await applyMigrations(exec2);
    await exec2.execute({
      sql: `INSERT INTO scheduled_posts (id, tenant_id, post_text, run_at, status, attempts) VALUES ('a', 't', 'x', '2000-01-01T00:00:00.000Z', 'scheduled', 0)`,
      params: [],
    });
    let fired = false;
    const sched = new PostScheduler({ exec: exec2 }, {
      pollMs: 86_400_000,
      maxAttempts: 3,
      now: () => Date.now(),
      executionTimeoutMs: 20,
      executor: (): Promise<PublishOutcome> => new Promise((resolve) => {
        fired = true;
        // Never resolves within the watchdog: outcome UNCERTAIN.
        setTimeout(() => {
          resolve({ published: true, postUrn: 'urn:li:share:1' });
        }, 5_000);
      }),
    });
    await sched.drain();
    expect(fired).toBe(true);
    const row = (await exec2.query({
      sql: `SELECT status, last_error FROM scheduled_posts WHERE id = 'a'`,
      params: [],
    }))[0];
    // THE FIX: pre-fix this was 'scheduled' (retryable → blind re-submit
    // of a possibly-accepted post). Post-fix: terminal ambiguous with an
    // explicit ambiguity note.
    expect(String(row?.status)).toBe('ambiguous');
    expect(String(row?.last_error)).toMatch(/outcome unknown, not retried/);
    await sched.stop();
    await exec2.close();
  });

  it('an ordinary infra error REMAINS bounded-retryable (status back to scheduled, backoff applied)', async () => {
    const exec2 = new SqliteExecutor(join(DIR, 't2.db'));
    await applyMigrations(exec2);
    await exec2.execute({
      sql: `INSERT INTO scheduled_posts (id, tenant_id, post_text, run_at, status, attempts) VALUES ('b', 't', 'y', '2000-01-01T00:00:00.000Z', 'scheduled', 0)`,
      params: [],
    });
    const sched = new PostScheduler({ exec: exec2 }, {
      pollMs: 86_400_000,
      maxAttempts: 3,
      now: () => Date.now(),
      executionTimeoutMs: 5_000,
      executor: (): Promise<PublishOutcome> => Promise.reject(new Error('db glitch')),
    });
    await sched.drain();
    const row = (await exec2.query({
      sql: `SELECT status, last_error FROM scheduled_posts WHERE id = 'b'`,
      params: [],
    }))[0];
    expect(String(row?.status)).toBe('scheduled');
    expect(String(row?.last_error)).toBe('db glitch');
    await sched.stop();
    await exec2.close();
  });
});

describe('lease-guarded recovery (#41 §4.4)', () => {
  it('a FRESH running row (another live worker) is NOT stolen by recover()', async () => {
    await exec.execute({
      sql: `INSERT INTO scheduled_posts (id, tenant_id, post_text, run_at, status, attempts, updated_at)
            VALUES ('fresh', 't', 'z', '2000-01-01T00:00:00.000Z', 'running', 1, datetime('now'))`,
      params: [],
    });
    const n = await (new PostScheduler({ exec }, {
      pollMs: 86_400_000, maxAttempts: 3, now: () => Date.now(),
      executor: (): Promise<PublishOutcome> => Promise.resolve({ published: false, error: 'n/a' }),
    })).recover();
    expect(n).toBe(0); // fresh row untouched
    const row = (await exec.query({ sql: `SELECT status FROM scheduled_posts WHERE id='fresh'`, params: [] }))[0];
    expect(String(row?.status)).toBe('running');
    await exec.execute({ sql: `DELETE FROM scheduled_posts WHERE id='fresh'`, params: [] });
  });

  it('a STALE running row (crashed worker) IS reclaimed', async () => {
    await exec.execute({
      sql: `INSERT INTO scheduled_posts (id, tenant_id, post_text, run_at, status, attempts, updated_at)
            VALUES ('stale', 't', 'w', '2000-01-01T00:00:00.000Z', 'running', 1, '2000-01-01T00:00:00.000Z')`,
      params: [],
    });
    const n = await (new PostScheduler({ exec }, {
      pollMs: 86_400_000, maxAttempts: 3, now: () => Date.now(),
      executor: (): Promise<PublishOutcome> => Promise.resolve({ published: false, error: 'n/a' }),
    })).recover();
    expect(n).toBe(1);
    const row = (await exec.query({ sql: `SELECT status FROM scheduled_posts WHERE id='stale'`, params: [] }))[0];
    expect(String(row?.status)).toBe('scheduled');
    await exec.execute({ sql: `DELETE FROM scheduled_posts WHERE id='stale'`, params: [] });
  });
});


describe('atomic claim generation capture (#44 P0)', () => {
  it('does not adopt a newer worker lease when recovery/reclaim races the claim response', async () => {
    const id = 'claim-returning-race';
    await exec.execute({
      sql: `INSERT INTO scheduled_posts (id, tenant_id, post_text, run_at, status, attempts, lease_generation)
            VALUES ($1, 't', 'race', $2, 'scheduled', 0, 0)`,
      params: [id, new Date(Date.now() - 60_000).toISOString()],
    });

    let injected = false;
    const racingExecutor: SqlExecutor = {
      kind: 'sqlite',
      query: async (statement) => {
        const rows = await exec.query(statement);
        if (statement.sql.includes('RETURNING lease_generation') && !injected) {
          injected = true;
          // Simulate a lease expiring/recovering and a second worker claiming
          // the row after this statement returned its generation, but before
          // the first caller resumes from its await.
          await exec.execute({
            sql: `UPDATE scheduled_posts SET status = 'scheduled',
                    lease_generation = lease_generation + 1
                  WHERE id = $1 AND status = 'running'`,
            params: [id],
          });
          await exec.execute({
            sql: `UPDATE scheduled_posts SET status = 'running', attempts = attempts + 1,
                    lease_generation = lease_generation + 1
                  WHERE id = $1 AND status = 'scheduled'`,
            params: [id],
          });
        }
        return rows;
      },
      execute: (statement) => exec.execute(statement),
      with: <T>(body: (tx: SqlExecutor) => Promise<T>) => exec.with(body),
      close: () => Promise.resolve(),
    };
    const store = new SqlScheduledPostStore(racingExecutor, { maxAttempts: 3 });
    const claim = await store.claimDue(Date.now());
    expect(injected).toBe(true);
    expect(claim.claimed).toBe(true);
    const claimedPost = claim.post;
    if (claimedPost === undefined) throw new Error('expected claimed post');
    expect(claimedPost.leaseGeneration).toBe(1);
    // The old claimant receives only its own generation and the mandatory
    // pre-flight fence rejects it; it cannot adopt generation 3.
    await expect(store.isLeaseHeld(id, claimedPost.leaseGeneration)).resolves.toBe(false);
    const current = (await exec.query({
      sql: 'SELECT lease_generation, status FROM scheduled_posts WHERE id = $1',
      params: [id],
    }))[0];
    expect(Number(current?.lease_generation)).toBe(3);
    expect(String(current?.status)).toBe('running');
    await exec.execute({ sql: 'DELETE FROM scheduled_posts WHERE id = $1', params: [id] });
  });
});


describe('periodic stale-lease recovery (#44 §6.2)', () => {
  it('a live scheduler instance reclaims a crashed running row without requiring a process restart', async () => {
    const db = new SqliteExecutor(join(DIR, 'periodic-recovery.db'));
    await applyMigrations(db);
    const store = new SqlScheduledPostStore(db, { maxAttempts: 3 });
    let clock = Date.now();
    let executions = 0;
    const scheduler = new PostScheduler({ exec: db }, {
      pollMs: 1_000,
      maxAttempts: 3,
      now: () => clock,
      recoveryIntervalMs: 30_000,
      executor: (): Promise<PublishOutcome> => {
        executions += 1;
        return Promise.resolve({ published: false, error: 'controlled refusal' });
      },
    });
    try {
      // This is the live instance's boot recovery. A worker crashes later,
      // after the scheduler is already running.
      await scheduler.recover();
      const inserted = await store.insert({
        tenantId: 'periodic-recovery-tenant',
        postText: 'stale pre-publication work',
        runAtMs: clock - 1_000,
      });
      const abandoned = await store.claimDue(clock);
      expect(abandoned.claimed).toBe(true);
      await db.execute({
        sql: `UPDATE scheduled_posts SET updated_at = '2000-01-01T00:00:00.000Z' WHERE id = $1`,
        params: [inserted.id],
      });
      clock += 31_000;
      // The next periodic drain must recover the abandoned lease without
      // requiring this already-live process to restart.
      const drained = await scheduler.drain();
      expect(drained).toBe(1);
      expect(executions).toBe(1);
      const row = (await db.query({
        sql: 'SELECT status, attempts, last_error FROM scheduled_posts WHERE id = $1',
        params: [inserted.id],
      }))[0];
      expect(String(row?.status)).toBe('failed');
      expect(Number(row?.attempts)).toBe(2);
      expect(String(row?.last_error)).toBe('controlled refusal');
    } finally {
      await scheduler.stop();
      await db.close();
    }
  }, 30_000);
});


describe('scheduler shutdown drains active execution', () => {
  it('waits for the current publish outcome and does not claim another row', async () => {
    const db = new SqliteExecutor(join(DIR, 'shutdown-drain.db'));
    await applyMigrations(db);
    const store = new SqlScheduledPostStore(db, { maxAttempts: 3 });
    const tenantId = 'shutdown-drain-tenant';
    const first = await store.insert({
      tenantId,
      postText: 'first in-flight post',
      runAtMs: Date.now() - 2_000,
    });
    const second = await store.insert({
      tenantId,
      postText: 'second must remain queued',
      runAtMs: Date.now() - 1_000,
    });

    let announceStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      announceStarted = resolve;
    });
    let releaseExecution!: (outcome: PublishOutcome) => void;
    const execution = new Promise<PublishOutcome>((resolve) => {
      releaseExecution = resolve;
    });
    let executions = 0;
    const scheduler = new PostScheduler({ exec: db }, {
      pollMs: 1_000,
      maxAttempts: 3,
      now: () => Date.now(),
      executor: () => {
        executions += 1;
        announceStarted();
        return execution;
      },
    });

    try {
      const draining = scheduler.drain();
      await started;
      let stopFinished = false;
      const stopping = scheduler.stop().then(() => {
        stopFinished = true;
      });
      await Promise.resolve();
      expect(stopFinished).toBe(false);

      releaseExecution({ published: true, postUrn: 'urn:li:share:shutdown-drain' });
      await Promise.all([draining, stopping]);
      expect(stopFinished).toBe(true);
      expect(executions).toBe(1);

      const rows = await db.query({
        sql: 'SELECT id, status FROM scheduled_posts WHERE id IN ($1, $2)',
        params: [first.id, second.id],
      });
      const byId = new Map(rows.map((row) => [String(row.id), String(row.status)]));
      expect(byId.get(first.id)).toBe('published');
      expect(byId.get(second.id)).toBe('scheduled');
    } finally {
      await scheduler.stop();
      await db.close();
    }
  }, 30_000);
});
