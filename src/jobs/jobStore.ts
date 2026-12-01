/**
 * Persistent job store (issue #42 / Batch 4 §C).
 *
 * User-owned job records with provenance, deduplication, status stages,
 * append-only notes, follow-up deadlines, user documents and export.
 * Follows the persistent-store conventions (ADR-018): every query
 * filters by tenant_id + user_id (isolation at the storage boundary),
 * ISO timestamps, typed errors for the MCP layer.
 *
 * Deduplication: sha256 over (tenant, user, normalized source URL) —
 * the DB-level UNIQUE index turns a duplicate save into a typed
 * conflict (no SELECT-then-INSERT race: two concurrent saves of the
 * same URL cannot both succeed).
 *
 * Status stages (deliberately flat and practical — the issue forbids
 * 'unnecessary workflow complexity'):
 *   saved -> researching -> preparing -> applied -> closed
 * (any forward/backward transition among these five is allowed — the
 * user manages their own pipeline; invalid stage names are rejected).
 */
import { createHash, randomUUID } from 'node:crypto';
import type { SqlExecutor } from '../storage/sqlExecutor.js';
import { createLogger } from '../observability/logger.js';

const log = createLogger('jobs:store');

export const JOB_STATUSES = ['saved', 'researching', 'preparing', 'applied', 'closed'] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

export const JOB_NOTE_MAX = 2000;
export const JOB_TITLE_MAX = 200;
export const JOB_COMPANY_MAX = 200;
export const JOB_LABEL_MAX = 200;
export const JOB_DOC_MAX = 20_000;
export const JOBS_PAGE_MAX = 100;

export class JobError extends Error {
  constructor(
    message: string,
    readonly code:
      | 'invalid-input'
      | 'not-found'
      | 'duplicate'
      | 'conflict',
  ) {
    super(message);
    this.name = 'JobError';
  }
}

export interface JobProvenance {
  sourceName: string;
  provider: string;
  sourceUrl: string;
  retrievedAt: string;
  dataOrigin: 'external-fetch' | 'user-supplied';
  providerLimitations: string;
}

export interface JobRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly userId: string;
  readonly title: string;
  readonly company: string | null;
  readonly sourceUrl: string;
  readonly sourceProvider: string;
  readonly status: JobStatus;
  readonly notes: JobNote[];
  readonly followUpAt: string | null;
  readonly provenance: JobProvenance | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface JobNote {
  readonly at: string;
  readonly note: string;
}

export interface JobDocument {
  readonly id: string;
  readonly jobId: string;
  readonly kind: 'note' | 'resume' | 'cover-letter' | 'checklist' | 'reference' | 'other';
  readonly label: string;
  readonly content: string;
  readonly createdAt: string;
}

export interface NewJob {
  readonly tenantId: string;
  readonly userId: string;
  readonly title: string;
  readonly company?: string | undefined;
  readonly sourceUrl: string;
  readonly sourceProvider?: string | undefined;
  readonly provenance?: Readonly<JobProvenance> | undefined;
  readonly followUpAt?: string | undefined;
}

function dedupHash(tenantId: string, userId: string, sourceUrl: string): string {
  let u: URL;
  try {
    u = new URL(sourceUrl);
  } catch {
    throw new JobError('Job source URL must be a valid absolute http(s) URL.', 'invalid-input');
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw new JobError('Job source URL must be http(s).', 'invalid-input');
  }
  // Normalization for dedup: default ports dropped, empty-hash dropped,
  // trailing slash on root dropped — case preserved for host per RFC.
  const norm = `${u.protocol}//${u.hostname.toLowerCase()}${u.port === '80' || u.port === '443' || u.port === '' ? '' : `:${u.port}`}${u.pathname.replace(/\/$/, '')}${u.search}`;
  return createHash('sha256').update(`${tenantId}\u0001${userId}\u0001${norm}`).digest('hex');
}

function assertJobInput(input: NewJob): void {
  if (input.title.trim().length === 0 || input.title.length > JOB_TITLE_MAX) {
    throw new JobError(`Job title must be 1..${String(JOB_TITLE_MAX)} characters.`, 'invalid-input');
  }
  if (input.company !== undefined && input.company.length > JOB_COMPANY_MAX) {
    throw new JobError(`Job company must be at most ${String(JOB_COMPANY_MAX)} characters.`, 'invalid-input');
  }
  if (input.tenantId.length === 0 || input.userId.length === 0) {
    throw new JobError('Job ownership identifiers are required.', 'invalid-input');
  }
}

interface JobRow {
  id: string; tenant_id: string; user_id: string; title: string; company: string | null;
  source_url: string; source_provider: string; status: string; stage_notes: string;
  follow_up_at: string | null; research_provenance: string; dedup_hash: string;
  created_at: string; updated_at: string;
}

export class SqlJobStore {
  constructor(private readonly exec: SqlExecutor) {}

  async create(input: NewJob, nowIso: string, id = randomUUID()): Promise<JobRecord> {
    assertJobInput(input);
    const hash = dedupHash(input.tenantId, input.userId, input.sourceUrl);
    try {
      await this.exec.execute({
        sql: `INSERT INTO jobs (id, tenant_id, user_id, title, company, source_url, source_provider,
                status, stage_notes, follow_up_at, research_provenance, dedup_hash, created_at, updated_at)
              VALUES ($1, $2, $3, $4, $5, $6, $7, 'saved', '[]', $8, $9, $10, $11, $11)`,
        params: [
          id, input.tenantId, input.userId, input.title.trim(), input.company ?? null,
          input.sourceUrl, input.sourceProvider ?? 'user-supplied',
          input.followUpAt ?? null,
          JSON.stringify(input.provenance ?? null),
          hash, nowIso,
        ],
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/UNIQUE constraint failed|idx_jobs_dedup|duplicate key value/i.test(msg)) {
        throw new JobError('A job record for this source URL already exists (deduplicated).', 'duplicate');
      }
      throw err;
    }
    const got = await this.get(input.tenantId, input.userId, id);
    if (got === null) throw new JobError('Job insert did not persist.', 'conflict');
    return got;
  }

  async get(tenantId: string, userId: string, id: string): Promise<JobRecord | null> {
    const rows = await this.exec.query({
      sql: `SELECT * FROM jobs WHERE id = $1 AND tenant_id = $2 AND user_id = $3`,
      params: [id, tenantId, userId],
    });
    const r = rows[0] as unknown as JobRow | undefined;
    return r === undefined ? null : rowToJob(r);
  }

  /** Keyset pagination over (updated_at DESC, id DESC) — same contract
   * and cursor safety as drafts (owner-bound, versioned, fail-closed). */
  async list(
    tenantId: string,
    userId: string,
    opts: { limit?: number; cursor?: string; status?: JobStatus; query?: string } = {},
  ): Promise<{ jobs: JobRecord[]; nextCursor: string | null }> {
    const limit = Math.max(1, Math.min(opts.limit ?? 20, JOBS_PAGE_MAX));
    const cursor = opts.cursor !== undefined && opts.cursor !== '' ? decodeJobCursor(opts.cursor, tenantId, userId) : null;
    const fixedParams: unknown[] = [tenantId, userId];
    let where = '';
    if (cursor !== null) {
      where += ' AND (updated_at < $3 OR (updated_at = $3 AND id < $4))';
      fixedParams.push(cursor.updatedAt, cursor.id);
    }
    if (opts.status !== undefined) {
      where += ` AND status = $${String(fixedParams.length + 1)}`;
      fixedParams.push(opts.status);
    }
    // Text search (issue #42 — "search and filtering of stored jobs"):
    // case-insensitive substring over title/company — the two fields the
    // user manages. LOWER() on both sides makes it dialect-portable
    // (Postgres LIKE is case-sensitive, SQLite's is not). Parameterized,
    // never string-concatenated (SQL injection); stored records only
    // (never presented as live search).
    if (opts.query !== undefined && opts.query.trim() !== '') {
      where += ` AND (LOWER(title) LIKE $${String(fixedParams.length + 1)} OR LOWER(COALESCE(company, '')) LIKE $${String(fixedParams.length + 1)})`;
      fixedParams.push(`%${opts.query.trim().toLowerCase()}%`);
    }
    const finalSql = `SELECT * FROM jobs WHERE tenant_id = $1 AND user_id = $2${where}
                      ORDER BY updated_at DESC, id DESC LIMIT ${String(limit + 1)}`;
    const rows = await this.exec.query({ sql: finalSql, params: fixedParams });
    const page = rows.map((r) => rowToJob(r as unknown as JobRow));
    let nextCursor: string | null = null;
    if (page.length > limit) {
      page.length = limit;
      const last: JobRecord | undefined = page[limit - 1];
      if (last !== undefined) {
        nextCursor = encodeJobCursor(tenantId, userId, last.updatedAt, last.id);
      }
    }
    return { jobs: page, nextCursor };
  }

  /** Stage/status transition (user-managed pipeline). */
  async setStatus(tenantId: string, userId: string, id: string, status: JobStatus, nowIso: string): Promise<JobRecord> {
    if (!JOB_STATUSES.includes(status)) {
      throw new JobError(`Job status must be one of: ${JOB_STATUSES.join(', ')}.`, 'invalid-input');
    }
    const affected = await this.exec.execute({
      sql: `UPDATE jobs SET status = $1, updated_at = $2 WHERE id = $3 AND tenant_id = $4 AND user_id = $5`,
      params: [status, nowIso, id, tenantId, userId],
    });
    if (affected === 0) {
      throw new JobError('Job not found for this owner.', 'not-found');
    }
    const got = await this.get(tenantId, userId, id);
    if (got === null) throw new JobError('Job not found for this owner.', 'not-found');
    return got;
  }

  /** Append-only note (audit-friendly: history is never rewritten). */
  async addNote(tenantId: string, userId: string, id: string, note: string, nowIso: string): Promise<JobRecord> {
    if (note.trim().length === 0 || note.length > JOB_NOTE_MAX) {
      throw new JobError(`Job note must be 1..${String(JOB_NOTE_MAX)} characters.`, 'invalid-input');
    }
    const current = await this.get(tenantId, userId, id);
    if (current === null) {
      throw new JobError('Job not found for this owner.', 'not-found');
    }
    const notes = [...current.notes, { at: nowIso, note: note.trim() }];
    const affected = await this.exec.execute({
      sql: `UPDATE jobs SET stage_notes = $1, updated_at = $2
            WHERE id = $3 AND tenant_id = $4 AND user_id = $5 AND stage_notes = $6`,
      params: [JSON.stringify(notes), nowIso, id, tenantId, userId, JSON.stringify(current.notes)],
    });
    if (affected === 0) {
      // Two racing note-appends: retry once with fresh state.
      log.warn('note append raced; retrying once', { id });
      const fresh = await this.get(tenantId, userId, id);
      if (fresh === null) {
        throw new JobError('Job not found for this owner.', 'not-found');
      }
      const retryNotes = [...fresh.notes, { at: nowIso, note: note.trim() }];
      await this.exec.execute({
        sql: `UPDATE jobs SET stage_notes = $1, updated_at = $2 WHERE id = $3 AND tenant_id = $4 AND user_id = $5`,
        params: [JSON.stringify(retryNotes), nowIso, id, tenantId, userId],
      });
    }
    const got = await this.get(tenantId, userId, id);
    if (got === null) throw new JobError('Job not found for this owner.', 'not-found');
    return got;
  }

  /** Follow-up deadline (ISO date) or null to clear. */
  async setFollowUp(tenantId: string, userId: string, id: string, followUpAt: string | null, nowIso: string): Promise<JobRecord> {
    if (followUpAt !== null && (Number.isNaN(Date.parse(followUpAt)) || followUpAt.length > 32)) {
      throw new JobError('Follow-up date must be a valid ISO date string.', 'invalid-input');
    }
    const affected = await this.exec.execute({
      sql: `UPDATE jobs SET follow_up_at = $1, updated_at = $2 WHERE id = $3 AND tenant_id = $4 AND user_id = $5`,
      params: [followUpAt, nowIso, id, tenantId, userId],
    });
    if (affected === 0) {
      throw new JobError('Job not found for this owner.', 'not-found');
    }
    const got = await this.get(tenantId, userId, id);
    if (got === null) throw new JobError('Job not found for this owner.', 'not-found');
    return got;
  }

  // ---- documents (user-owned prep material) ---- //

  async addDocument(
    tenantId: string,
    userId: string,
    jobId: string,
    doc: { kind: JobDocument['kind']; label: string; content?: string | undefined },
    nowIso: string,
    id = randomUUID(),
  ): Promise<JobDocument> {
    const job = await this.get(tenantId, userId, jobId);
    if (job === null) {
      throw new JobError('Job not found for this owner.', 'not-found');
    }
    const label = doc.label.trim();
    if (label.length === 0 || label.length > JOB_LABEL_MAX) {
      throw new JobError(`Document label must be 1..${String(JOB_LABEL_MAX)} characters.`, 'invalid-input');
    }
    const content = doc.content ?? '';
    if (content.length > JOB_DOC_MAX) {
      throw new JobError(`Document content must be at most ${String(JOB_DOC_MAX)} characters.`, 'invalid-input');
    }
    await this.exec.execute({
      sql: `INSERT INTO job_documents (id, tenant_id, user_id, job_id, kind, label, content, created_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      params: [id, tenantId, userId, jobId, doc.kind, label, content, nowIso],
    });
    await this.exec.execute({
      sql: `UPDATE jobs SET updated_at = $1 WHERE id = $2 AND tenant_id = $3 AND user_id = $4`,
      params: [nowIso, jobId, tenantId, userId],
    });
    return { id, jobId, kind: doc.kind, label, content, createdAt: nowIso };
  }

  async listDocuments(tenantId: string, userId: string, jobId: string): Promise<JobDocument[]> {
    const job = await this.get(tenantId, userId, jobId);
    if (job === null) {
      throw new JobError('Job not found for this owner.', 'not-found');
    }
    const rows = await this.exec.query({
      sql: `SELECT id, job_id, kind, label, content, created_at FROM job_documents
            WHERE tenant_id = $1 AND user_id = $2 AND job_id = $3 ORDER BY created_at ASC, id ASC`,
      params: [tenantId, userId, jobId],
    });
    return rows.map((r) => {
      const row = r as unknown as { id: string; job_id: string; kind: string; label: string; content: string; created_at: string };
      return {
        id: row.id, jobId: row.job_id,
        kind: row.kind as JobDocument['kind'],
        label: row.label, content: row.content, createdAt: row.created_at,
      };
    });
  }

  async deleteDocument(tenantId: string, userId: string, jobId: string, docId: string): Promise<boolean> {
    const affected = await this.exec.execute({
      sql: `DELETE FROM job_documents WHERE id = $1 AND tenant_id = $2 AND user_id = $3 AND job_id = $4`,
      params: [docId, tenantId, userId, jobId],
    });
    return affected === 1;
  }

  /** Full export (jobs + documents) for the owner — used by the export tool. */
  async exportAll(tenantId: string, userId: string): Promise<{ jobs: JobRecord[]; documents: JobDocument[] }> {
    const all: JobRecord[] = [];
    let cursor: string | null = null;
    // bounded pagination loop with a hard cap (100 pages * 100 rows).
    for (let i = 0; i < 100; i++) {
      const req: { limit: number; cursor?: string } = cursor === null
        ? { limit: JOBS_PAGE_MAX }
        : { limit: JOBS_PAGE_MAX, cursor };
      const page = await this.list(tenantId, userId, req);
      all.push(...page.jobs);
      cursor = page.nextCursor;
      if (cursor === null) break;
    }
    const docs: JobDocument[] = [];
    for (const j of all) {
      docs.push(...await this.listDocuments(tenantId, userId, j.id));
    }
    return { jobs: all, documents: docs };
  }

  /** Delete a job + its documents (owner-only, hard delete). */
  async delete(tenantId: string, userId: string, id: string): Promise<boolean> {
    await this.exec.execute({
      sql: `DELETE FROM job_documents WHERE job_id = $1 AND tenant_id = $2 AND user_id = $3`,
      params: [id, tenantId, userId],
    });
    const affected = await this.exec.execute({
      sql: `DELETE FROM jobs WHERE id = $1 AND tenant_id = $2 AND user_id = $3`,
      params: [id, tenantId, userId],
    });
    return affected === 1;
  }
}

// ---- row mapping ---- //

function rowToJob(r: JobRow): JobRecord {
  let notes: JobNote[] = [];
  try {
    const parsed = JSON.parse(r.stage_notes) as JobNote[];
    if (Array.isArray(parsed)) notes = parsed;
  } catch {
    log.warn('job stage_notes unparseable; treated as empty', { id: r.id });
  }
  let provenance: JobProvenance | null = null;
  try {
    const parsed = JSON.parse(r.research_provenance) as JobProvenance | null;
    if (parsed !== null && typeof parsed === 'object') provenance = parsed;
  } catch {
    log.warn('job provenance unparseable; treated as absent', { id: r.id });
  }
  // Timestamp normalization (dialect parity): PostgreSQL timestamptz
  // round-trips as a JS Date-toString()-style representation, while
  // SQLite stores exactly what we wrote. Normalizing to strict ISO here
  // keeps returned records stable AND makes the keyset cursor's
  // (updated_at, id) tuple round-trip identically on both dialects —
  // the cursor comparison is then a plain ISO string comparison.
  const iso = (v: string): string => {
    const t = Date.parse(v);
    return Number.isNaN(t) ? v : new Date(t).toISOString();
  };
  return {
    id: r.id, tenantId: r.tenant_id, userId: r.user_id,
    title: r.title, company: r.company, sourceUrl: r.source_url,
    sourceProvider: r.source_provider,
    status: r.status as JobStatus,
    // follow_up_at stays AS STORED: callers supply plain dates
    // ('2026-12-15') or full ISO stamps; rewriting them would corrupt
    // the user's chosen semantics. Only the DB-managed lifecycle
    // timestamps are normalized.
    notes, followUpAt: r.follow_up_at, provenance,
    createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
  };
}

// ---- cursor (owner-bound keyset, fail-closed — same discipline as drafts) ---- //

const JOB_CURSOR_PREFIX = 'j1:';

function encodeJobCursor(tenantId: string, userId: string, updatedAt: string, id: string): string {
  const payload = `${tenantId}\u0001${userId}\u0001${updatedAt}\u0001${id}`;
  return `${JOB_CURSOR_PREFIX}${Buffer.from(payload, 'utf8').toString('base64url')}`;
}

function decodeJobCursor(raw: string, tenantId: string, userId: string): { updatedAt: string; id: string } {
  if (!raw.startsWith(JOB_CURSOR_PREFIX)) {
    throw new JobError('Malformed job cursor (unrecognized format).', 'invalid-input');
  }
  let payload: string;
  try {
    payload = Buffer.from(raw.slice(JOB_CURSOR_PREFIX.length), 'base64url').toString('utf8');
  } catch {
    throw new JobError('Malformed job cursor (bad encoding).', 'invalid-input');
  }
  const parts = payload.split('\u0001');
  if (parts.length !== 4) {
    throw new JobError('Malformed job cursor (bad shape).', 'invalid-input');
  }
  const [cTenant, cUser, updatedAt, id] = parts as [string, string, string, string];
  if (cTenant.length === 0 || cUser.length === 0 || updatedAt.length === 0 || id.length === 0) {
    throw new JobError('Malformed job cursor (empty field).', 'invalid-input');
  }
  if (cTenant !== tenantId || cUser !== userId) {
    // A cursor from another owner is not just invalid — it is a cross-
    // account pagination attempt; treat as malformed, never disclose why.
    throw new JobError('Malformed job cursor.', 'invalid-input');
  }
  return { updatedAt, id };
}
