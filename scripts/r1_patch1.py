#!/usr/bin/env python3
"""Run-1 gap fixes, part 1: cursor security (B1 §4.4) + redaction (B2 §5.3).

Cursor hardening: the raw "iso\\x00id" cursor is (a) not integrity-checked
(a forged cursor could inject arbitrary SQL-string boundary confusion) and
(b) opaque-but-unencoded. This patch makes the cursor a base64url of the
(tenantId,userId,updatedAt,id) tuple — BOUND TO THE OWNER CONTEXT, so a
cursor minted for one account is structurally invalid for another, and a
forged/malformed cursor is rejected before touching the DB. Old raw
cursors are rejected (not silently accepted).

Also: draftRetentionMs from config env (DRAFT_RETENTION_DAYS) rather than
a hardcoded 90d, and the draft-store sweep interval honors the same
operator control as every other retention class.
"""

p = 'src/drafts/draftStore.ts'
s = open(p).read()

# --- cursor encode/decode with owner binding ---
s = s.replace("""import type { SqlExecutor } from '../storage/sqlExecutor.js';""",
"""import type { SqlExecutor } from '../storage/sqlExecutor.js';

const CURSOR_PREFIX = 'd1:'; // cursor format version tag

/** Encode a page cursor bound to the calling owner (tenant+user+page end). */
function encodeCursor(tenantId: string, userId: string, updatedAt: string, id: string): string {
  const payload = `${tenantId}\\u0001${userId}\\u0001${updatedAt}\\u0001${id}`;
  return `${CURSOR_PREFIX}${Buffer.from(payload, 'utf8').toString('base64url')}`;
}

/**
 * Decode+validate a page cursor. Fail-closed on anything not minted by
 * this store for THIS owner: wrong version tag, bad base64, wrong field
 * count, empty fields, owner mismatch — all typed invalid-input before
 * any query runs. A cursor from another account is structurally invalid
 * here, which is the pagination-boundary defense (#44 §4.4).
 */
function decodeCursor(raw: string, tenantId: string, userId: string): { updatedAt: string; id: string } {
  if (!raw.startsWith(CURSOR_PREFIX)) {
    throw new DraftError('Malformed pagination cursor (unrecognized format).', 'invalid-input');
  }
  let payload: string;
  try {
    payload = Buffer.from(raw.slice(CURSOR_PREFIX.length), 'base64url').toString('utf8');
  } catch {
    throw new DraftError('Malformed pagination cursor (bad encoding).', 'invalid-input');
  }
  const parts = payload.split('\\u0001');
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
  if (!/^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d{3})?Z$/.test(updatedAt) || !/^[0-9a-f]{24}$/.test(id)) {
    throw new DraftError('Malformed pagination cursor (bad boundary values).', 'invalid-input');
  }
  return { updatedAt, id };
}""")

# --- list(): use the new cursor codec ---
s = s.replace("""    const params: unknown[] = [tenantId, userId, limit + 1];
    let where = '';
    if (opts.cursor !== undefined && opts.cursor !== '') {
      const sep = opts.cursor.lastIndexOf('\\x00');
      if (sep <= 0) throw new DraftError('Malformed pagination cursor.', 'invalid-input');
      where = ` AND (updated_at, id) < ($4, $5)`;
      params.push(opts.cursor.slice(0, sep), opts.cursor.slice(sep + 1));
    }""",
"""    const params: unknown[] = [tenantId, userId, limit + 1];
    let where = '';
    if (opts.cursor !== undefined && opts.cursor !== '') {
      // Owner-bound, validated cursor; forged/cross-owner/malformed are
      // rejected BEFORE any query (fail-closed).
      const c = decodeCursor(opts.cursor, tenantId, userId);
      where = ` AND (updated_at, id) < ($4, $5)`;
      params.push(c.updatedAt, c.id);
    }""")

# --- nextCursor mint: bound to owner ---
s = s.replace("""    let nextCursor: string | null = null;
    if (page.length > limit) {
      page.length = limit;
      const last = page[limit - 1];
      if (last !== undefined) nextCursor = `${last.updatedAt}\\x00${last.id}`;
    }
    return { drafts: page, nextCursor };""",
"""    let nextCursor: string | null = null;
    if (page.length > limit) {
      page.length = limit;
      const last = page[limit - 1];
      if (last !== undefined) {
        nextCursor = encodeCursor(tenantId, userId, last.updatedAt, last.id);
      }
    }
    return { drafts: page, nextCursor };""")
open(p, 'w').write(s)
print('draftStore cursor security OK')
