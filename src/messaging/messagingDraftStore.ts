/**
 * Messaging draft store (issue #43 / Batch 5 §C — "safe drafts and review
 * workflows where appropriate").
 *
 * Local, user-owned compose/review records for outreach messages the user
 * MAY later send through LinkedIn's own UI. They are never transmitted
 * anywhere by this system — no messaging API exists (see the messaging
 * provider seam), so drafts are preparation artifacts only.
 */
import { randomUUID } from 'node:crypto';
import type { SqlExecutor } from '../storage/sqlExecutor.js';

export const MSG_RECIPIENT_MAX = 200;
export const MSG_BODY_MAX = 3000;
export const MSG_NOTE_MAX = 1000;

export class MessagingDraftError extends Error {
  constructor(
    message: string,
    readonly code: 'invalid-input' | 'not-found',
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
  readonly createdAt: string;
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
      sql: `INSERT INTO messaging_drafts (id, tenant_id, user_id, recipient_hint, body, created_at)
            VALUES ($1, $2, $3, $4, $5, $6)`,
      params: [id, input.tenantId, input.userId, input.recipientHint.trim(), input.body, nowIso],
    });
    return {
      id, tenantId: input.tenantId, userId: input.userId,
      recipientHint: input.recipientHint.trim(), body: input.body, createdAt: nowIso,
    };
  }

  async list(tenantId: string, userId: string, limit = 50): Promise<MessagingDraft[]> {
    const n = Math.max(1, Math.min(limit, 100));
    const rows = await this.exec.query({
      sql: `SELECT id, tenant_id, user_id, recipient_hint, body, created_at FROM messaging_drafts
            WHERE tenant_id = $1 AND user_id = $2 ORDER BY created_at DESC LIMIT ${String(n)}`,
      params: [tenantId, userId],
    });
    return rows.map((r) => {
      const row = r as unknown as { id: string; tenant_id: string; user_id: string; recipient_hint: string; body: string; created_at: string };
      return {
        id: row.id, tenantId: row.tenant_id, userId: row.user_id,
        recipientHint: row.recipient_hint, body: row.body, createdAt: row.created_at,
      };
    });
  }

  async delete(tenantId: string, userId: string, id: string): Promise<boolean> {
    const affected = await this.exec.execute({
      sql: `DELETE FROM messaging_drafts WHERE id = $1 AND tenant_id = $2 AND user_id = $3`,
      params: [id, tenantId, userId],
    });
    return affected === 1;
  }
}
