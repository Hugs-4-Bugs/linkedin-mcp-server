/**
 * Retention sweeper (M7, issue #16; ADR-010 / D-006).
 *
 * Enforces per-data-class TTLs by DELETING expired rows from every
 * persistent store. Data classes (all SQL-side, tenant-neutral):
 *
 *   sessions        — rows whose expires_at has passed (auth artifacts).
 *   api_tokens      — rows revoked or expired beyond grace.
 *   oauth_states    — rows past their expires_at (OAuth CSRF artifacts).
 *   publish_operations — ended operations older than the duplicate window
 *                       (LinkedIn-derived content hashes; ADR-010 48h class
 *                       bounded here by the duplicate window the safety
 *                       ledger actually needs).
 *   audit_log       — rows older than the audit retention horizon.
 *   publish_budgets — rows whose latest hit is older than the window
 *                       (orphaned capacity rows).
 *
 * The sweeper is dialect-portable: comparisons are done with ISO strings
 * bound as parameters (works on TEXT in SQLite and TIMESTAMPTZ in PG;
 * the same pattern the state store uses). It never logs row contents —
 * only counts and the data class names.
 */
import { createLogger } from '../observability/logger.js';
import type { SqlExecutor } from './sqlExecutor.js';

const log = createLogger('storage:retention');

export interface RetentionPolicy {
  /** Auth session TTL — mirrors SESSION_TTL_SECONDS (default 8h). */
  sessionTtlMs: number;
  /** OAuth state TTL — mirrors OAUTH_STATE_TTL_SECONDS (default 10m). */
  oauthStateTtlMs: number;
  /** Publish-op ledger horizon = duplicate window (default 10m). */
  publishOpHorizonMs: number;
  /** Audit log retention (default 90d — compliance horizon, not a
   * LinkedIn-derived data class; holds actor/action identifiers only). */
  auditRetentionMs: number;
  /** Revoked API-token grace before deletion (default 24h). */
  apiTokenRevokedGraceMs: number;
  /** Publish-budget orphan horizon — the daily window (default 24h). */
  budgetWindowMs: number;
  /** Terminal scheduled-post retention (default 90d). Outstanding rows
   * (scheduled/running) are never swept — only terminal history. */
  scheduledPostRetentionMs: number;
  /** Draft retention (issue #39): user content, default 90d from last
   * edit (updated_at). Sweeping ONLY by age — drafts are never deleted
   * by any publish/ledger flow. */
  draftRetentionMs: number;
  /** Messaging-draft retention (issue #43, Run 2 closure): local user
   * content — same privacy semantics as drafts; days since creation. */
  messagingDraftRetentionMs: number;
  /** Analytics retention: conservatively cap every imported metric at 48h because
   * provenance can describe LinkedIn member social activity, whose storage
   * window is restricted. A shorter owner-configured TTL is allowed; disabling
   * or extending this class is not. */
  metricRetentionMs: number;
}

export const DEFAULT_RETENTION_POLICY: RetentionPolicy = {
  sessionTtlMs: 28_800_000,
  oauthStateTtlMs: 600_000,
  publishOpHorizonMs: 600_000,
  auditRetentionMs: 90 * 86_400_000,
  apiTokenRevokedGraceMs: 86_400_000,
  budgetWindowMs: 86_400_000,
  /** Issue #28: terminal scheduled_posts (published/failed/cancelled)
   * kept for 90 days for audit/debugging, then swept. Outstanding rows
   * (scheduled/running) are NEVER touched by retention. */
  scheduledPostRetentionMs: 90 * 86_400_000,
  draftRetentionMs: 90 * 86_400_000,
  messagingDraftRetentionMs: 90 * 86_400_000,
  metricRetentionMs: 48 * 60 * 60 * 1_000,
};

export interface SweepReport {
  /** Per-class deleted row counts (never contents). */
  readonly deleted: Readonly<Record<string, number>>;
  readonly sweptAt: string;
}

export class RetentionSweeper {
  private readonly policy: RetentionPolicy;

  constructor(
    private readonly exec: SqlExecutor,
    policy: Partial<RetentionPolicy> = {},
  ) {
    const requestedMetricRetentionMs = policy.metricRetentionMs;
    const metricRetentionMs = requestedMetricRetentionMs === undefined || !Number.isFinite(requestedMetricRetentionMs) || requestedMetricRetentionMs <= 0
      ? DEFAULT_RETENTION_POLICY.metricRetentionMs
      : Math.min(requestedMetricRetentionMs, 48 * 60 * 60 * 1_000);
    this.policy = { ...DEFAULT_RETENTION_POLICY, ...policy, metricRetentionMs };
  }

  /**
   * Run one sweep: delete expired rows per data class. Idempotent; safe to
   * run concurrently (DELETEs are row-scoped; no cross-table coupling).
   */
  async sweep(now: number = Date.now()): Promise<SweepReport> {
    const nowIso = new Date(now).toISOString();
    const deleted: Record<string, number> = {};

    // sessions: past expiry (SQLite TEXT / PG TIMESTAMPTZ both compare with
    // a bound ISO string — the pattern the state store already uses).
    deleted.sessions = await this.exec.execute({
      sql: 'DELETE FROM sessions WHERE expires_at < $1',
      params: [nowIso],
    });

    // api_tokens: revoked past grace, or expires beyond any use.
    deleted.api_tokens = await this.exec.execute({
      sql: 'DELETE FROM api_tokens WHERE revoked_at IS NOT NULL AND revoked_at < $1',
      params: [new Date(now - this.policy.apiTokenRevokedGraceMs).toISOString()],
    });

    // oauth_states: expired CSRF artifacts (belt+suspenders with the
    // opportunistic sweep in the state store's create()).
    deleted.oauth_states = await this.exec.execute({
      sql: 'DELETE FROM oauth_states WHERE expires_at < $1',
      params: [nowIso],
    });

    // publish_operations: ended ops older than the duplicate window.
    deleted.publish_operations = await this.exec.execute({
      sql: 'DELETE FROM publish_operations WHERE ended_at IS NOT NULL AND ended_at < $1',
      params: [new Date(now - this.policy.publishOpHorizonMs).toISOString()],
    });

    // audit_log: past the retention horizon (identifiers only, but bound).
    deleted.audit_log = await this.exec.execute({
      sql: 'DELETE FROM audit_log WHERE created_at < $1',
      params: [new Date(now - this.policy.auditRetentionMs).toISOString()],
    });

    // publish_budgets: capacity rows whose window has fully elapsed. The
    // hits column is JSON with timestamps; delete by updated_at older than
    // the window (updated_at is bumped on every hit, so a row older than
    // one window cannot carry live hits).
    deleted.publish_budgets = await this.exec.execute({
      sql: 'DELETE FROM publish_budgets WHERE updated_at < $1',
      params: [new Date(now - this.policy.budgetWindowMs).toISOString()],
    });

    // scheduled_posts (issue #28): TERMINAL rows only — published,
    // failed or cancelled older than the retention horizon. Outstanding
    // work (scheduled/running) is never deleted by retention.
    // drafts (issue #39): user content past retention from last edit.
    deleted.drafts = await this.exec.execute({
      sql: `DELETE FROM drafts WHERE updated_at < $1`,
      params: [new Date(now - this.policy.draftRetentionMs).toISOString()],
    });

    // messaging_drafts (issue #43, Run 2 closure): local user content —
    // same privacy semantics as drafts. There is no updated_at: drafts
    // are immutable one-shot records, so retention runs on created_at.
    if (this.policy.messagingDraftRetentionMs > 0) {
      deleted.messaging_drafts = await this.exec.execute({
        sql: `DELETE FROM messaging_drafts WHERE created_at < $1`,
        params: [new Date(now - this.policy.messagingDraftRetentionMs).toISOString()],
      });
    }

    // analytics_metrics: conservatively expire every metric within 48h.
    // Provenance may describe LinkedIn member social activity; allowing a
    // longer or disabled retention here could violate LinkedIn's data terms.
    // A shorter configured TTL is honored by the constructor.
    if (this.policy.metricRetentionMs > 0) {
      deleted.analytics_metrics = await this.exec.execute({
        sql: `DELETE FROM analytics_metrics WHERE created_at < $1`,
        params: [new Date(now - this.policy.metricRetentionMs).toISOString()],
      });
    }

    deleted.scheduled_posts = await this.exec.execute({
      sql: `DELETE FROM scheduled_posts WHERE status IN ('published', 'failed', 'cancelled') AND updated_at < $1`,
      params: [new Date(now - this.policy.scheduledPostRetentionMs).toISOString()],
    });

    const total = Object.values(deleted).reduce((a, b) => a + b, 0);
    if (total > 0) {
      log.info('retention sweep deleted expired rows', { ...deleted });
    }
    return { deleted, sweptAt: nowIso };
  }
}

/**
 * Periodic sweeper handle. start() returns a handle whose stop() clears the
 * interval — wired into graceful shutdown by the caller (http-entry).
 */
export class PeriodicSweeper {
  private timer: NodeJS.Timeout | undefined;
  private inFlight: Promise<void> | undefined;
  private stopped = false;

  private constructor(
    private readonly sweeper: RetentionSweeper,
    private readonly intervalMs: number,
  ) {}

  /** Coalesce overlapping ticks and retain the active promise for shutdown. */
  private run(label: 'initial' | 'periodic'): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.inFlight !== undefined) return this.inFlight;
    const work = this.sweeper.sweep()
      .then(() => undefined)
      .catch((err: unknown) => {
        log.warn(label === 'initial' ? 'initial retention sweep failed' : 'retention sweep failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      })
      .finally(() => {
        if (this.inFlight === work) this.inFlight = undefined;
      });
    this.inFlight = work;
    return work;
  }

  static start(exec: SqlExecutor, intervalMs: number, policy: Partial<RetentionPolicy>): PeriodicSweeper {
    const handle = new PeriodicSweeper(new RetentionSweeper(exec, policy), intervalMs);
    // Initial sweep immediately (boot), then on the interval. A slow sweep
    // is coalesced rather than overlapped by subsequent timer ticks.
    void handle.run('initial');
    handle.timer = setInterval(() => {
      void handle.run('periodic');
    }, intervalMs);
    // Don't hold the process open just for the sweeper (unref'd timer).
    handle.timer.unref();
    return handle;
  }

  /** Stop future ticks and wait until the active sweep has released the DB. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    await this.inFlight;
  }
}
