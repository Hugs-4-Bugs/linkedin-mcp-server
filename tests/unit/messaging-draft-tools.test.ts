/**
 * Messaging draft LIFECYCLE tools (issue #43 — "drafting, templates, draft
 * persistence, draft editing, versioning, status tracking").
 *
 * The store-level lifecycle (get/update-with-version/pagination) is
 * covered in b5-messaging-analytics.test.ts; this suite drives the MCP
 * TOOL surface that ChatGPT/Claude actually call: save -> list -> get ->
 * update (versioned, conflict-safe) -> delete, owner-scoped, and the
 * not-available behavior when persistence is absent.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseConfig } from '../../src/config/config.js';
import type { TenantContext } from '../../src/identity/tenant.js';
import type { ToolContext } from '../../src/tools/toolContext.js';
import { SqliteExecutor } from '../../src/storage/sqliteExecutor.js';
import { applyMigrations } from '../../src/storage/migrations.js';
import { SqlMessagingDraftStore } from '../../src/messaging/messagingDraftStore.js';
import {
  messagingDraftSaveTool,
  messagingDraftListTool,
  messagingDraftGetTool,
  messagingDraftUpdateTool,
  messagingDraftDeleteTool,
} from '../../src/tools/batch5Tools.js';

const config = parseConfig({ ENVIRONMENT: 'local', OAUTH_PROVIDER: 'mock' });
const DIR = mkdtempSync(join(tmpdir(), 'lkm-msgtools-'));
const DB_PATH = join(DIR, 'tools.db');

function bodyOf(r: { content: { text: string }[] }): Record<string, unknown> {
  return JSON.parse(r.content[0]?.text ?? '{}') as Record<string, unknown>;
}

describe('messaging draft lifecycle tools (issue #43)', () => {
  let exec: SqliteExecutor;
  let store: SqlMessagingDraftStore;

  const ctxFor = (tenant: TenantContext): ToolContext => ({
    config,
    tenant,
    // The messaging-draft tools only touch ctx.messagingDrafts; the rest
    // is inert filler for the interface (never reached).
    connection: undefined as unknown as ToolContext['connection'],
    callBudget: undefined as unknown as ToolContext['callBudget'],
    vault: undefined as unknown as ToolContext['vault'],
    provider: undefined as unknown as ToolContext['provider'],
    postOps: undefined as unknown as ToolContext['postOps'],
    publishBudget: undefined as unknown as ToolContext['publishBudget'],
    now: () => Date.now(),
    messagingDrafts: store,
  });

  beforeAll(async () => {
    exec = new SqliteExecutor(DB_PATH);
    await applyMigrations(exec);
    store = new SqlMessagingDraftStore(exec);
  });

  afterAll(() => {
    void exec.close();
    rmSync(DIR, { recursive: true, force: true });
  });

  it('save -> list -> get -> update -> delete full lifecycle via tools', async () => {
    const ctx = ctxFor({ tenantId: 't1', userId: 'u1' });

    const saved = bodyOf(await messagingDraftSaveTool(ctx, {
      recipientHint: 'Jane Doe — hiring manager',
      body: 'Hello Jane, following up on our conversation.',
    }));
    const draft = saved.draft as { id: string; version: number; createdAt: string; updatedAt: string };
    expect(draft.version).toBe(1);
    expect(saved.note).toMatch(/will NOT send/i);

    // list: newest-first with pagination cursor contract.
    for (let i = 0; i < 3; i += 1) {
      await messagingDraftSaveTool(ctx, { recipientHint: `r${String(i)}`, body: `b${String(i)}` });
    }
    const page = bodyOf(await messagingDraftListTool(ctx, { limit: 2 }));
    expect((page.drafts as unknown[]).length).toBe(2);
    expect(typeof page.nextCursor).toBe('string');
    const page2 = bodyOf(await messagingDraftListTool(ctx, { limit: 2, cursor: page.nextCursor as string }));
    expect((page2.drafts as unknown[]).length).toBe(2);

    // get: full record with version.
    const got = bodyOf(await messagingDraftGetTool(ctx, { draftId: draft.id }));
    expect((got.draft as { body: string }).body).toContain('Hello Jane');

    // update: versioned edit.
    const updated = bodyOf(await messagingDraftUpdateTool(ctx, {
      draftId: draft.id,
      body: 'Hello Jane, second revision.',
      expectedVersion: 1,
    }));
    const upd = updated.draft as { version: number; body: string; createdAt: string; updatedAt: string };
    expect(upd.version).toBe(2);
    expect(upd.body).toBe('Hello Jane, second revision.');
    expect(upd.updatedAt >= upd.createdAt).toBe(true);

    // delete.
    const del = bodyOf(await messagingDraftDeleteTool(ctx, { draftId: draft.id }));
    expect(del.deleted).toBe(true);
  });

  it('stale expectedVersion yields conflict, not a silent clobber', async () => {
    const ctx = ctxFor({ tenantId: 't2', userId: 'u2' });
    const saved = bodyOf(await messagingDraftSaveTool(ctx, { recipientHint: 'R', body: 'v1' }));
    const id = (saved.draft as { id: string }).id;

    const stale = await messagingDraftUpdateTool(ctx, { draftId: id, body: 'loser-edit', expectedVersion: 99 });
    expect(stale.isError).toBe(true);
    expect(bodyOf(stale).code).toBe('conflict');
    // persisted body untouched by the rejected edit:
    const got = bodyOf(await messagingDraftGetTool(ctx, { draftId: id }));
    expect((got.draft as { body: string }).body).toBe('v1');
  });

  it('owner scoping at the tool layer: another user sees not-found', async () => {
    const owner = ctxFor({ tenantId: 't3', userId: 'owner' });
    const saved = bodyOf(await messagingDraftSaveTool(owner, { recipientHint: 'R', body: 'secret' }));
    const id = (saved.draft as { id: string }).id;

    const intruder = ctxFor({ tenantId: 't3', userId: 'intruder' });
    const got = await messagingDraftGetTool(intruder, { draftId: id });
    expect(got.isError).toBe(true);
    expect(bodyOf(got).code).toBe('not-found');
    const listed = bodyOf(await messagingDraftListTool(intruder, {}));
    expect((listed.drafts as unknown[])).toHaveLength(0);
    const del = await messagingDraftDeleteTool(intruder, { draftId: id });
    expect(del.isError).toBe(true);
  });

  it('without persistence the tools fail closed, never fake success', async () => {
    const ctx = ctxFor({ tenantId: 't4', userId: 'u4' });
    // ctx.messagingDrafts deliberately undefined in this case:
    (ctx as { messagingDrafts?: SqlMessagingDraftStore }).messagingDrafts = undefined;
    const save = await messagingDraftSaveTool(ctx, { recipientHint: 'R', body: 'B' });
    expect(save.isError).toBe(true);
    expect(bodyOf(save).code).toBe('not-available');
    const list = await messagingDraftListTool(ctx, {});
    expect(list.isError).toBe(true);
    expect(bodyOf(list).code).toBe('not-available');
  });
});
