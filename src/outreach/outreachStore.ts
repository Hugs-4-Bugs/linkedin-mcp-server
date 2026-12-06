/** Tenant-scoped prospect and manual outreach workflow store (issue #59). */
import { createHash, randomUUID } from 'node:crypto';
import type { SqlExecutor } from '../storage/sqlExecutor.js';

export const PROSPECT_STAGES = ['discovered', 'qualified', 'drafted', 'approved', 'handed_off', 'replied', 'meeting', 'won', 'lost'] as const;
export type ProspectStage = (typeof PROSPECT_STAGES)[number];
export const OUTREACH_CHANNELS = ['email', 'linkedin-manual'] as const;
export type OutreachChannel = (typeof OUTREACH_CHANNELS)[number];
export const OUTREACH_DRAFT_STATES = ['draft', 'reviewed', 'approved', 'handed_off'] as const;
export type OutreachDraftState = (typeof OUTREACH_DRAFT_STATES)[number];

export class OutreachError extends Error {
  constructor(message: string, readonly code: 'invalid-input' | 'not-found' | 'duplicate' | 'conflict') {
    super(message);
    this.name = 'OutreachError';
  }
}

export interface ProspectInput {
  readonly tenantId: string;
  readonly userId: string;
  readonly companyName: string;
  readonly website: string;
  readonly sourceUrl: string;
  readonly sourceName: string;
  readonly retrievedAt: string;
}
export interface ProspectRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly userId: string;
  readonly companyName: string;
  readonly website: string;
  readonly stage: ProspectStage;
  readonly qualificationScore: number | null;
  readonly notes: string;
  readonly nextFollowUpAt: string | null;
  readonly sourceUrl: string;
  readonly sourceName: string;
  readonly retrievedAt: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}
export interface OutreachDraftRecord {
  readonly id: string;
  readonly prospectId: string;
  readonly channel: OutreachChannel;
  readonly subject: string | null;
  readonly body: string;
  readonly status: OutreachDraftState;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface ProspectRow {
  id: string; tenant_id: string; user_id: string; company_name: string; website: string;
  stage: string; qualification_score: number | null; notes: string; next_follow_up_at: string | null;
  source_url: string; source_name: string; retrieved_at: string; created_at: string; updated_at: string;
}
interface DraftRow {
  id: string; prospect_id: string; channel: string; subject: string | null; body: string;
  status: string; version: number; created_at: string; updated_at: string;
}

const LINKEDIN_MEMBER_REFERENCE = /(?:urn:li:person:[A-Za-z0-9_-]+|(?:https?:\/\/)?(?:[a-z0-9-]+\.)*(?:linkedin\.com|linkedin\.cn|licdn\.com|lnkd\.in)(?:[\/:?#]|$))/i;

function containsLinkedInMemberReference(value: string): boolean {
  return LINKEDIN_MEMBER_REFERENCE.test(value);
}

function safeHttpUrl(raw: string, label: string): URL {
  let url: URL;
  try { url = new URL(raw); } catch { throw new OutreachError(`${label} must be an absolute http(s) URL.`, 'invalid-input'); }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username !== '' || url.password !== '') {
    throw new OutreachError(`${label} must be an http(s) URL without embedded credentials.`, 'invalid-input');
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (['linkedin.com', 'linkedin.cn', 'licdn.com', 'lnkd.in'].some((domain) => host === domain || host.endsWith(`.${domain}`))) {
    throw new OutreachError(`${label} cannot reference LinkedIn-owned pages; prospecting must use independently sourced company-level data, never LinkedIn member data.`, 'invalid-input');
  }
  return url;
}
function domainHash(input: ProspectInput): string {
  const url = safeHttpUrl(input.website, 'Website');
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  return createHash('sha256').update(`${input.tenantId}\u0001${input.userId}\u0001${host}`).digest('hex');
}
function validateProspect(input: ProspectInput): void {
  if (!input.tenantId || !input.userId || input.companyName.trim().length < 1 || input.companyName.length > 200 || containsLinkedInMemberReference(input.companyName)) {
    throw new OutreachError('Tenant, user and a 1..200 character company name are required.', 'invalid-input');
  }
  if (input.sourceName.trim().length < 1 || input.sourceName.length > 200 || /linkedin/i.test(input.sourceName)) {
    throw new OutreachError('Source name must be 1..200 characters and cannot identify LinkedIn as the source.', 'invalid-input');
  }
  safeHttpUrl(input.website, 'Website');
  safeHttpUrl(input.sourceUrl, 'Source URL');
  if (!Number.isFinite(Date.parse(input.retrievedAt))) throw new OutreachError('retrievedAt must be a valid timestamp.', 'invalid-input');
}

function prospectFromRow(r: ProspectRow): ProspectRecord {
  return {
    id: r.id, tenantId: r.tenant_id, userId: r.user_id, companyName: r.company_name, website: r.website,
    stage: r.stage as ProspectStage, qualificationScore: r.qualification_score ?? null,
    notes: r.notes, nextFollowUpAt: r.next_follow_up_at, sourceUrl: r.source_url, sourceName: r.source_name,
    retrievedAt: r.retrieved_at, createdAt: r.created_at, updatedAt: r.updated_at,
  };
}
function draftFromRow(r: DraftRow): OutreachDraftRecord {
  return { id: r.id, prospectId: r.prospect_id, channel: r.channel as OutreachChannel, subject: r.subject,
    body: r.body, status: r.status as OutreachDraftState, version: r.version,
    createdAt: r.created_at, updatedAt: r.updated_at };
}

export class SqlOutreachStore {
  constructor(private readonly exec: SqlExecutor) {}

  async upsertProspect(input: ProspectInput, nowIso: string): Promise<{ prospect: ProspectRecord; created: boolean }> {
    validateProspect(input);
    const hash = domainHash(input);
    return this.exec.with(async (tx) => {
      const existing = await tx.query({
        sql: 'SELECT id FROM outreach_prospects WHERE tenant_id = $1 AND user_id = $2 AND domain_hash = $3',
        params: [input.tenantId, input.userId, hash],
      });
      const rows = await tx.query({
        sql: `INSERT INTO outreach_prospects
              (id, tenant_id, user_id, company_name, website, domain_hash, source_url, source_name, retrieved_at, created_at, updated_at)
              VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10)
              ON CONFLICT (tenant_id, user_id, domain_hash) DO UPDATE SET
                company_name = excluded.company_name, website = excluded.website,
                source_url = excluded.source_url, source_name = excluded.source_name,
                retrieved_at = excluded.retrieved_at, updated_at = excluded.updated_at
              RETURNING *`,
        params: [randomUUID(), input.tenantId, input.userId, input.companyName.trim(), input.website,
          hash, input.sourceUrl, input.sourceName.trim(), new Date(input.retrievedAt).toISOString(), nowIso],
      });
      const row = rows[0] as unknown as ProspectRow | undefined;
      if (row === undefined) throw new OutreachError('Prospect upsert did not return a row.', 'conflict');
      await this.insertEvent(tx, row.id, input.tenantId, input.userId, existing.length === 0 ? 'prospect-created' : 'prospect-refreshed', { sourceName: input.sourceName }, nowIso);
      return { prospect: prospectFromRow(row), created: existing.length === 0 };
    });
  }

  async getProspect(tenantId: string, userId: string, id: string): Promise<ProspectRecord> {
    const rows = await this.exec.query({
      sql: 'SELECT * FROM outreach_prospects WHERE id = $1 AND tenant_id = $2 AND user_id = $3',
      params: [id, tenantId, userId],
    });
    const row = rows[0] as unknown as ProspectRow | undefined;
    if (row === undefined) throw new OutreachError('Prospect not found.', 'not-found');
    return prospectFromRow(row);
  }

  async listProspects(tenantId: string, userId: string, opts: { stage?: ProspectStage; limit?: number } = {}): Promise<ProspectRecord[]> {
    const limit = Math.max(1, Math.min(opts.limit ?? 50, 100));
    const rows = await this.exec.query({
      sql: `SELECT * FROM outreach_prospects WHERE tenant_id = $1 AND user_id = $2
            ${opts.stage === undefined ? '' : 'AND stage = $3'}
            ORDER BY updated_at DESC, id DESC LIMIT $${opts.stage === undefined ? '3' : '4'}`,
      params: opts.stage === undefined ? [tenantId, userId, limit] : [tenantId, userId, opts.stage, limit],
    });
    return rows.map((r) => prospectFromRow(r as unknown as ProspectRow));
  }

  async listDueFollowUps(tenantId: string, userId: string, nowIso: string, limit = 50): Promise<ProspectRecord[]> {
    const rows = await this.exec.query({
      sql: `SELECT * FROM outreach_prospects WHERE tenant_id = $1 AND user_id = $2
            AND next_follow_up_at IS NOT NULL AND next_follow_up_at <= $3
            AND stage NOT IN ('won', 'lost') ORDER BY next_follow_up_at ASC LIMIT $4`,
      params: [tenantId, userId, nowIso, Math.max(1, Math.min(limit, 100))],
    });
    return rows.map((r) => prospectFromRow(r as unknown as ProspectRow));
  }

  async updateProspect(
    tenantId: string, userId: string, id: string,
    patch: { stage: ProspectStage; qualificationScore: number | null; notes: string; nextFollowUpAt: string | null },
    nowIso: string,
  ): Promise<ProspectRecord> {
    if (!PROSPECT_STAGES.includes(patch.stage) || (patch.qualificationScore !== null && (!Number.isInteger(patch.qualificationScore) || patch.qualificationScore < 0 || patch.qualificationScore > 100))) {
      throw new OutreachError('Stage or qualification score is invalid.', 'invalid-input');
    }
    if (patch.notes.length > 4000) throw new OutreachError('Notes must be at most 4000 characters.', 'invalid-input');
    if (containsLinkedInMemberReference(patch.notes)) throw new OutreachError('Prospect notes cannot contain LinkedIn member URLs or person URNs.', 'invalid-input');
    if (patch.nextFollowUpAt !== null && !Number.isFinite(Date.parse(patch.nextFollowUpAt))) throw new OutreachError('Follow-up time must be a valid timestamp.', 'invalid-input');
    return this.exec.with(async (tx) => {
      const rows = await tx.query({
        sql: `UPDATE outreach_prospects SET stage = $1, qualification_score = $2, notes = $3,
                next_follow_up_at = $4, updated_at = $5
              WHERE id = $6 AND tenant_id = $7 AND user_id = $8 RETURNING *`,
        params: [patch.stage, patch.qualificationScore, patch.notes, patch.nextFollowUpAt, nowIso, id, tenantId, userId],
      });
      const row = rows[0] as unknown as ProspectRow | undefined;
      if (row === undefined) throw new OutreachError('Prospect not found.', 'not-found');
      await this.insertEvent(tx, id, tenantId, userId, 'prospect-updated', patch, nowIso);
      return prospectFromRow(row);
    });
  }

  async createDraft(
    input: { tenantId: string; userId: string; prospectId: string; channel: OutreachChannel; subject?: string; body: string },
    nowIso: string,
  ): Promise<OutreachDraftRecord> {
    if (!OUTREACH_CHANNELS.includes(input.channel) || input.body.trim().length === 0 || input.body.length > 5000 ||
        (input.subject !== undefined && input.subject.length > 200) || containsLinkedInMemberReference(input.body) || containsLinkedInMemberReference(input.subject ?? '')) {
      throw new OutreachError('Draft channel, body or subject is invalid.', 'invalid-input');
    }
    return this.exec.with(async (tx) => {
      const owner = await tx.query({
        sql: 'SELECT id FROM outreach_prospects WHERE id = $1 AND tenant_id = $2 AND user_id = $3',
        params: [input.prospectId, input.tenantId, input.userId],
      });
      if (owner.length !== 1) throw new OutreachError('Prospect not found.', 'not-found');
      const id = randomUUID();
      const rows = await tx.query({
        sql: `INSERT INTO outreach_drafts (id, prospect_id, tenant_id, user_id, channel, subject, body, status, version, created_at, updated_at)
              VALUES ($1, $2, $3, $4, $5, $6, $7, 'draft', 1, $8, $8) RETURNING *`,
        params: [id, input.prospectId, input.tenantId, input.userId, input.channel, input.subject ?? null, input.body, nowIso],
      });
      const row = rows[0] as unknown as DraftRow | undefined;
      if (row === undefined) throw new OutreachError('Draft insert did not return a row.', 'conflict');
      await this.insertEvent(tx, input.prospectId, input.tenantId, input.userId, 'outreach-draft-created', { draftId: id, channel: input.channel }, nowIso);
      return draftFromRow(row);
    });
  }

  async transitionDraft(
    tenantId: string, userId: string, id: string, expectedVersion: number,
    next: OutreachDraftState, nowIso: string,
  ): Promise<OutreachDraftRecord> {
    const rows = await this.exec.query({
      sql: 'SELECT * FROM outreach_drafts WHERE id = $1 AND tenant_id = $2 AND user_id = $3',
      params: [id, tenantId, userId],
    });
    const current = rows[0] as unknown as (DraftRow & { tenant_id: string; user_id: string }) | undefined;
    if (current === undefined) throw new OutreachError('Outreach draft not found.', 'not-found');
    const allowed: Record<OutreachDraftState, OutreachDraftState[]> = {
      draft: ['reviewed'], reviewed: ['approved'], approved: ['handed_off'], handed_off: [],
    };
    if (!allowed[current.status as OutreachDraftState].includes(next)) {
      throw new OutreachError('Invalid draft transition; review and approval are required before manual handoff.', 'conflict');
    }
    return this.exec.with(async (tx) => {
      const changed = await tx.query({
        sql: `UPDATE outreach_drafts SET status = $1, version = version + 1, updated_at = $2
              WHERE id = $3 AND tenant_id = $4 AND user_id = $5 AND version = $6 AND status = $7 RETURNING *`,
        params: [next, nowIso, id, tenantId, userId, expectedVersion, current.status],
      });
      const row = changed[0] as unknown as DraftRow | undefined;
      if (row === undefined) throw new OutreachError('Draft changed since it was read; refresh and retry.', 'conflict');
      await this.insertEvent(tx, current.prospect_id, tenantId, userId, `outreach-draft-${next}`, { draftId: id, version: row.version }, nowIso);
      return draftFromRow(row);
    });
  }

  async recordOutcome(
    tenantId: string, userId: string, id: string, stage: Extract<ProspectStage, 'replied' | 'meeting' | 'won' | 'lost'>,
    note: string, nowIso: string,
  ): Promise<ProspectRecord> {
    if (!['replied', 'meeting', 'won', 'lost'].includes(stage) || note.length > 2000 || containsLinkedInMemberReference(note)) {
      throw new OutreachError('Outcome stage or note is invalid.', 'invalid-input');
    }
    return this.exec.with(async (tx) => {
      const rows = await tx.query({
        sql: `UPDATE outreach_prospects SET stage = $1, notes = CASE WHEN $2 = '' THEN notes
                WHEN notes = '' THEN $2 ELSE notes || char(10) || $2 END,
                next_follow_up_at = CASE WHEN $1 IN ('won', 'lost') THEN NULL ELSE next_follow_up_at END,
                updated_at = $3 WHERE id = $4 AND tenant_id = $5 AND user_id = $6 RETURNING *`,
        params: [stage, note, nowIso, id, tenantId, userId],
      });
      const row = rows[0] as unknown as ProspectRow | undefined;
      if (row === undefined) throw new OutreachError('Prospect not found.', 'not-found');
      await this.insertEvent(tx, id, tenantId, userId, 'outcome-recorded', { stage, note }, nowIso);
      return prospectFromRow(row);
    });
  }

  async listEvents(tenantId: string, userId: string, prospectId: string): Promise<{ eventType: string; detail: Record<string, unknown>; createdAt: string }[]> {
    const owner = await this.exec.query({
      sql: 'SELECT id FROM outreach_prospects WHERE id = $1 AND tenant_id = $2 AND user_id = $3',
      params: [prospectId, tenantId, userId],
    });
    if (owner.length !== 1) throw new OutreachError('Prospect not found.', 'not-found');
    const rows = await this.exec.query({
      sql: 'SELECT event_type, detail, created_at FROM outreach_events WHERE prospect_id = $1 AND tenant_id = $2 AND user_id = $3 ORDER BY created_at ASC, id ASC',
      params: [prospectId, tenantId, userId],
    });
    return rows.map((r) => {
      let detail: Record<string, unknown> = {};
      try { const parsed = JSON.parse(String(r.detail)) as unknown; if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) detail = parsed as Record<string, unknown>; } catch { /* retain empty detail */ }
      return { eventType: String(r.event_type), detail, createdAt: String(r.created_at) };
    });
  }

  private async insertEvent(tx: SqlExecutor, prospectId: string, tenantId: string, userId: string, eventType: string, detail: unknown, nowIso: string): Promise<void> {
    await tx.execute({
      sql: 'INSERT INTO outreach_events (id, prospect_id, tenant_id, user_id, event_type, detail, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
      params: [randomUUID(), prospectId, tenantId, userId, eventType, JSON.stringify(detail), nowIso],
    });
  }
}
