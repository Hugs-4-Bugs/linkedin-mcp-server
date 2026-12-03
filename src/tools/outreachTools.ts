/** Compliant prospecting and manual outreach workflow tools (issue #59). */
import { z } from 'zod';
import type { ToolPolicy } from '../policy/toolPolicy.js';
import type { ToolContext } from './toolContext.js';
import type { ToolResult } from './connectionTools.js';
import { OutreachError, PROSPECT_STAGES, OUTREACH_CHANNELS, OUTREACH_DRAFT_STATES, type ProspectStage, type OutreachDraftState } from '../outreach/outreachStore.js';

const READ: ToolPolicy = { requiredScopes: [], effects: 'read', confirmation: 'none', audit: true };
const PREPARE: ToolPolicy = { requiredScopes: [], effects: 'write', confirmation: 'none', audit: true };
const CONFIRMED_PREPARE: ToolPolicy = { requiredScopes: [], effects: 'write', confirmation: 'confirmation-required', audit: true };

export const OUTREACH_PROSPECT_UPSERT_INPUT = z.object({
  companyName: z.string().trim().min(1).max(200),
  website: z.url().max(2048),
  sourceUrl: z.url().max(2048),
  sourceName: z.string().trim().min(1).max(200),
  retrievedAt: z.string().datetime({ offset: true }),
}).strict();
export const OUTREACH_PROSPECT_LIST_INPUT = z.object({
  stage: z.enum(PROSPECT_STAGES).optional(),
  limit: z.number().int().min(1).max(100).optional(),
}).strict();
export const OUTREACH_PROSPECT_UPDATE_INPUT = z.object({
  id: z.string().min(1).max(64),
  stage: z.enum(PROSPECT_STAGES),
  qualificationScore: z.number().int().min(0).max(100).nullable(),
  notes: z.string().max(4000),
  nextFollowUpAt: z.string().datetime({ offset: true }).nullable(),
}).strict();
export const OUTREACH_DRAFT_CREATE_INPUT = z.object({
  prospectId: z.string().min(1).max(64),
  channel: z.enum(OUTREACH_CHANNELS),
  subject: z.string().max(200).optional(),
  body: z.string().trim().min(1).max(5000),
}).strict();
export const OUTREACH_DRAFT_TRANSITION_INPUT = z.object({
  draftId: z.string().min(1).max(64),
  expectedVersion: z.number().int().min(1),
  nextStatus: z.enum(OUTREACH_DRAFT_STATES),
  confirm: z.literal(true),
}).strict();
export const OUTREACH_OUTCOME_INPUT = z.object({
  prospectId: z.string().min(1).max(64),
  stage: z.enum(['replied', 'meeting', 'won', 'lost']),
  note: z.string().max(2000).default(''),
}).strict();
export const OUTREACH_EVENTS_INPUT = z.object({ prospectId: z.string().min(1).max(64) }).strict();
export const OUTREACH_EMPTY_INPUT = z.object({}).strict();

export const OUTREACH_PROSPECT_UPSERT_SPEC = {
  name: 'linkedin_outreach_prospect_upsert', title: 'Save or refresh a researched prospect',
  description: 'Saves a company prospect with source provenance. Deduplicates by normalized company website within the current tenant/user. This records research only; it does not contact the company.',
  inputSchema: OUTREACH_PROSPECT_UPSERT_INPUT, policy: PREPARE,
};
export const OUTREACH_PROSPECT_LIST_SPEC = {
  name: 'linkedin_outreach_prospect_list', title: 'List outreach prospects',
  description: 'Lists only the current user’s prospects, optionally filtered by pipeline stage.',
  inputSchema: OUTREACH_PROSPECT_LIST_INPUT, policy: READ,
};
export const OUTREACH_PROSPECT_UPDATE_SPEC = {
  name: 'linkedin_outreach_prospect_update', title: 'Update prospect qualification and follow-up',
  description: 'Updates qualification score, pipeline stage, notes and next follow-up time for an owned prospect.',
  inputSchema: OUTREACH_PROSPECT_UPDATE_INPUT, policy: PREPARE,
};
export const OUTREACH_FOLLOWUPS_DUE_SPEC = {
  name: 'linkedin_outreach_followups_due', title: 'List due prospect follow-ups',
  description: 'Lists owned prospects whose follow-up time is due. It does not send messages or trigger external actions.',
  inputSchema: OUTREACH_EMPTY_INPUT, policy: READ,
};
export const OUTREACH_DRAFT_CREATE_SPEC = {
  name: 'linkedin_outreach_draft_create', title: 'Create a personalized outreach draft',
  description: 'Creates a local email or LinkedIn-manual outreach draft linked to an owned prospect. Nothing is sent.',
  inputSchema: OUTREACH_DRAFT_CREATE_INPUT, policy: PREPARE,
};
export const OUTREACH_DRAFT_TRANSITION_SPEC = {
  name: 'linkedin_outreach_draft_transition', title: 'Review, approve or hand off an outreach draft',
  description: 'Moves a draft through draft → reviewed → approved → handed_off with optimistic version checking and confirm=true. handed_off means ready for the user to send manually; this tool never sends.',
  inputSchema: OUTREACH_DRAFT_TRANSITION_INPUT, policy: CONFIRMED_PREPARE,
};
export const OUTREACH_OUTCOME_SPEC = {
  name: 'linkedin_outreach_record_outcome', title: 'Record a prospect response or outcome',
  description: 'Records a human-reported reply, meeting, win or loss. Clears follow-up scheduling for won/lost outcomes.',
  inputSchema: OUTREACH_OUTCOME_INPUT, policy: PREPARE,
};
export const OUTREACH_EVENTS_SPEC = {
  name: 'linkedin_outreach_events', title: 'Read a prospect workflow audit trail',
  description: 'Returns append-only workflow events for an owned prospect.',
  inputSchema: OUTREACH_EVENTS_INPUT, policy: READ,
};

function ok(payload: object): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(payload) }], isError: false };
}
function fail(message: string, code: string): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify({ error: message, code }) }], isError: true };
}
function store(ctx: ToolContext) {
  return ctx.outreach;
}
function unavailable(): ToolResult {
  return fail('Prospect outreach workflows require persistent storage (DATABASE_URL).', 'not-available');
}
function handleError(err: unknown): ToolResult {
  if (err instanceof OutreachError) return fail(err.message, err.code);
  return fail('Outreach workflow operation failed.', 'unexpected');
}

export async function outreachProspectUpsertTool(ctx: ToolContext, input: z.infer<typeof OUTREACH_PROSPECT_UPSERT_INPUT>): Promise<ToolResult> {
  const s = store(ctx); if (s === undefined) return unavailable();
  try {
    const result = await s.upsertProspect({ tenantId: ctx.tenant.tenantId, userId: ctx.tenant.userId, ...input }, new Date(ctx.now()).toISOString());
    return ok({ ...result, note: 'Prospect research saved with provenance. No outreach was sent.' });
  } catch (err) { return handleError(err); }
}
export async function outreachProspectListTool(ctx: ToolContext, input: z.infer<typeof OUTREACH_PROSPECT_LIST_INPUT>): Promise<ToolResult> {
  const s = store(ctx); if (s === undefined) return unavailable();
  try {
    const prospects = await s.listProspects(ctx.tenant.tenantId, ctx.tenant.userId, { ...(input.stage !== undefined ? { stage: input.stage } : {}), ...(input.limit !== undefined ? { limit: input.limit } : {}) });
    return ok({ count: prospects.length, prospects });
  } catch (err) { return handleError(err); }
}
export async function outreachProspectUpdateTool(ctx: ToolContext, input: z.infer<typeof OUTREACH_PROSPECT_UPDATE_INPUT>): Promise<ToolResult> {
  const s = store(ctx); if (s === undefined) return unavailable();
  try {
    const prospect = await s.updateProspect(ctx.tenant.tenantId, ctx.tenant.userId, input.id, {
      stage: input.stage as ProspectStage, qualificationScore: input.qualificationScore,
      notes: input.notes, nextFollowUpAt: input.nextFollowUpAt,
    }, new Date(ctx.now()).toISOString());
    return ok({ prospect });
  } catch (err) { return handleError(err); }
}
export async function outreachFollowupsDueTool(ctx: ToolContext): Promise<ToolResult> {
  const s = store(ctx); if (s === undefined) return unavailable();
  try {
    const prospects = await s.listDueFollowUps(ctx.tenant.tenantId, ctx.tenant.userId, new Date(ctx.now()).toISOString());
    return ok({ count: prospects.length, prospects, note: 'Due follow-ups are reminders only; no message is sent.' });
  } catch (err) { return handleError(err); }
}
export async function outreachDraftCreateTool(ctx: ToolContext, input: z.infer<typeof OUTREACH_DRAFT_CREATE_INPUT>): Promise<ToolResult> {
  const s = store(ctx); if (s === undefined) return unavailable();
  try {
    const draft = await s.createDraft({ tenantId: ctx.tenant.tenantId, userId: ctx.tenant.userId, prospectId: input.prospectId, channel: input.channel, ...(input.subject !== undefined ? { subject: input.subject } : {}), body: input.body }, new Date(ctx.now()).toISOString());
    return ok({ draft, note: 'Draft created locally. Sending is not supported; review and send manually through your chosen channel.' });
  } catch (err) { return handleError(err); }
}
export async function outreachDraftTransitionTool(ctx: ToolContext, input: z.infer<typeof OUTREACH_DRAFT_TRANSITION_INPUT>): Promise<ToolResult> {
  const s = store(ctx); if (s === undefined) return unavailable();
  try {
    const draft = await s.transitionDraft(ctx.tenant.tenantId, ctx.tenant.userId, input.draftId, input.expectedVersion, input.nextStatus as OutreachDraftState, new Date(ctx.now()).toISOString());
    return ok({ draft, note: draft.status === 'handed_off' ? 'Approved draft handed off for manual sending. No automated message was sent.' : 'Draft workflow state updated.' });
  } catch (err) { return handleError(err); }
}
export async function outreachRecordOutcomeTool(ctx: ToolContext, input: z.infer<typeof OUTREACH_OUTCOME_INPUT>): Promise<ToolResult> {
  const s = store(ctx); if (s === undefined) return unavailable();
  try {
    const prospect = await s.recordOutcome(ctx.tenant.tenantId, ctx.tenant.userId, input.prospectId, input.stage, input.note, new Date(ctx.now()).toISOString());
    return ok({ prospect });
  } catch (err) { return handleError(err); }
}
export async function outreachEventsTool(ctx: ToolContext, input: z.infer<typeof OUTREACH_EVENTS_INPUT>): Promise<ToolResult> {
  const s = store(ctx); if (s === undefined) return unavailable();
  try {
    const events = await s.listEvents(ctx.tenant.tenantId, ctx.tenant.userId, input.prospectId);
    return ok({ count: events.length, events });
  } catch (err) { return handleError(err); }
}
