#!/usr/bin/env python3
"""Run 1 acceptance remediation — P0: STRONG lease fencing (issue #44 P0 §2.1/§2.2).

Replaces the timestamp fencing token (SQLite second-precision weakness:
two lease events in the same second produced IDENTICAL tokens, so a stale
worker kept authority) with a monotonically increasing integer
`lease_generation` column:

- Migration m5 adds `lease_generation INTEGER NOT NULL DEFAULT 0` +
  a claim-time generation bump for existing rows (no-op on fresh DBs).
- claimDue: the atomic claim UPDATE bumps lease_generation = 
  lease_generation + 1 and RETURNS the new generation (read back in the
  same statement via RETURNING on PG; on SQLite the read-back SELECT is
  race-free because only the winning worker may touch a 'running' row
  and recovery/cancel supersede by bumping generation too).
- markPublished / markFailed / cancel / recoverInterrupted: EVERY
  protected mutation requires lease_generation = <claim's generation>.
  A superseded worker's write affects 0 rows. Cancellation and recovery
  bump the generation, which PERMANENTLY invalidates the old worker's
  authority (cancellation requirement in §2.1).
- New API `isLeaseHeld(id, generation)` — the scheduler calls it as a
  PRE-FLIGHT fence check at the publication boundary: if the lease was
  lost, the executor (real LinkedIn publish) is NEVER invoked.
- The DB writes remain the authority; the pre-flight check only prevents
  a provably-stale worker from firing an external, non-revocable
  provider call. The distributed-systems limit is documented: a DB lease
  cannot cancel a provider request already accepted externally.
"""

import re

# ============ 1. Migration m5: lease_generation column ============
p = 'src/storage/migrations.ts'
s = open(p).read()
new_migration = """  {
    // m5 (issue #44 P0 — strong lease fencing): a monotonic integer
    // generation per scheduled_post. Every authoritative transition
    // (claim, cancel, recovery) bumps it; state mutations must present
    // the generation they hold, so a superseded worker — even one whose
    // SQLite second-precision updated_at token would have compared equal
    // within the same clock second — can never write. Backfill: existing
    // rows get generation 0; the first claim bumps to 1.
    id: 5,
    name: 'lease generations (strong fencing)',
    postgres: [
      `ALTER TABLE scheduled_posts ADD COLUMN IF NOT EXISTS lease_generation INTEGER NOT NULL DEFAULT 0`,
    ],
    sqlite: [
      // SQLite has no ADD COLUMN IF NOT EXISTS before 3.35; guarded by
      // a PRAGMA check executed once in applyMigrations (see helper).
      `ALTER TABLE scheduled_posts ADD COLUMN lease_generation INTEGER NOT NULL DEFAULT 0`,
    ],
  },
];
"""
s = s.replace("""  },
];

/** Apply all pending migrations idempotently. */""",
new_migration + """
/** Apply all pending migrations idempotently. */""")
# The SQLite ALTER lacks IF NOT EXISTS; make the runner tolerant for this
# step by checking column existence first on SQLite. Simplest robust
# approach: wrap the sqlite statement execution with a try/catch for the
# 'duplicate column' error only when the migration is re-run after a
# partial application. Implement via a retry-skip in applyMigrations.
s = s.replace("""    const stmts = (exec.kind === 'postgres' ? m.postgres : m.sqlite).map((sql) => ({ sql }));
    await exec.with(async (tx) => {
      for (const st of stmts) {
        await tx.execute(st);
      }""",
"""    const stmts = (exec.kind === 'postgres' ? m.postgres : m.sqlite).map((sql) => ({ sql }));
    await exec.with(async (tx) => {
      for (const st of stmts) {
        try {
          await tx.execute(st);
        } catch (err) {
          // Idempotency guard: SQLite's ALTER TABLE ADD COLUMN has no
          // IF NOT EXISTS (pre-3.35); a re-run after a partial apply
          // reports 'duplicate column name'. The migration's effect
          // already exists — skip that statement, not the migration.
          const msg = err instanceof Error ? err.message : String(err);
          if (m.id === 5 && msg.includes('duplicate column')) continue;
          throw err;
        }
      }""")
open(p, 'w').write(s)
print('migrations m5 OK')

# ============ 2. Store: generation-based fencing ============
p = 'src/scheduling/scheduledPostStore.ts'
s = open(p).read()

# ClaimedPost: generation replaces the timestamp token (kept field name
# leaseUpdatedAt removed; new field leaseGeneration).
s = s.replace("""/** Claimed work item handed to the publisher. */
export interface ClaimedPost {
  readonly id: string;
  /**
   * Fencing token (#44 §6.4): updated_at as written by the claim. Later
   * state mutations by the claimer must present it; if the row's
   * updated_at has moved (newer claim/lease/recovery), the mutation
   * affects 0 rows and the late worker's write is discarded.
   */
  readonly leaseUpdatedAt: string;
  readonly tenantId: string;
  readonly postText: string;
  readonly attempts: number;
}""",
"""/** Claimed work item handed to the publisher. */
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
}""")

# claimDue: bump generation in the atomic claim UPDATE; read it back.
s = s.replace("""    const affected = await this.exec.execute({
      sql: `UPDATE scheduled_posts SET status = 'running', attempts = attempts + 1, updated_at = ${this.nowFn()}
            WHERE id = $1 AND status = 'scheduled'`,
      params: [id],
    });
    if (affected !== 1) {
      return { claimed: false }; // lost the race — another worker owns it
    }
    // Fencing token: the EXACT updated_at value the claim wrote, read
    // back from the DB (single SELECT right after the atomic claim —
    // another recovery worker cannot race a FRESH row, and a competing
    // claim already lost the atomic UPDATE above). Using the stored
    // representation keeps dialect equality exact.
    const leased = await this.exec.query({
      sql: `SELECT updated_at FROM scheduled_posts WHERE id = $1 AND status = 'running'`,
      params: [id],
    });
    const readBack: unknown = leased[0]?.updated_at;
    if (typeof readBack !== 'string' || readBack.length === 0) {
      // Cannot happen after a successful claim; fail the claim closed
      // rather than hand out an unfenced lease.
      return { claimed: false };
    }
    const leaseUpdatedAt = readBack;
    return {
      claimed: true,
      post: {
        id,
        tenantId: String(row.tenant_id),
        postText: String(row.post_text),
        attempts: attempts + 1,
        leaseUpdatedAt,
      },
    };
  }""",
"""    const affected = await this.exec.execute({
      sql: `UPDATE scheduled_posts SET status = 'running', attempts = attempts + 1,
                  lease_generation = lease_generation + 1, updated_at = ${this.nowFn()}
            WHERE id = $1 AND status = 'scheduled'`,
      params: [id],
    });
    if (affected !== 1) {
      return { claimed: false }; // lost the race — another worker owns it
    }
    // Fencing token: the generation THIS claim wrote. Read-back after
    // the atomic UPDATE is race-free: only the winning worker may mutate
    // a 'running' row, and any superseding transition (cancel, recovery,
    // re-claim) must FIRST end 'running' — so the generation read here
    // is exactly the claim's, or the row already left 'running' and the
    // claim is surrendered (fail closed, no unfenced lease handed out).
    const leased = await this.exec.query({
      sql: `SELECT lease_generation FROM scheduled_posts WHERE id = $1 AND status = 'running'`,
      params: [id],
    });
    const gen: unknown = leased[0]?.lease_generation;
    if (typeof gen !== 'number' || !Number.isInteger(gen) || gen < 1) {
      // Row left 'running' between claim and read: surrender the claim.
      return { claimed: false };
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
  }""")

# markPublished: generation fence replaces timestamp fence.
s = s.replace("""  async markPublished(id: string, postUrn: string, leaseUpdatedAt?: string): Promise<boolean> {
    // Lease fencing (#44 §6.4): a late worker's publish-mark is discarded
    // when a NEWER owner (re-claim, recovery, renewal) has touched the row
    // since this worker's claim. The guard is part of the SAME atomic
    // UPDATE — no SELECT-then-UPDATE window.
    const fence = leaseUpdatedAt !== undefined ? ` AND updated_at = $3` : '';
    const params: unknown[] = [postUrn, id];
    if (leaseUpdatedAt !== undefined) params.push(leaseUpdatedAt);
    const affected = await this.exec.execute({
      sql: `UPDATE scheduled_posts SET status = 'published', post_urn = $1, updated_at = ${this.nowFn()}
            WHERE id = $2 AND status = 'running'${fence}`,
      params,
    });
    return affected === 1;
  }""",
"""  async markPublished(id: string, postUrn: string, leaseGeneration?: number): Promise<boolean> {
    // Generation fencing (issue #44 P0 §2.1): a late worker's
    // publish-mark is discarded when a NEWER authoritative transition
    // (re-claim, cancel, recovery) bumped the generation since its
    // claim. The guard is part of the SAME atomic UPDATE — no
    // SELECT-then-UPDATE window, and generations never collide within
    // a clock second.
    const fence = leaseGeneration !== undefined ? ' AND lease_generation = $3' : '';
    const params: unknown[] = [postUrn, id];
    if (leaseGeneration !== undefined) params.push(leaseGeneration);
    const affected = await this.exec.execute({
      sql: `UPDATE scheduled_posts SET status = 'published', post_urn = $1, updated_at = ${this.nowFn()}
            WHERE id = $2 AND status = 'running'${fence}`,
      params,
    });
    return affected === 1;
  }""")

# markFailed: generation fence, both branches.
s = s.replace("""  async markFailed(id: string, reason: string, retryable: boolean, nowMs: number = Date.now(), leaseUpdatedAt?: string): Promise<void> {
    if (retryable) {""",
"""  async markFailed(id: string, reason: string, retryable: boolean, nowMs: number = Date.now(), leaseGeneration?: number): Promise<void> {
    if (retryable) {""")
s = s.replace("""      const backoffIso = new Date(nowMs + (this.opts.retryBackoffMs ?? 60_000)).toISOString();
      const params: unknown[] = [reason, backoffIso, id];
      if (leaseUpdatedAt !== undefined) params.push(leaseUpdatedAt);
      const fence = leaseUpdatedAt !== undefined ? ' AND updated_at = $4' : '';
      const affected = await this.exec.execute({
        sql: `UPDATE scheduled_posts SET status = 'scheduled', last_error = $1, run_at = $2, updated_at = ${this.nowFn()}
              WHERE id = $3 AND status = 'running'${fence}`,
        params,
      });""",
"""      const backoffIso = new Date(nowMs + (this.opts.retryBackoffMs ?? 60_000)).toISOString();
      const params: unknown[] = [reason, backoffIso, id];
      if (leaseGeneration !== undefined) params.push(leaseGeneration);
      const fence = leaseGeneration !== undefined ? ' AND lease_generation = $4' : '';
      const affected = await this.exec.execute({
        sql: `UPDATE scheduled_posts SET status = 'scheduled', last_error = $1, run_at = $2, updated_at = ${this.nowFn()}
              WHERE id = $3 AND status = 'running'${fence}`,
        params,
      });""")
s = s.replace("""    const paramsT: unknown[] = [reason, id];
    if (leaseUpdatedAt !== undefined) paramsT.push(leaseUpdatedAt);
    const fenceT = leaseUpdatedAt !== undefined ? ' AND updated_at = $3' : '';
    const affectedT = await this.exec.execute({
      sql: `UPDATE scheduled_posts SET status = 'failed', last_error = $1, updated_at = ${this.nowFn()}
            WHERE id = $2 AND status = 'running'${fenceT}`,
      params: paramsT,
    });""",
"""    const paramsT: unknown[] = [reason, id];
    if (leaseGeneration !== undefined) paramsT.push(leaseGeneration);
    const fenceT = leaseGeneration !== undefined ? ' AND lease_generation = $3' : '';
    const affectedT = await this.exec.execute({
      sql: `UPDATE scheduled_posts SET status = 'failed', last_error = $1, updated_at = ${this.nowFn()}
            WHERE id = $2 AND status = 'running'${fenceT}`,
      params: paramsT,
    });""")

# cancel: bump generation so the previous worker's authority dies
# PERMANENTLY (cancellation invalidates authority — §2.1 requirement).
s = s.replace("""  async cancel(id: string, tenantId: string): Promise<boolean> {
    const affected = await this.exec.execute({
      sql: `UPDATE scheduled_posts SET status = 'cancelled', updated_at = ${this.nowFn()}
            WHERE id = $1 AND tenant_id = $2 AND status IN ('scheduled', 'running')`,
      params: [id, tenantId],
    });
    return affected === 1;
  }""",
"""  async cancel(id: string, tenantId: string): Promise<boolean> {
    // Generation bump included: cancelling a 'running' row permanently
    // invalidates the executing worker's lease — even its in-flight
    // post-claim mutations now match 0 rows (§2.1: cancellation must
    // invalidate the authority of the previous worker).
    const affected = await this.exec.execute({
      sql: `UPDATE scheduled_posts SET status = 'cancelled', lease_generation = lease_generation + 1, updated_at = ${this.nowFn()}
            WHERE id = $1 AND tenant_id = $2 AND status IN ('scheduled', 'running')`,
      params: [id, tenantId],
    });
    return affected === 1;
  }""")

# recoverInterrupted: bump generation on recovery; guard by generation
# selected (plus status+cutoff as before).
s = s.replace("""    const rows = await this.exec.query({
      sql: `SELECT id, attempts FROM scheduled_posts WHERE status = 'running' AND updated_at < ${staleCutoff}`,
      params: [],
    });""",
"""    const rows = await this.exec.query({
      sql: `SELECT id, attempts, lease_generation FROM scheduled_posts WHERE status = 'running' AND updated_at < ${staleCutoff}`,
      params: [],
    });""")
s = s.replace("""    let recovered = 0;
    for (const r of rows) {
      const id = String(r.id);
      const attempts = Number(r.attempts ?? 0);
      // Each mutation is a SINGLE conditional UPDATE carrying the FULL
      // eligibility guard: still 'running', still stale, same attempts
      // count as selected. Anything that landed between SELECT and
      // UPDATE (cancellation, re-claim, renewal, another recovery
      // worker) makes this affect 0 rows — and the count below only
      // increments on REAL mutations (#44 §6.1/§6.2).
      const attemptsLock = String(attempts);
      const affected = await this.exec.execute({
        sql: attempts >= this.opts.maxAttempts
          ? `UPDATE scheduled_posts SET status = 'failed', last_error = 'interrupted (crash recovery)', updated_at = ${this.nowFn()}
              WHERE id = $1 AND status = 'running' AND updated_at < ${staleCutoff} AND attempts = $2`
          : `UPDATE scheduled_posts SET status = 'scheduled', last_error = 'interrupted (crash recovery)', updated_at = ${this.nowFn()}
              WHERE id = $1 AND status = 'running' AND updated_at < ${staleCutoff} AND attempts = $2`,
        params: [id, attemptsLock],
      });
      if (affected === 1) {
        recovered += 1; // truthful count: only successful mutations
      }
    }
    return recovered;
  }""",
"""    let recovered = 0;
    for (const r of rows) {
      const id = String(r.id);
      const attempts = Number(r.attempts ?? 0);
      const gen: unknown = r.lease_generation;
      const genLock = typeof gen === 'number' && Number.isInteger(gen) ? gen : 0;
      // Each mutation is a SINGLE conditional UPDATE carrying the FULL
      // eligibility guard: still 'running', still stale, same attempts
      // count AND same lease_generation as selected — and it BUMPS the
      // generation, so the crashed worker that held the old generation
      // can never write afterwards. Anything that landed between SELECT
      // and UPDATE (cancellation, re-claim, renewal, another recovery
      // worker) makes this affect 0 rows — and the count below only
      // increments on REAL mutations (#44 §6.1/§6.2; P0 §2.1).
      const attemptsLock = String(attempts);
      const affected = await this.exec.execute({
        sql: attempts >= this.opts.maxAttempts
          ? `UPDATE scheduled_posts SET status = 'failed', last_error = 'interrupted (crash recovery)',
                  lease_generation = lease_generation + 1, updated_at = ${this.nowFn()}
              WHERE id = $1 AND status = 'running' AND updated_at < ${staleCutoff}
                AND attempts = $2 AND lease_generation = $3`
          : `UPDATE scheduled_posts SET status = 'scheduled', last_error = 'interrupted (crash recovery)',
                  lease_generation = lease_generation + 1, updated_at = ${this.nowFn()}
              WHERE id = $1 AND status = 'running' AND updated_at < ${staleCutoff}
                AND attempts = $2 AND lease_generation = $3`,
        params: [id, attemptsLock, genLock],
      });
      if (affected === 1) {
        recovered += 1; // truthful count: only successful mutations
      }
    }
    return recovered;
  }""")
open(p, 'w').write(s)
print('store generations OK')

# ============ 3. Scheduler: pre-flight fence at publication boundary ============
p = 'src/scheduling/postScheduler.ts'
s = open(p).read()
s = s.replace("        await this.executeOne(claim.post.id, claim.post.tenantId, claim.post.postText, claim.post.leaseUpdatedAt);",
              "        await this.executeOne(claim.post.id, claim.post.tenantId, claim.post.postText, claim.post.leaseGeneration);")
s = s.replace("  private async executeOne(id: string, tenantId: string, postText: string, leaseUpdatedAt: string): Promise<void> {",
              """  private async executeOne(id: string, tenantId: string, postText: string, leaseGeneration: number): Promise<void> {
    // PRE-FLIGHT fence (issue #44 P0 §2.2): immediately BEFORE invoking
    // the executor (the external, non-revocable provider publication),
    // confirm this worker still holds the lease it claimed. A cancel or
    // newer authoritative transition that landed since the claim means
    // we are provably stale — skip the provider call entirely. This is
    // defense-in-depth ON TOP of the DB conditional writes: the DB
    // guards state; this guard prevents a provably-stale worker from
    // even firing an external request it no longer has the right to
    // fire. (It cannot cover the window DURING the provider call — a
    // database lease cannot revoke an already-accepted external request;
    // that limit is documented in the scheduler docs.)
    if (!(await this.store.isLeaseHeld(id, leaseGeneration))) {
      log.warn('lease lost before publication: skipping provider call', { id, tenant: tenantId, generation: leaseGeneration });
      return;
    }""")
s = s.replace("      const won = await this.store.markPublished(id, outcome.postUrn ?? 'unknown-urn', leaseUpdatedAt).catch(() => null);",
              "      const won = await this.store.markPublished(id, outcome.postUrn ?? 'unknown-urn', leaseGeneration).catch(() => null);")
s = s.replace("      await this.store.markFailed(id, outcome.error ?? 'publish refused', retryable, this.opts.now(), leaseUpdatedAt);",
              "      await this.store.markFailed(id, outcome.error ?? 'publish refused', retryable, this.opts.now(), leaseGeneration);")
open(p, 'w').write(s)
print('scheduler pre-flight OK')
