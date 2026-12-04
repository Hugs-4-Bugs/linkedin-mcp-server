/**
 * Draft tools (issue #39 / Batch 1) and the capability catalog.
 *
 * Draft operations are LOCAL, user-owned content operations. They never
 * publish, schedule, or trigger any external side effect — the tool
 * layer enforces this by construction: no draft tool touches the
 * provider, the publish ledger, or the scheduler.
 *
 * The capability catalog (fail-closed) reports what the deployment can
 * ACTUALLY do: text publishing when a connection with the right scopes
 * exists; media/jobs/messaging as unavailable-with-reason. It never
 * advertises a capability the code cannot execute.
 */
import { z } from 'zod';
import type { ToolContext } from './toolContext.js';
import type { ToolResult } from './connectionTools.js';
import { reportPostText } from './postValidation.js';
import { DraftError } from '../drafts/draftStore.js';

// ---- schemas ---- //

export const SaveDraftInputSchema = z.object({
  text: z.string().min(1).max(3000),
  title: z.string().max(200).optional(),
});
export type SaveDraftInput = z.infer<typeof SaveDraftInputSchema>;

export const ListDraftsInputSchema = z.object({
  limit: z.number().int().min(1).max(100).optional(),
  cursor: z.string().optional(),
});
export type ListDraftsInput = z.infer<typeof ListDraftsInputSchema>;

export const GetDraftInputSchema = z.object({
  draftId: z.string().min(1),
});
export type GetDraftInput = z.infer<typeof GetDraftInputSchema>;

export const UpdateDraftInputSchema = z.object({
  draftId: z.string().min(1),
  expectedVersion: z.number().int().min(1),
  text: z.string().min(1).max(3000).optional(),
  title: z.string().max(200).nullable().optional(),
});
export type UpdateDraftInput = z.infer<typeof UpdateDraftInputSchema>;

export const DeleteDraftInputSchema = z.object({
  draftId: z.string().min(1),
  expectedVersion: z.number().int().min(1),
});
export type DeleteDraftInput = z.infer<typeof DeleteDraftInputSchema>;

// ---- policies (read/local tiers; NO publish behavior anywhere) ---- //

export const DRAFT_WRITE_POLICY: import('../policy/toolPolicy.js').ToolPolicy = {
  requiredScopes: [],
  effects: 'write',
  confirmation: 'none',
  audit: true,
};

export const DRAFT_READ_POLICY: import('../policy/toolPolicy.js').ToolPolicy = {
  requiredScopes: [],
  effects: 'read',
  confirmation: 'none',
  audit: false,
};

export const SAVE_DRAFT_TOOL_SPEC = {
  name: 'linkedin_save_draft',
  title: 'Save a draft post persistently',
  description:
    'Validates post text (official LinkedIn limits: 3000 characters, non-blank) and saves it as a persistent, account-owned draft. Purely local: nothing is sent to LinkedIn and no account is required. Drafts survive restarts and remain private to the owning account.',
  inputSchema: SaveDraftInputSchema,
  policy: DRAFT_WRITE_POLICY,
} as const;

export const LIST_DRAFTS_TOOL_SPEC = {
  name: 'linkedin_list_drafts',
  title: 'List saved drafts',
  description:
    'Lists the caller account\u2019s saved drafts, newest first, with bounded keyset pagination (limit + cursor). Only drafts owned by the calling account are visible.',
  inputSchema: ListDraftsInputSchema,
  policy: DRAFT_READ_POLICY,
} as const;

export const GET_DRAFT_TOOL_SPEC = {
  name: 'linkedin_get_draft',
  title: 'Get one saved draft',
  description:
    'Fetches one saved draft by id, including text, title, version and timestamps. Ownership is enforced: a draft from another account (or tenant) is reported as not found.',
  inputSchema: GetDraftInputSchema,
  policy: DRAFT_READ_POLICY,
} as const;

export const UPDATE_DRAFT_TOOL_SPEC = {
  name: 'linkedin_update_draft',
  title: 'Update a saved draft (optimistic concurrency)',
  description:
    'Updates a draft\u2019s text and/or title. Requires expectedVersion: if another session modified the draft since the caller last read it, the update fails with a version conflict (never silently overwrites). Re-validates text against LinkedIn limits.',
  inputSchema: UpdateDraftInputSchema,
  policy: DRAFT_WRITE_POLICY,
} as const;

export const DELETE_DRAFT_TOOL_SPEC = {
  name: 'linkedin_delete_draft',
  title: 'Delete a saved draft',
  description:
    'Permanently deletes one draft owned by the calling account. Requires expectedVersion so a stale editor cannot delete a newer edit. Local operation; never interacts with LinkedIn.',
  inputSchema: DeleteDraftInputSchema,
  policy: DRAFT_WRITE_POLICY,
} as const;

export const CAPABILITIES_TOOL_SPEC = {
  name: 'linkedin_capabilities',
  title: 'Report actually available capabilities',
  description:
    'Fail-closed capability discovery: reports each capability as available or unavailable-with-reason, derived from actual connected scopes and this deployment\u2019s configuration. Never advertises a capability the server cannot execute.',
  inputSchema: z.object({}),
  policy: DRAFT_READ_POLICY,
} as const;

// ---- helpers ---- //

function ok(payload: Record<string, unknown>): ToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structuredContent: payload,
    isError: false,
  };
}

function fail(message: string, code: string): ToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify({ error: message, code }) }],
    isError: true,
  };
}

function draftUnavailable(): ToolResult {
  return fail(
    'Persistent drafts require a persistent database (DATABASE_URL); this deployment runs in local memory mode where drafts are not stored.',
    'not-available',
  );
}

// ---- tool implementations ---- //

/** Async variant actually registered in serverFactory. */
export async function saveDraftToolAsync(
  ctx: ToolContext,
  input: SaveDraftInput,
): Promise<ToolResult> {
  if (ctx.drafts === undefined) return draftUnavailable();
  const report = reportPostText(input.text);
  if (!report.valid) {
    return fail(`Draft text failed LinkedIn validation: ${report.problems.map((x) => x.message).join('; ')}`, 'validation');
  }
  try {
    const row = await ctx.drafts.create(
      {
        tenantId: ctx.tenant.tenantId,
        userId: ctx.tenant.userId,
        text: input.text,
        title: input.title,
      },
      new Date(ctx.now()).toISOString(),
    );
    return ok({
      draft: presentDraft(row),
      validation: report,
      note: 'Saved locally. Draft operations never publish; publishing requires linkedin_publish_post with confirm=true.',
    });
  } catch (err) {
    return fail(storeError(err), 'store');
  }
}

export async function listDraftsTool(
  ctx: ToolContext,
  input: ListDraftsInput,
): Promise<ToolResult> {
  if (ctx.drafts === undefined) return draftUnavailable();
  try {
    const page = await ctx.drafts.list(ctx.tenant.tenantId, ctx.tenant.userId, {
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
      ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
    });
    return ok({
      drafts: page.drafts.map(presentDraft),
      nextCursor: page.nextCursor,
    });
  } catch (err) {
    if (err instanceof DraftError) return fail(err.message, err.code);
    return fail(storeError(err), 'store');
  }
}

export async function getDraftTool(
  ctx: ToolContext,
  input: GetDraftInput,
): Promise<ToolResult> {
  if (ctx.drafts === undefined) return draftUnavailable();
  try {
    const row = await ctx.drafts.get(ctx.tenant.tenantId, ctx.tenant.userId, input.draftId);
    return ok({ draft: presentDraft(row) });
  } catch (err) {
    if (err instanceof DraftError) return fail(err.message, err.code);
    return fail(storeError(err), 'store');
  }
}

export async function updateDraftTool(
  ctx: ToolContext,
  input: UpdateDraftInput,
): Promise<ToolResult> {
  if (ctx.drafts === undefined) return draftUnavailable();
  if (input.text !== undefined) {
    const report = reportPostText(input.text);
    if (!report.valid) {
      return fail(`Draft text failed LinkedIn validation: ${report.problems.map((x) => x.message).join('; ')}`, 'validation');
    }
  }
  try {
    const row = await ctx.drafts.update(
      ctx.tenant.tenantId,
      ctx.tenant.userId,
      input.draftId,
      input.expectedVersion,
      { text: input.text, title: input.title },
      new Date(ctx.now()).toISOString(),
    );
    return ok({ draft: presentDraft(row), updated: true });
  } catch (err) {
    if (err instanceof DraftError) return fail(err.message, err.code);
    return fail(storeError(err), 'store');
  }
}

export async function deleteDraftTool(
  ctx: ToolContext,
  input: DeleteDraftInput,
): Promise<ToolResult> {
  if (ctx.drafts === undefined) return draftUnavailable();
  try {
    await ctx.drafts.delete(ctx.tenant.tenantId, ctx.tenant.userId, input.draftId, input.expectedVersion);
    return ok({ deleted: true, draftId: input.draftId });
  } catch (err) {
    if (err instanceof DraftError) return fail(err.message, err.code);
    return fail(storeError(err), 'store');
  }
}

// ---- capability catalog ---- //

export interface CapabilityReport {
  readonly capability: string;
  readonly status:
    | 'available'
    | 'unavailable'
    | 'requires-connection'
    | 'requires-scope'
    | 'disabled'
    | 'not-implemented';
  readonly detail: string;
  readonly requiredScope?: string;
}

/**
 * Fail-closed capability snapshot. Sources of truth: the actual tool
 * catalog (what code exists), the connected scopes (what LinkedIn access
 * the account actually granted), and deployment config. Every entry
 * with a non-'available' status carries the reason.
 */
export async function capabilitiesTool(ctx: ToolContext): Promise<ToolResult> {
  const tokens = await ctx.vault.get(ctx.tenant).catch(() => undefined);
  const scopes: readonly string[] = tokens?.scopes ?? [];
  const connected = tokens !== undefined && tokens.expiresAt > ctx.now();
  const liveLinkedInProvider = ctx.config.OAUTH_PROVIDER === 'linkedin';
  const has = (s: string): boolean => scopes.includes(s);

  const report: CapabilityReport[] = [
    {
      capability: 'text-post-publishing',
      status: !liveLinkedInProvider ? 'disabled' : connected ? (has('w_member_social') ? 'available' : 'requires-scope') : 'requires-connection',
      detail: !liveLinkedInProvider
        ? 'Mock OAuth provider is active: text publishing is simulated and does not reach LinkedIn. Configure OAUTH_PROVIDER=linkedin with approved credentials for live publishing.'
        : connected && has('w_member_social')
          ? 'Connected account can publish text posts via the official LinkedIn Posts API (w_member_social granted).'
          : connected
            ? 'Connected, but the w_member_social scope was not granted by this connection.'
            : 'No active LinkedIn connection: connect first (linkedin_connect).',
      requiredScope: 'w_member_social',
    },
    {
      capability: 'profile-reading',
      status: !liveLinkedInProvider ? 'disabled' : connected ? (has('openid') || has('profile') ? 'available' : 'requires-scope') : 'requires-connection',
      detail: !liveLinkedInProvider
        ? 'Mock OAuth provider is active: profile data is simulated and does not come from LinkedIn. Configure OAUTH_PROVIDER=linkedin for live OIDC userinfo.'
        : 'Reads the connected account\u2019s own profile via OIDC userinfo. Self-profile only.',
      requiredScope: 'openid',
    },
    {
      capability: 'granted-scope-visibility',
      status: 'available',
      detail: liveLinkedInProvider
        ? 'linkedin_list_granted_scopes reports the scopes actually granted by the LinkedIn connection.'
        : 'linkedin_list_granted_scopes reports the stored mock scope set; these are simulated and are not LinkedIn-granted permissions.',
    },
    {
      capability: 'persistent-drafts',
      status: ctx.drafts === undefined ? 'disabled' : 'available',
      detail:
        ctx.drafts === undefined
          ? 'Draft persistence requires a database (DATABASE_URL); this deployment is local memory mode.'
          : 'Drafts persist per account across restarts with optimistic concurrency.',
    },
    {
      capability: 'scheduled-posts',
      status: ctx.scheduledPosts === undefined ? 'disabled' : 'available',
      detail:
        ctx.scheduledPosts === undefined
          ? 'Durable scheduling requires a database (DATABASE_URL).'
          : 'Durable scheduled posts with bounded retry and cancellation.',
    },
    {
      capability: 'image-post-publishing',
      status: !ctx.config.LINKEDIN_MEDIA_ENABLED || !liveLinkedInProvider || ctx.mediaProvider === undefined
        ? 'disabled'
        : connected ? (has('w_member_social') ? 'available' : 'requires-scope') : 'requires-connection',
      detail: !ctx.config.LINKEDIN_MEDIA_ENABLED
        ? 'Media publishing is disabled on this deployment (LINKEDIN_MEDIA_ENABLED unset); requires LinkedIn app media-upload access.'
        : !liveLinkedInProvider
          ? 'Mock OAuth provider is active: image upload and publishing are simulated and do not reach LinkedIn.'
          : ctx.mediaProvider === undefined
            ? 'Media publishing is enabled but the real Images API provider is not configured.'
            : connected
              ? has('w_member_social')
                ? 'Image publishing via the official Images API lifecycle (initializeUpload, binary transfer, readiness, content.media publish).'
                : 'Media publishing enabled but the w_member_social scope was not granted by this connection.'
              : 'Media publishing enabled; connect an account with w_member_social first.',
      requiredScope: 'w_member_social',
    },
    {
      capability: 'video-post-publishing',
      status: !ctx.config.LINKEDIN_VIDEOS_ENABLED || ctx.videosProvider === undefined ? 'disabled' : connected ? (has('w_member_social') ? 'available' : 'requires-scope') : 'requires-connection',
      detail: !ctx.config.LINKEDIN_VIDEOS_ENABLED
        ? 'Videos API is disabled (LINKEDIN_VIDEOS_ENABLED=false); confirm LinkedIn app entitlement before enabling.'
        : ctx.videosProvider === undefined
          ? 'Videos API requires OAUTH_PROVIDER=linkedin and the real provider; mock mode never advertises live capability.'
          : connected ? has('w_member_social') ? 'Multipart video upload and member video-post tools are registered; live app entitlement must be verified.' : 'Videos enabled but w_member_social was not granted.'
            : 'Videos enabled; connect a LinkedIn member account with w_member_social first.',
      requiredScope: 'w_member_social',
    },
    {
      capability: 'document-post-publishing',
      status: !ctx.config.LINKEDIN_DOCUMENTS_ENABLED || ctx.documentsProvider === undefined ? 'disabled' : connected ? (has('w_member_social') ? 'available' : 'requires-scope') : 'requires-connection',
      detail: !ctx.config.LINKEDIN_DOCUMENTS_ENABLED
        ? 'Documents API is disabled on this deployment (LINKEDIN_DOCUMENTS_ENABLED=false). LinkedIn app entitlement must be approved before enabling.'
        : ctx.documentsProvider === undefined
          ? 'Documents API requires OAUTH_PROVIDER=linkedin and the real provider; mock mode never advertises live capability.'
          : connected
            ? has('w_member_social') ? 'Document upload and member document-post tools are registered; live entitlement must be verified in the LinkedIn developer app.' : 'Documents enabled but w_member_social was not granted.'
            : 'Documents enabled; connect a LinkedIn member account with w_member_social first.',
      requiredScope: 'w_member_social',
    },
    {
      capability: 'job-search',
      status: 'not-implemented',
      detail:
        'Searching LinkedIn for jobs requires Talent Solutions partner approval this project does not hold; deliberately not implemented. User-owned job TRACKING is available separately (see job-tracking).',
    },
    {
      capability: 'job-tracking',
      status: ctx.jobs === undefined ? 'disabled' : 'available',
      detail:
        ctx.jobs === undefined
          ? 'Persistent job tracking requires a database (DATABASE_URL); this deployment is local memory mode.'
          : 'User-owned job records: dedup by source URL, status stages, notes, follow-up deadlines, prep documents, export and delete.',
    },
    {
      capability: 'external-research',
      status: ctx.research === undefined ? 'disabled' : 'available',
      detail:
        ctx.research === undefined
          ? 'Research adapters require a database (DATABASE_URL); this deployment is local memory mode.'
          : ctx.research.registry.get('public-web')?.enabled === true
            ? 'Permitted public web fetch on configured origins (SSRF-guarded, no redirects, bounded) + user-supplied records with provenance.'
            : 'Research adapters are present but disabled by configuration (RESEARCH_ENABLED/RESEARCH_ALLOWED_ORIGINS); user-supplied records still work. Adapters never search LinkedIn.',
    },
    {
      capability: 'prospect-outreach-workflow',
      status: ctx.outreach === undefined ? 'disabled' : 'available',
      detail: ctx.outreach === undefined
        ? 'Prospect and outreach workflow persistence requires DATABASE_URL.'
        : 'Tenant-scoped prospect deduplication, source provenance, qualification, due follow-up reminders, versioned outreach drafts, explicit review/approval and manual handoff are available. This integration never sends email or LinkedIn messages.',
    },
    {
      capability: 'messaging-outreach',
      status: ctx.messagingDrafts === undefined ? 'disabled' : 'available',
      detail:
        ctx.messagingDrafts === undefined
          ? 'Local message drafts require a database (DATABASE_URL); this deployment is local memory mode.'
          : 'No LinkedIn messaging API is available to this integration (see linkedin_messaging_status for the reason), so SENDING is not implemented and never simulated. Local message DRAFTS (compose/review/manual handoff) are supported.',
    },
    {
      capability: 'linkedin-member-analytics',
      status: 'not-implemented',
      detail:
        'Live member/post analytics require the approved Community Management API product (r_member_postAnalytics / r_member_profileAnalytics) this integration does not hold; deliberately not implemented and not assumed.',
    },
    {
      capability: 'user-supplied-analytics',
      status: ctx.metrics === undefined ? 'disabled' : 'available',
      detail:
        ctx.metrics === undefined
          ? 'Metric storage requires a database (DATABASE_URL); this deployment is local memory mode.'
          : 'User-supplied/imported metric records with mandatory provenance, including atomic batch import; aggregates are labeled calculated and are never presented as actual LinkedIn-reported numbers.',
    },
  ];
  return ok({ capabilities: report, generatedAt: new Date(ctx.now()).toISOString() });
}

function presentDraft(row: {
  id: string;
  tenantId: string;
  userId: string;
  text: string;
  title: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}): Record<string, unknown> {
  return {
    draftId: row.id,
    title: row.title,
    text: row.text,
    version: row.version,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function storeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
