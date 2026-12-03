/**
 * Master assignment steps 12/16 — durable post scheduling store.
 *
 * Contract (tests enforce each):
 *  - insert(): a scheduled row is durable; survives process restart
 *    (it lives in the same database as every other tenant-owned table).
 *  - claimDue(): exactly-once claiming under concurrent workers — a
 *    single conditional UPDATE ... WHERE id AND status='scheduled'
 *    transitions the row to 'running' and bumps attempts; the worker
 *    whose UPDATE reports a returned lease generation owns that exact
 *    generation. The conditional UPDATE ... RETURNING is the serialization
 *    point on both PostgreSQL and SQLite; ownership is never inferred from
 *    a later read-back query.
 *  - The publisher reuses publishPostTool's ENTIRE safety stack: the
 *    duplicate-content ledger, the daily publish budget, validation,
 *    authorization — scheduling never bypasses a safety control.
 *  - Retries are BOUNDED (maxAttempts, default 3, ADR-016 no auto-retry
 *    preserved at the tool level: the scheduler retries only its own
 *    transient infrastructure failures, and NEVER re-submits after a
 *    provider confirmation attempt with unknown outcome).
 */
import { randomUUID } from 'node:crypto';
import { createLogger } from '../observability/logger.js';

const log = createLogger('scheduling:store');
import type { SqlExecutor } from '../storage/sqlExecutor.js';

export type ScheduledPostStatus = 'scheduled' | 'running' | 'publishing' | 'published' | 'failed' | 'ambiguous' | 'cancelled';

export interface ScheduledPost {
  readonly id: string;
  readonly tenantId: string;
  readonly postText: string;
  readonly runAt: string; // ISO-8601; the store never interprets it beyond ordering/comparison
  readonly status: ScheduledPostStatus;
  readonly attempts: number;
  readonly lastError: string | null;
  readonly postUrn: string | null;
}

export interface NewScheduledPost {
  readonly tenantId: string;
  readonly postText: string;
  /** Millisecond epoch — converted to ISO once, at the boundary. */
  readonly runAtMs: number;
}

/** Claimed work item handed to the publisher. */
export interface ClaimedPost {
  readonly id: string;
  /**
   * Fencing token (issue #44 P0 §2.1): the monotonically increasing
   * lease_generation written by THIS claim. Every protected state
   * mutation must present exactly this integer; any later authoritative
   * transition (new claim, cancel, recovery) bumps the generation, so a
   * superseded worker's write matches 0 rows and is discarded. Unlike
   * a timestamp token, generations are unique per transition — two
   * lease events inside the same clock second still differ.
   */
  readonly leaseGeneration: number;
  readonly tenantId: string;
  readonly postText: string;
  readonly attempts: number;
}

export interface ClaimOutcome {
  /** Rows affected by the claim UPDATE: 1 = this worker owns the post. */
  readonly claimed: boolean;
  readonly post?: ClaimedPost;
}

export class SqlScheduledPostStore {
  constructor(
    private readonly exec: SqlExecutor,
    private readonly opts: { readonly maxAttempts: number; readonly retryBackoffMs?: number } = { maxAttempts: 3 },
  ) {}

  /** Insert a new scheduled post. Idempotent id: server-generated UUID. */
  async insert(req: NewScheduledPost): Promise<ScheduledPost> {
    const id = randomUUID();
    const runAtIso = new Date(req.runAtMs).toISOString();
    await this.exec.execute({
      sql: `INSERT INTO scheduled_posts (id, tenant_id, post_text, run_at, status)
            VALUES ($1, $2, $3, $4, 'scheduled')`,
      params: [id, req.tenantId, req.postText, runAtIso],
    });
    return {
      id,
      tenantId: req.tenantId,
      postText: req.postText,
      runAt: runAtIso,
      status: 'scheduled',
      attempts: 0,
      lastError: null,
      postUrn: null,
    };
  }

  /**
   * Atomically claim ONE due post for this tenant set. The conditional
   * UPDATE is the serialization point: concurrent workers race on
   * status='scheduled' and exactly one UPDATE per row can succeed.
   */
  async claimDue(nowMs: number, tenantId?: string): Promise<ClaimOutcome> {
    const nowIso = new Date(nowMs).toISOString();
    const candidates = await this.exec.query({
      sql: `SELECT id, tenant_id, post_text, attempts FROM scheduled_posts
            WHERE status = 'scheduled' AND run_at <= $1${tenantId !== undefined ? ' AND tenant_id = $2' : ''}
            ORDER BY run_at ASC LIMIT 1`,
      params: tenantId !== undefined ? [nowIso, tenantId] : [nowIso],
    });
    const row = candidates[0];
    if (row === undefined) {
      return { claimed: false };
    }
    const id = String(row.id);
    const attempts = Number(row.attempts ?? 0);
    // Bounded retries (issue #29 off-by-one fix): the claim always hands
    // the row to a worker while attempts < maxAttempts, so a row gets
    // maxAttempts REAL executions; the terminal 'failed' transition now
    // happens when a FAILING execution exhausts the budget
    // (executeOne's markFailed), not at claim time. Rows already at/over
    // budget (e.g. after crash recovery) are terminally failed HERE —
    // the same single conditional UPDATE owns that transition.
    if (attempts >= this.opts.maxAttempts) {
      const exhausted = await this.exec.execute({
        sql: `UPDATE scheduled_posts SET status = 'failed', last_error = 'exhausted retries', updated_at = ${this.nowFn()}
              WHERE id = $1 AND status = 'scheduled'`,
        params: [id],
      });
      if (exhausted === 1) return { claimed: false };
      return { claimed: false };
    }
    // UPDATE ... RETURNING captures the exact generation written by this
    // claim in the same database statement. A separate read-back is unsafe:
    // recovery can expire this lease and a second worker can claim a newer
    // generation before the first worker performs its SELECT, causing the
    // stale worker to accidentally adopt the newer lease.
    const claimedRows = await this.exec.query({
      sql: `UPDATE scheduled_posts SET status = 'running', attempts = attempts + 1,
                  lease_generation = lease_generation + 1, updated_at = ${this.nowFn()}
            WHERE id = $1 AND status = 'scheduled'
            RETURNING lease_generation`,
      params: [id],
    });
    if (claimedRows.length !== 1) {
      return { claimed: false }; // lost the race — another worker owns it
    }
    const gen: unknown = claimedRows[0]?.lease_generation;
    if (typeof gen !== 'number' || !Number.isInteger(gen) || gen < 1) {
      return { claimed: false }; // malformed RETURNING result: fail closed
    }
    return {
      claimed: true,
      post: {
        id,
        tenantId: String(row.tenant_id),
        postText: String(row.post_text),
        attempts: attempts + 1,
        leaseGeneration: gen,
      },
    };
  }

  /**
   * Pre-flight fence check (issue #44 P0 §2.2): does this worker still
   * hold the lease it claimed? Called immediately BEFORE the external,
   * non-revocable provider publication. Losing the lease here means a
   * cancel/newer claim/recovery superseded us — the provider call is
   * skipped. (The DB conditional writes remain the authority; this
   * check exists so a provably-stale worker never fires an external
   * request it no longer has the right to fire.)
   */
  async isLeaseHeld(id: string, leaseGeneration: number): Promise<boolean> {
    const rows = await this.exec.query({
      sql: `SELECT 1 FROM scheduled_posts WHERE id = $1 AND status = 'running' AND lease_generation = $2`,
      params: [id, leaseGeneration],
    });
    return rows.length === 1;
  }

  /**
   * Atomically cross the publication boundary. Cancellation and recovery
   * can supersede a worker only while it is still 'running'. Once this
   * transition wins, cancellation cannot claim success and a crash is
   * recovered as 'ambiguous' rather than blindly re-published.
   */
  async beginPublication(id: string, leaseGeneration: number): Promise<boolean> {
    if (!Number.isSafeInteger(leaseGeneration) || leaseGeneration < 1) return false;
    const affected = await this.exec.execute({
      sql: `UPDATE scheduled_posts SET status = 'publishing', updated_at = ${this.nowFn()}
            WHERE id = $1 AND status = 'running' AND lease_generation = $2`,
      params: [id, leaseGeneration],
    });
    return affected === 1;
  }

  /**
   * Mark a post published after beginPublication() atomically moved it
   * from 'running' to the non-cancellable 'publishing' phase. The update
   * remains guarded by the exact lease generation.
   */
  async markPublished(id: string, postUrn: string, leaseGeneration?: number): Promise<boolean> {
    if (leaseGeneration === undefined || !Number.isSafeInteger(leaseGeneration) || leaseGeneration < 1) {
      log.warn('markPublished rejected: a valid lease generation is required', { id });
      return false;
    }
    // Generation fencing (issue #44 P0 §2.1): a late worker's
    // publish-mark is discarded when a NEWER authoritative transition
    // (re-claim, cancel, recovery) bumped the generation since its
    // claim. The guard is part of the SAME atomic UPDATE — no
    // SELECT-then-UPDATE window, and generations never collide within
    // a clock second.
    const fence = ' AND lease_generation = $3';
    const params: unknown[] = [postUrn, id, leaseGeneration];
    const affected = await this.exec.execute({
      sql: `UPDATE scheduled_posts SET status = 'published', post_urn = $1, updated_at = ${this.nowFn()}
            WHERE id = $2 AND status = 'publishing'${fence}`,
      params,
    });
    return affected === 1;
  }

  /** Terminally record a provider result whose external outcome is unknown. */
  async markAmbiguous(id: string, reason: string, leaseGeneration?: number): Promise<boolean> {
    if (leaseGeneration === undefined || !Number.isSafeInteger(leaseGeneration) || leaseGeneration < 1) {
      log.warn('markAmbiguous rejected: a valid lease generation is required', { id });
      return false;
    }
    const affected = await this.exec.execute({
      sql: `UPDATE scheduled_posts SET status = 'ambiguous', last_error = $1, updated_at = ${this.nowFn()}
            WHERE id = $2 AND status = 'publishing' AND lease_generation = $3`,
      params: [reason, id, leaseGeneration],
    });
    return affected === 1;
  }

  /** Mark a claimed post failed (terminal or awaiting-retry recycles it). */
  async markFailed(id: string, reason: string, retryable: boolean, nowMs: number = Date.now(), leaseGeneration?: number): Promise<void> {
    if (leaseGeneration === undefined || !Number.isSafeInteger(leaseGeneration) || leaseGeneration < 1) {
      log.warn('markFailed rejected: a valid lease generation is required', { id });
      return;
    }
    if (retryable) {
      // Back to 'scheduled' for a RETRY — with the next attempt pushed
      // one backoff interval into the future so a single drain() loop
      // cannot burn all attempts back-to-back (retry spacing; also caps
      // re-submission pressure on a failing provider). Attempts are
      // already counted by the claim; the claim boundary still
      // terminates at maxAttempts.
      const backoffIso = new Date(nowMs + (this.opts.retryBackoffMs ?? 60_000)).toISOString();
      const params: unknown[] = [reason, backoffIso, id, leaseGeneration];
      const fence = ' AND lease_generation = $4';
      const affected = await this.exec.execute({
        sql: `UPDATE scheduled_posts SET status = 'scheduled', last_error = $1, run_at = $2, updated_at = ${this.nowFn()}
              WHERE id = $3 AND status = 'publishing'${fence}`,
        params,
      });
      if (affected === 0) {
        // Late worker lost the lease: a newer owner owns the row. The
        // retry-state write is discarded — the newer state stands.
        log.warn('markFailed discarded: lease lost (newer owner owns the row)', { id });
      }
      return;
    }
    const paramsT: unknown[] = [reason, id, leaseGeneration];
    const fenceT = ' AND lease_generation = $3';
    const affectedT = await this.exec.execute({
      sql: `UPDATE scheduled_posts SET status = 'failed', last_error = $1, updated_at = ${this.nowFn()}
            WHERE id = $2 AND status = 'publishing'${fenceT}`,
      params: paramsT,
    });
    if (affectedT === 0) {
      log.warn('markFailed discarded: lease lost (newer owner owns the row)', { id });
    }
  }

  /** Update content and execution time only while the row is still scheduled. */
  async updateScheduled(
    id: string,
    tenantId: string,
    postText: string,
    runAtMs: number,
  ): Promise<boolean> {
    if (!Number.isFinite(runAtMs) || postText.trim().length === 0) return false;
    const runAtIso = new Date(runAtMs).toISOString();
    const affected = await this.exec.execute({
      sql: `UPDATE scheduled_posts SET post_text = $1, run_at = $2, updated_at = ${this.nowFn()}
            WHERE id = $3 AND tenant_id = $4 AND status = 'scheduled'`,
      params: [postText, runAtIso, id, tenantId],
    });
    return affected === 1;
  }

  /** User cancellation — allowed before beginPublication(), never once a provider write may be in flight. */
  async cancel(id: string, tenantId: string): Promise<boolean> {
    // Cancellation and beginPublication() race on the same status predicate:
    // exactly one can win. After 'publishing' starts, cancellation is refused
    // because the external provider request may already be in flight.
    const affected = await this.exec.execute({
      sql: `UPDATE scheduled_posts SET status = 'cancelled', lease_generation = lease_generation + 1, updated_at = ${this.nowFn()}
            WHERE id = $1 AND tenant_id = $2 AND status IN ('scheduled', 'running')`,
      params: [id, tenantId],
    });
    return affected === 1;
  }

  /** Tenant-scoped listing (admin/console use). */
  async list(tenantId: string): Promise<ScheduledPost[]> {
    const rows = await this.exec.query({
      sql: `SELECT id, tenant_id, post_text, run_at, status, attempts, last_error, post_urn
            FROM scheduled_posts WHERE tenant_id = $1 ORDER BY run_at ASC`,
      params: [tenantId],
    });
    return rows.map((r) => ({
      id: String(r.id),
      tenantId: String(r.tenant_id),
      postText: String(r.post_text),
      runAt: String(r.run_at),
      status: String(r.status) as ScheduledPostStatus,
      attempts: Number(r.attempts ?? 0),
      lastError: typeof r.last_error === 'string' ? r.last_error : null,
      postUrn: typeof r.post_urn === 'string' ? r.post_urn : null,
    }));
  }

  /** Recover stale 'running' rows (safe to requeue) and 'publishing' rows
   * (ambiguous provider outcome; terminal, never requeued). Called at startup. */
  async recoverInterrupted(leaseMs = 300_000): Promise<number> {
    // Multi-instance safety (#41 §4.4): only rows whose updated_at predates
    // the lease horizon are reclaimed — a live worker's FRESH 'running'
    // row is never stolen by another instance's recovery sweep.
    const leaseSeconds = String(Math.max(1, Math.floor(leaseMs / 1000)));
    const staleCutoff = this.exec.kind === 'postgres'
      ? `now() - interval '${leaseSeconds} seconds'`
      : `datetime('now', '-${leaseSeconds} seconds')`;
    const rows = await this.exec.query({
      sql: `SELECT id, attempts, lease_generation, status FROM scheduled_posts
            WHERE status IN ('running', 'publishing') AND updated_at < ${staleCutoff}`,
      params: [],
    });
    let recovered = 0;
    for (const r of rows) {
      const id = String(r.id);
      const attempts = Number(r.attempts ?? 0);
      const gen: unknown = r.lease_generation;
      const genLock = typeof gen === 'number' && Number.isInteger(gen) ? gen : 0;
      const status = r.status === 'publishing' ? 'publishing' : 'running';
      // A worker that crashed before crossing the publication boundary
      // is safe to requeue. A worker that crashed after the boundary may
      // have been accepted by LinkedIn; it becomes terminally ambiguous
      // and is never retried automatically.
      const nextStatus = status === 'publishing'
        ? 'ambiguous'
        : attempts >= this.opts.maxAttempts ? 'failed' : 'scheduled';
      const error = status === 'publishing'
        ? 'publication interrupted after submission may have started; outcome unknown, verify manually; not retried'
        : 'interrupted (crash recovery)';
      const affected = await this.exec.execute({
        sql: `UPDATE scheduled_posts SET status = $1, last_error = $2,
                  lease_generation = lease_generation + 1, updated_at = ${this.nowFn()}
              WHERE id = $3 AND status = $4 AND updated_at < ${staleCutoff}
                AND attempts = $5 AND lease_generation = $6`,
        params: [nextStatus, error, id, status, String(attempts), genLock],
      });
      if (affected === 1) recovered += 1;
    }
    return recovered;
  }

  /** Dialect-portable now(): Postgres now(), SQLite datetime('now'). */
  private nowFn(): string {
    return this.exec.kind === 'postgres' ? "now()" : "datetime('now')";
  }
}
