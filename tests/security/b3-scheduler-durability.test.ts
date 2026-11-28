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
  it('a timed-out execution is terminally failed as UNCERTAIN — never re-scheduled for blind retry', async () => {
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
    // of a possibly-accepted post). Post-fix: terminal failed with an
    // explicit ambiguity note.
    expect(String(row?.status)).toBe('failed');
    expect(String(row?.last_error)).toMatch(/outcome unknown, not retried/);
    sched.stop();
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
    sched.stop();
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
