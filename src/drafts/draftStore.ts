/**
 * Persistent draft store (issue #39 / Batch 1).
 *
 * Drafts are tenant/user-owned local content — never scraped LinkedIn
 * content, never a publishing trigger. The store follows the established
 * persistent-store conventions (ADR-018): every query filters by
 * tenant_id (+ user_id) so isolation is enforced at the storage
 * boundary, timestamps are ISO strings, and ownership is re-checked on
 * reads AND mutations.
 *
 * Concurrency: optimistic versioning. An update that does not carry the
 * caller's observed version fails with a typed conflict error instead
 * of silently clobbering another session's edit.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { SqlExecutor } from '../storage/sqlExecutor.js';

const CURSOR_PREFIX = 'd2:'; // signed cursor format version tag

/** Store-level input bounds (issue #44 §3.2): the persistence boundary
 * enforces them itself — the tool layer's zod schemas are the FIRST
 * gate, but a direct store caller (internal worker, future transport)
 * must not be able to bypass bounds and write unbounded rows. Values
 * mirror the tool schemas (text <= 3000, title <= 200). */
const DRAFT_TEXT_MAX = 3000;
const DRAFT_TITLE_MAX = 200;
const DRAFT_ID_PATTERN = /^[0-9a-f]{24}$/;

/** Typed bound assertion shared by create() (store-level §3.2 gate). */
function assertDraftInput(input: { tenantId: string; userId: string; text: string; title?: string | undefined }): void {
  if (input.text.length < 1 || input.text.length > DRAFT_TEXT_MAX || input.text.trim().length === 0) {
    throw new DraftError(`Draft text must be 1..${String(DRAFT_TEXT_MAX)} non-blank characters.`, 'invalid-input');
  }
  if (input.title !== undefined && input.title.length > DRAFT_TITLE_MAX) {
    throw new DraftError(`Draft title must be at most ${String(DRAFT_TITLE_MAX)} characters.`, 'invalid-input');
  }
  if (input.tenantId.length === 0 || input.userId.length === 0 ||
      input.tenantId.length > 256 || input.userId.length > 256) {
    throw new DraftError('Draft ownership identifiers must be 1..256 characters.', 'invalid-input');
  }
}

/** Encode a page cursor bound to the calling owner (tenant+user+page end). */
function encodeCursor(secret: Uint8Array, tenantId: string, userId: string, updatedAt: string, id: string): string {
  const payload = `${tenantId}\u0001${userId}\u0001${updatedAt}\u0001${id}`;
  const encoded = Buffer.from(payload, 'utf8').toString('base64url');
  const signed = `${CURSOR_PREFIX}${encoded}`;
  const signature = createHmac('sha256', secret).update(signed).digest('base64url');
  return `${signed}.${signature}`;
}

/**
 * Decode+validate a page cursor. Fail-closed on anything not minted by
 * this store for THIS owner: wrong version tag, bad base64, wrong field
 * count, empty fields, owner mismatch — all typed invalid-input before
 * any query runs. A cursor from another account is structurally invalid
 * here, which is the pagination-boundary defense (#44 §4.4).
 */
function decodeCursor(raw: string, secret: Uint8Array, tenantId: string, userId: string): { updatedAt: string; id: string } {
  if (!raw.startsWith(CURSOR_PREFIX)) {
    throw new DraftError('Malformed pagination cursor (unrecognized format).', 'invalid-input');
  }
  const [encoded, signature, extra] = raw.slice(CURSOR_PREFIX.length).split('.');
  if (encoded === undefined || signature === undefined || extra !== undefined ||
      !/^[A-Za-z0-9_-]+$/.test(encoded) || !/^[A-Za-z0-9_-]+$/.test(signature)) {
    throw new DraftError('Malformed pagination cursor (bad signed format).', 'invalid-input');
  }
  const signed = `${CURSOR_PREFIX}${encoded}`;
  const expected = createHmac('sha256', secret).update(signed).digest();
  let actual: Buffer;
  try {
    actual = Buffer.from(signature, 'base64url');
    if (actual.toString('base64url') !== signature) {
      throw new Error('non-canonical signature encoding');
    }
  } catch {
    throw new DraftError('Malformed pagination cursor (bad signature encoding).', 'invalid-input');
  }
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new DraftError('Pagination cursor signature is invalid.', 'invalid-input');
  }
  let payload: string;
  try {
    const bytes = Buffer.from(encoded, 'base64url');
    if (bytes.toString('base64url') !== encoded) throw new Error('non-canonical cursor encoding');
    payload = bytes.toString('utf8');
  } catch {
    throw new DraftError('Malformed pagination cursor (bad encoding).', 'invalid-input');
  }
  const parts = payload.split('\u0001');
  if (parts.length !== 4) {
    throw new DraftError('Malformed pagination cursor (bad shape).', 'invalid-input');
  }
  const [cTenant, cUser, updatedAt, id] = parts as [string, string, string, string];
  if (cTenant.length === 0 || cUser.length === 0 || updatedAt.length === 0 || id.length === 0) {
    throw new DraftError('Malformed pagination cursor (empty field).', 'invalid-input');
  }
  if (cTenant !== tenantId || cUser !== userId) {
    // Cross-owner cursor reuse: report not-found-flavored invalid input
    // WITHOUT leaking whether such drafts exist for anyone.
    throw new DraftError('Pagination cursor is not valid for this account.', 'invalid-input');
  }
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(updatedAt) || !/^[0-9a-f]{24}$/.test(id)) {
    throw new DraftError('Malformed pagination cursor (bad boundary values).', 'invalid-input');
  }
  return { updatedAt, id };
}

/** Typed store errors surfaced to the MCP layer as tool codes. */
export class DraftError extends Error {
  constructor(
    message: string,
    readonly code:
      | 'not-found'
      | 'validation'
      | 'version-conflict'
      | 'limit'
      | 'invalid-input',
  ) {
    super(message);
    this.name = 'DraftError';
  }
}

export interface DraftRow {
  readonly id: string;
  readonly tenantId: string;
  readonly userId: string;
  readonly text: string;
  readonly title: string | null;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ListDraftsPage {
  readonly drafts: readonly DraftRow[];
  readonly nextCursor: string | null;
}

/**
 * Pagination is keyset-based (updated_at, id) — stable under concurrent
 * inserts, unlike OFFSET. Page size is bounded server-side.
 */
export class SqlDraftStore {
  private readonly cursorSecret: Buffer;

  constructor(private readonly exec: SqlExecutor, cursorSecret: string | Uint8Array = randomBytes(32)) {
    this.cursorSecret = Buffer.from(cursorSecret);
    if (this.cursorSecret.length < 32) throw new Error('Draft cursor signing key must be at least 32 bytes.');
  }

  async create(
    input: {
      tenantId: string;
      userId: string;
      text: string;
      title?: string | undefined;
    },
    nowIso: string,
    id = randomDraftId(),
  ): Promise<DraftRow> {
    assertDraftInput(input);
    if (!DRAFT_ID_PATTERN.test(id)) {
      throw new DraftError('Draft id is malformed.', 'invalid-input');
    }
    await this.exec.execute({
      sql: `INSERT INTO drafts (id, tenant_id, user_id, text, title, version, created_at, updated_at)
            VALUES ($1, $2, $3, $4, $5, 1, $6, $6)`,
      params: [id, input.tenantId, input.userId, input.text, input.title ?? null, nowIso],
    });
    return {
      id,
      tenantId: input.tenantId,
      userId: input.userId,
      text: input.text,
      title: input.title ?? null,
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
  }

  /** Ownership-checked fetch: tenant AND user must both match. */
  async get(tenantId: string, userId: string, id: string): Promise<DraftRow> {
    const rows = await this.exec.query({
      sql: `SELECT id, tenant_id, user_id, text, title, version, created_at, updated_at
            FROM drafts WHERE id = $1 AND tenant_id = $2 AND user_id = $3`,
      params: [id, tenantId, userId],
    });
    const r = rows[0];
    if (r === undefined) throw new DraftError('Draft not found (or not owned by this account).', 'not-found');
    return rowOf(r);
  }

  async list(
    tenantId: string,
    userId: string,
    opts: { limit?: number; cursor?: string | undefined } = {},
  ): Promise<ListDraftsPage> {
    const limit = clampPageSize(opts.limit);
    // Keyset pagination over (updated_at, id): the cursor is the last
    // row's composite "iso\x00id" — opaque to the caller, stable ordering.
    const params: unknown[] = [tenantId, userId, limit + 1];
    let where = '';
    if (opts.cursor !== undefined) {
      // Owner-bound, validated cursor; forged/cross-owner/malformed (including
      // an empty string) are rejected BEFORE any query (fail-closed).
      const c = decodeCursor(opts.cursor, this.cursorSecret, tenantId, userId);
      where = ` AND (updated_at, id) < ($4, $5)`;
      params.push(c.updatedAt, c.id);
    }
    const rows = await this.exec.query({
      sql: `SELECT id, tenant_id, user_id, text, title, version, created_at, updated_at
            FROM drafts WHERE tenant_id = $1 AND user_id = $2${where}
            ORDER BY updated_at DESC, id DESC LIMIT $3`,
      params,
    });
    const page = rows.map(rowOf);
    let nextCursor: string | null = null;
    if (page.length > limit) {
      page.length = limit;
      const last = page[limit - 1];
      if (last !== undefined) {
        nextCursor = encodeCursor(this.cursorSecret, tenantId, userId, last.updatedAt, last.id);
      }
    }
    return { drafts: page, nextCursor };
  }

  /**
   * Optimistic-concurrency update: the caller must present the version
   * they last observed. A mismatch is a typed version-conflict error —
   * never a silent overwrite of another session's edit.
   */
  // (input bounds asserted inside the method body)
  async update(
    tenantId: string,
    userId: string,
    id: string,
    expectedVersion: number,
    patch: { text?: string | undefined; title?: string | null | undefined },
    nowIso: string,
  ): Promise<DraftRow> {
    // Store-level bounds (issue #44 §3.2): same enforcement at the
    // persistence boundary as create().
    if (!DRAFT_ID_PATTERN.test(id)) {
      throw new DraftError('Draft id is malformed.', 'invalid-input');
    }
    if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
      throw new DraftError('expectedVersion must be a positive integer.', 'invalid-input');
    }
    if (patch.text !== undefined &&
        (patch.text.length < 1 || patch.text.length > DRAFT_TEXT_MAX || patch.text.trim().length === 0)) {
      throw new DraftError(`Draft text must be 1..${String(DRAFT_TEXT_MAX)} non-blank characters.`, 'invalid-input');
    }
    if (patch.title !== undefined && patch.title !== null && patch.title.length > DRAFT_TITLE_MAX) {
      throw new DraftError(`Draft title must be at most ${String(DRAFT_TITLE_MAX)} characters.`, 'invalid-input');
    }
    if (!DRAFT_ID_PATTERN.test(id)) {
      throw new DraftError('Draft id is malformed.', 'invalid-input');
    }
    const sets: string[] = [];
    const params: unknown[] = [];
    if (patch.text !== undefined) {
      params.push(patch.text);
      sets.push(`text = $${params.length.toString()}`);
    }
    if (patch.title !== undefined) {
      params.push(patch.title ?? null);
      sets.push(`title = $${params.length.toString()}`);
    }
    if (sets.length === 0) {
      throw new DraftError('Update requires text or title.', 'invalid-input');
    }
    // Positional params are appended in a FIXED order so $N indexes are
    // stable regardless of which optional fields the patch carries:
    //   $1..$k  set-columns, $(k+1) now, $(k+2) expectedVersion,
    //   $(k+3) id, $(k+4) tenant, $(k+5) user.
    params.push(nowIso, expectedVersion, id, tenantId, userId);
    const k = params.length - 5;
    const pNow = `$${(k + 1).toString()}`;
    const pVersion = `$${(k + 2).toString()}`;
    const pId = `$${(k + 3).toString()}`;
    const pTenant = `$${(k + 4).toString()}`;
    const pUser = `$${(k + 5).toString()}`;
    // execute() returns the count of affected rows: 0 means the version
    // guard matched nothing (stale version, foreign owner, or gone).
    const affected = await this.exec.execute({
      sql: `UPDATE drafts SET ${sets.join(', ')}, version = version + 1, updated_at = ${pNow}
            WHERE id = ${pId} AND tenant_id = ${pTenant} AND user_id = ${pUser}
              AND version = ${pVersion}`,
      params,
    });
    if (affected === 0) {
      // Distinguish foreign/missing from stale-version: get() throws
      // not-found when the row is not ours; otherwise it is a conflict.
      await this.get(tenantId, userId, id);
      throw new DraftError('Draft was modified by another session; reload and retry.', 'version-conflict');
    }
    const rows = await this.exec.query({
      sql: `SELECT id, tenant_id, user_id, text, title, version, created_at, updated_at
            FROM drafts WHERE id = $1 AND tenant_id = $2 AND user_id = $3`,
      params: [id, tenantId, userId],
    });
    const r = rows[0];
    if (r === undefined) {
      throw new DraftError('Draft not found (or not owned by this account).', 'not-found');
    }
    return rowOf(r);
  }

  /** Ownership- and version-checked hard delete; a stale editor cannot delete a newer edit. */
  async delete(tenantId: string, userId: string, id: string, expectedVersion: number): Promise<void> {
    if (!DRAFT_ID_PATTERN.test(id)) throw new DraftError('Draft id is malformed.', 'invalid-input');
    if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
      throw new DraftError('expectedVersion must be a positive integer.', 'invalid-input');
    }
    const affected = await this.exec.execute({
      sql: `DELETE FROM drafts WHERE id = $1 AND tenant_id = $2 AND user_id = $3 AND version = $4`,
      params: [id, tenantId, userId, expectedVersion],
    });
    if (affected === 0) {
      // Distinguish foreign/missing from stale-version without leaking ownership.
      await this.get(tenantId, userId, id);
      throw new DraftError('Draft was modified by another session; reload before deleting.', 'version-conflict');
    }
  }
}

function rowOf(r: Record<string, unknown>): DraftRow {
  return {
    id: String(r.id),
    tenantId: String(r.tenant_id),
    userId: String(r.user_id),
    text: typeof r.text === 'string' ? r.text : '',
    title: typeof r.title === 'string' ? r.title : null,
    version: Number(r.version ?? 1),
    createdAt: new Date(String(r.created_at)).toISOString(),
    updatedAt: new Date(String(r.updated_at)).toISOString(),
  };
}

function clampPageSize(limit: number | undefined): number {
  if (limit === undefined) return 20;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new DraftError('limit must be an integer between 1 and 100.', 'invalid-input');
  }
  return limit;
}

export function randomDraftId(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}
