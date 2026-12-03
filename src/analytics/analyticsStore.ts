/**
 * Analytics metric store (issue #43 / Batch 5 §D).
 *
 * User-owned metric records with full provenance. Live LinkedIn API
 * metrics are NOT durably stored here by design: LinkedIn's
 * data-storage rules cap member social-activity data at 48 hours, and
 * the integration has no approved analytics product anyway (see
 * docs/batch5-api-feasibility.md). Every row therefore records either
 *  - dataOrigin 'user-supplied': the user imported/reported the number,
 *    provenance says where they say it came from, or
 *  - dataOrigin 'calculated': the number was DERIVED locally from other
 *    user-supplied rows (e.g. a total); it is never presented as an
 *    actual LinkedIn-reported metric.
 */
import { randomUUID } from 'node:crypto';
import type { SqlExecutor } from '../storage/sqlExecutor.js';
import { createLogger } from '../observability/logger.js';

const log = createLogger('analytics:store');

export const METRIC_KEY_MAX = 100;
export const METRIC_VALUE_ABS_MAX = 1e12;
export const METRIC_FOR_MAX = 200;
export const METRIC_NOTE_MAX = 500;
export const ANALYTICS_PAGE_MAX = 100;

export class AnalyticsError extends Error {
  constructor(
    message: string,
    readonly code: 'invalid-input' | 'not-found',
  ) {
    super(message);
    this.name = 'AnalyticsError';
  }
}

export interface MetricProvenance {
  readonly source: string;
  readonly importedAt: string;
  readonly sourceUrl?: string | undefined;
  readonly note?: string | undefined;
}

export interface MetricRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly userId: string;
  readonly metricKey: string;
  readonly value: number;
  /** What the number refers to (e.g. 'urn:li:share:123' or 'profile'). */
  readonly recordedFor: string;
  readonly dataOrigin: 'user-supplied' | 'calculated';
  readonly provenance: MetricProvenance | null;
  readonly createdAt: string;
}

export interface NewMetric {
  readonly tenantId: string;
  readonly userId: string;
  readonly metricKey: string;
  readonly value: number;
  readonly recordedFor: string;
  readonly dataOrigin: 'user-supplied' | 'calculated';
  readonly provenance?: Readonly<MetricProvenance> | undefined;
}

interface MetricRow {
  id: string; tenant_id: string; user_id: string; metric_key: string; value: number;
  recorded_for: string; data_origin: string; provenance: string; created_at: string;
}

const METRIC_KEY_PATTERN = /^[a-z0-9_.:-]{1,100}$/;

export class SqlAnalyticsStore {
  constructor(private readonly exec: SqlExecutor) {}

  async record(input: NewMetric, nowIso: string, id = randomUUID()): Promise<MetricRecord> {
    validateNewMetric(input);
    await this.exec.execute({
      sql: `INSERT INTO analytics_metrics (id, tenant_id, user_id, metric_key, value, recorded_for, data_origin, provenance, created_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      params: [
        id, input.tenantId, input.userId, input.metricKey, input.value,
        input.recordedFor, input.dataOrigin,
        JSON.stringify(input.provenance ?? null), nowIso,
      ],
    });
    const got = await this.get(input.tenantId, input.userId, id);
    if (got === null) throw new AnalyticsError('Metric insert did not persist.', 'invalid-input');
    return got;
  }

  /** Atomic import: every row is validated before any insert, and the batch commits or rolls back as one unit. */
  async recordBatch(inputs: readonly NewMetric[], nowIso: string): Promise<MetricRecord[]> {
    if (inputs.length < 1 || inputs.length > ANALYTICS_PAGE_MAX) {
      throw new AnalyticsError(`Metric import must contain 1..${String(ANALYTICS_PAGE_MAX)} rows.`, 'invalid-input');
    }
    for (const input of inputs) validateNewMetric(input);
    const rows = inputs.map((input) => ({
      id: randomUUID(),
      input,
      provenance: JSON.stringify(input.provenance ?? null),
    }));
    await this.exec.with(async (tx) => {
      for (const row of rows) {
        await tx.execute({
          sql: `INSERT INTO analytics_metrics (id, tenant_id, user_id, metric_key, value, recorded_for, data_origin, provenance, created_at)
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          params: [row.id, row.input.tenantId, row.input.userId, row.input.metricKey, row.input.value,
            row.input.recordedFor, row.input.dataOrigin, row.provenance, nowIso],
        });
      }
    });
    return rows.map((row) => ({
      id: row.id,
      tenantId: row.input.tenantId,
      userId: row.input.userId,
      metricKey: row.input.metricKey,
      value: row.input.value,
      recordedFor: row.input.recordedFor,
      dataOrigin: row.input.dataOrigin,
      provenance: row.input.provenance ?? null,
      createdAt: nowIso,
    }));
  }

  async get(tenantId: string, userId: string, id: string): Promise<MetricRecord | null> {
    const rows = await this.exec.query({
      sql: `SELECT * FROM analytics_metrics WHERE id = $1 AND tenant_id = $2 AND user_id = $3`,
      params: [id, tenantId, userId],
    });
    const r = rows[0] as unknown as MetricRow | undefined;
    return r === undefined ? null : rowToMetric(r);
  }

  /** Keyset list (created_at DESC, id DESC) for the owner, optional key filter. */
  async list(
    tenantId: string,
    userId: string,
    opts: { limit?: number; metricKey?: string } = {},
  ): Promise<{ metrics: MetricRecord[] }> {
    const limit = Math.max(1, Math.min(opts.limit ?? 50, ANALYTICS_PAGE_MAX));
    const params: unknown[] = [tenantId, userId];
    let where = '';
    if (opts.metricKey !== undefined) {
      params.push(opts.metricKey);
      where = ` AND metric_key = $${String(params.length)}`;
    }
    params.push(limit);
    const limitIdx = params.length;
    const rows = await this.exec.query({
      sql: `SELECT * FROM analytics_metrics WHERE tenant_id = $1 AND user_id = $2${where}
            ORDER BY created_at DESC, id DESC LIMIT $${String(limitIdx)}`,
      params,
    });
    return { metrics: rows.map((r) => rowToMetric(r as unknown as MetricRow)) };
  }

  /** Sum of a metric over the owner's user-supplied rows — a CALCULATED
   * aggregate, always labeled as such by the caller. */
  async aggregate(tenantId: string, userId: string, metricKey: string): Promise<{ sum: number; count: number }> {
    if (!METRIC_KEY_PATTERN.test(metricKey)) {
      throw new AnalyticsError('Metric key must be lowercase letters/digits/_./:/- (max 100).', 'invalid-input');
    }
    const rows = await this.exec.query({
      sql: `SELECT COALESCE(SUM(value), 0) AS sum, COUNT(*) AS count FROM analytics_metrics
            WHERE tenant_id = $1 AND user_id = $2 AND metric_key = $3 AND data_origin = 'user-supplied'`,
      params: [tenantId, userId, metricKey],
    });
    return { sum: Number(rows[0]?.sum ?? 0), count: Number(rows[0]?.count ?? 0) };
  }

  /**
   * Period summary + previous-period comparison (issue #43 — "historical
   * comparison, summaries, structured reporting"): sums a metric over
   * [fromIso, toIso) and over the equally-sized window immediately
   * before it, returning both plus the delta. Pure arithmetic over the
   * owner's user-supplied rows — CALCULATED, never an actual
   * LinkedIn-reported number, and the tool layer labels it as such.
   */
  async summary(
    tenantId: string,
    userId: string,
    metricKey: string,
    fromIso: string,
    toIso: string,
  ): Promise<{
    current: { sum: number; count: number; from: string; to: string };
    previous: { sum: number; count: number; from: string; to: string };
    delta: number;
  }> {
    if (!METRIC_KEY_PATTERN.test(metricKey)) {
      throw new AnalyticsError('Metric key must be lowercase letters/digits/_./:/- (max 100).', 'invalid-input');
    }
    const fromMs = Date.parse(fromIso);
    const toMs = Date.parse(toIso);
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) {
      throw new AnalyticsError('Period must be [from, to) with to > from (ISO-8601 timestamps).', 'invalid-input');
    }
    const span = toMs - fromMs;
    const prevFromMs = fromMs - span;
    const fmt = (ms: number): string => new Date(ms).toISOString();
    const both = await this.exec.query({
      sql: `SELECT
              COALESCE(SUM(CASE WHEN created_at >= $3 AND created_at < $4 THEN value END), 0) AS cur_sum,
              COUNT(CASE WHEN created_at >= $3 AND created_at < $4 THEN 1 END) AS cur_count,
              COALESCE(SUM(CASE WHEN created_at >= $5 AND created_at < $3 THEN value END), 0) AS prev_sum,
              COUNT(CASE WHEN created_at >= $5 AND created_at < $3 THEN 1 END) AS prev_count
            FROM analytics_metrics
            WHERE tenant_id = $1 AND user_id = $2 AND metric_key = $6 AND data_origin = 'user-supplied'`,
      params: [tenantId, userId, fromIso, toIso, fmt(prevFromMs), metricKey],
    });
    const r = (both[0] ?? {}) as { cur_sum?: unknown; cur_count?: unknown; prev_sum?: unknown; prev_count?: unknown };
    const curSum = Number(r.cur_sum ?? 0);
    const prevSum = Number(r.prev_sum ?? 0);
    return {
      current: { sum: curSum, count: Number(r.cur_count ?? 0), from: fromIso, to: toIso },
      previous: { sum: prevSum, count: Number(r.prev_count ?? 0), from: fmt(prevFromMs), to: fromIso },
      delta: curSum - prevSum,
    };
  }

  async delete(tenantId: string, userId: string, id: string): Promise<boolean> {
    const affected = await this.exec.execute({
      sql: `DELETE FROM analytics_metrics WHERE id = $1 AND tenant_id = $2 AND user_id = $3`,
      params: [id, tenantId, userId],
    });
    return affected === 1;
  }
}

function validateNewMetric(input: NewMetric): void {
  if (!METRIC_KEY_PATTERN.test(input.metricKey)) {
    throw new AnalyticsError('Metric key must be lowercase letters/digits/_./:/- (max 100).', 'invalid-input');
  }
  if (!Number.isFinite(input.value) || Math.abs(input.value) > METRIC_VALUE_ABS_MAX) {
    throw new AnalyticsError('Metric value must be a finite number within bounds.', 'invalid-input');
  }
  if (input.recordedFor.length === 0 || input.recordedFor.length > METRIC_FOR_MAX) {
    throw new AnalyticsError(`Recorded-for must be 1..${String(METRIC_FOR_MAX)} characters.`, 'invalid-input');
  }
  if (input.tenantId.length === 0 || input.userId.length === 0) {
    throw new AnalyticsError('Analytics ownership identifiers are required.', 'invalid-input');
  }
  if (input.dataOrigin === 'user-supplied' && (input.provenance === undefined || input.provenance.source.trim().length === 0)) {
    throw new AnalyticsError('User-supplied metrics must carry provenance (source).', 'invalid-input');
  }
  if (input.provenance?.note !== undefined && input.provenance.note.length > METRIC_NOTE_MAX) {
    throw new AnalyticsError(`Provenance note must be at most ${String(METRIC_NOTE_MAX)} characters.`, 'invalid-input');
  }
}

function rowToMetric(r: MetricRow): MetricRecord {
  let provenance: MetricProvenance | null = null;
  try {
    const parsed = JSON.parse(r.provenance) as MetricProvenance | null;
    if (parsed !== null && typeof parsed === 'object') provenance = parsed;
  } catch {
    log.warn('metric provenance unparseable; treated as absent', { id: r.id });
  }
  return {
    id: r.id, tenantId: r.tenant_id, userId: r.user_id,
    metricKey: r.metric_key, value: r.value,
    recordedFor: r.recorded_for,
    dataOrigin: r.data_origin === 'calculated' ? 'calculated' : 'user-supplied',
    provenance, createdAt: r.created_at,
  };
}
