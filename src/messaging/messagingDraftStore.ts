/**
 * Messaging draft store (issue #43 / Batch 5 §C — "safe drafts and review
 * workflows where appropriate").
 *
 * Local, user-owned compose/review records for outreach messages the user
 * MAY later send through LinkedIn's own UI. They are never transmitted
 * anywhere by this system — no messaging API exists (see the messaging
 * provider seam), so drafts are preparation artifacts only.
 *
 * Versioning (issue #43 — "draft editing, versioning"): every edit
 * increments a monotonic per-draft version with an updated_at; the
 * previous body is NOT kept in a history table because drafts are local
 * preparation artifacts, but the version/updatedAt pair gives the review
 * workflow a concrete staleness signal ("edited after you last looked").
 */
import { randomUUID } from 'node:crypto';
import type { SqlExecutor } from '../storage/sqlExecutor.js';

export const MSG_RECIPIENT_MAX = 200;
export const MSG_BODY_MAX = 3000;
export const MSG_NOTE_MAX = 1000;

export class MessagingDraftError extends Error {
  constructor(
    message: string,
    readonly code: 'invalid-input' | 'not-found' | 'conflict',
  ) {
    super(message);
    this.name = 'MessagingDraftError';
  }
}

export interface MessagingDraft {
  readonly id: string;
  readonly tenantId: string;
  readonly userId: string;
  /** Free-form recipient hint ("Jane Doe — hiring manager at X"). Never
   * an addressable handle: nothing is sent, so nothing needs resolving. */
  readonly recipientHint: string;
  readonly body: string;
  /** Monotonic per-draft version: 1 on create, +1 on each edit. */
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface DraftRow {
  id: string;
  tenant_id: string;
  user_id: string;
  recipient_hint: string;
  body: string;
  version: number;
  created_at: string;
  updated_at: string;
}

function toDraft(row: DraftRow): MessagingDraft {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    userId: row.user_id,
    recipientHint: row.recipient_hint,
    body: row.body,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class SqlMessagingDraftStore {
  constructor(private readonly exec: SqlExecutor) {}

  async create(
    input: { tenantId: string; userId: string; recipientHint: string; body: string },
    nowIso: string,
    id = randomUUID(),
  ): Promise<MessagingDraft> {
    if (input.recipientHint.trim().length === 0 || input.recipientHint.length > MSG_RECIPIENT_MAX) {
      throw new MessagingDraftError(`Recipient hint must be 1..${String(MSG_RECIPIENT_MAX)} characters.`, 'invalid-input');
    }
    if (input.body.trim().length === 0 || input.body.length > MSG_BODY_MAX) {
      throw new MessagingDraftError(`Message body must be 1..${String(MSG_BODY_MAX)} characters.`, 'invalid-input');
    }
    if (input.tenantId.length === 0 || input.userId.length === 0) {
      throw new MessagingDraftError('Draft ownership identifiers are required.', 'invalid-input');
    }
    await this.exec.execute({
      sql: `INSERT INTO messaging_drafts (id, tenant_id, user_id, recipient_hint, body, version, created_at, updated_at)
            VALUES ($1, $2, $3, $4, $5, 1, $6, $6)`,
      params: [id, input.tenantId, input.userId, input.recipientHint.trim(), input.body, nowIso],
    });
    return {
      id, tenantId: input.tenantId, userId: input.userId,
      recipientHint: input.recipientHint.trim(), body: input.body,
      version: 1, createdAt: nowIso, updatedAt: nowIso,
    };
  }

  /** Fetch one draft. Owner-scoped: other users' ids look like not-found. */
  async get(tenantId: string, userId: string, id: string): Promise<MessagingDraft> {
    const rows = await this.exec.query({
      sql: `SELECT id, tenant_id, user_id, recipient_hint, body, version, created_at, updated_at
            FROM messaging_drafts WHERE id = $1 AND tenant_id = $2 AND user_id = $3`,
      params: [id, tenantId, userId],
    });
    const row = rows[0] as unknown as DraftRow | undefined;
    if (row === undefined) {
      throw new MessagingDraftError('Draft not found.', 'not-found');
    }
    return toDraft(row);
  }

  /**
   * Versioned edit: recipient/body replace, version +1, updated_at set.
   * expectedVersion gives optimistic concurrency — a stale reviewer
   * (holding an older version) gets 'conflict' instead of silently
   * clobbering a newer edit.
   */
  async update(
    tenantId: string,
    userId: string,
    id: string,
    patch: { recipientHint?: string; body?: string },
    expectedVersion: number | undefined,
    nowIso: string,
  ): Promise<MessagingDraft> {
    const current = await this.get(tenantId, userId, id);
    if (expectedVersion !== undefined && expectedVersion !== current.version) {
      throw new MessagingDraftError(
        `Version conflict: draft is at version ${String(current.version)}, expected ${String(expectedVersion)}. Re-fetch and retry.`,
        'conflict',
      );
    }
    const recipientHint = patch.recipientHint ?? current.recipientHint;
    const body = patch.body ?? current.body;
    if (recipientHint.trim().length === 0 || recipientHint.length > MSG_RECIPIENT_MAX) {
      throw new MessagingDraftError(`Recipient hint must be 1..${String(MSG_RECIPIENT_MAX)} characters.`, 'invalid-input');
    }
    if (body.trim().length === 0 || body.length > MSG_BODY_MAX) {
      throw new MessagingDraftError(`Message body must be 1..${String(MSG_BODY_MAX)} characters.`, 'invalid-input');
    }
    const affected = await this.exec.execute({
      sql: `UPDATE messaging_drafts
            SET recipient_hint = $1, body = $2, version = $3, updated_at = $4
            WHERE id = $5 AND tenant_id = $6 AND user_id = $7 AND version = $8`,
      params: [recipientHint.trim(), body, current.version + 1, nowIso, id, tenantId, userId, current.version],
    });
    if (affected !== 1) {
      throw new MessagingDraftError('Version conflict: the draft changed concurrently. Re-fetch and retry.', 'conflict');
    }
    return {
      ...current,
      recipientHint: recipientHint.trim(),
      body,
      version: current.version + 1,
      updatedAt: nowIso,
    };
  }

  /**
   * List drafts (keyset pagination on created_at DESC, id DESC tiebreak;
   * cursor is opaque `createdAt|id`). Owner-scoped by tenant+user.
   */
  async list(
    tenantId: string,
    userId: string,
    opts: { limit?: number; cursor?: string } = {},
  ): Promise<{ drafts: MessagingDraft[]; nextCursor: string | null }> {
    const n = Math.max(1, Math.min(opts.limit ?? 50, 100));
    let sql = `SELECT id, tenant_id, user_id, recipient_hint, body, version, created_at, updated_at FROM messaging_drafts
               WHERE tenant_id = $1 AND user_id = $2`;
    const params: unknown[] = [tenantId, userId];
    if (opts.cursor !== undefined && opts.cursor !== '') {
      // Cursor format "createdAt|id": strictly older, or same instant and
      // id-below (stable tiebreak so pagination never skips/dupes).
      const sep = opts.cursor.indexOf('|');
      if (sep < 1) throw new MessagingDraftError('Malformed cursor.', 'invalid-input');
      const at = opts.cursor.slice(0, sep);
      const cid = opts.cursor.slice(sep + 1);
      sql += ' AND (created_at < $3 OR (created_at = $3 AND id < $4))';
      params.push(at, cid);
    }
    sql += ` ORDER BY created_at DESC, id DESC LIMIT ${String(n + 1)}`;
    const rows = await this.exec.query({ sql, params });
    const drafts = rows.map((r) => toDraft(r as unknown as DraftRow));
    let nextCursor: string | null = null;
    if (drafts.length > n) {
      drafts.length = n; // drop the overflow probe row
      const last = drafts[n - 1];
      if (last !== undefined) nextCursor = `${last.createdAt}|${last.id}`;
    }
    return { drafts, nextCursor };
  }

  async delete(tenantId: string, userId: string, id: string): Promise<boolean> {
    const affected = await this.exec.execute({
      sql: `DELETE FROM messaging_drafts WHERE id = $1 AND tenant_id = $2 AND user_id = $3`,
      params: [id, tenantId, userId],
    });
    return affected === 1;
  }
}
