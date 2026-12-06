/**
 * Master assignment step 14 — user-controlled autonomy: tier model.
 *
 * Every consequential tool/action class maps to a tier; the tier decides
 * what enforcement is REQUIRED before execution. The model is a pure
 * policy check (no I/O) so it can be applied at every dispatch point
 * and tested exhaustively.
 *
 * Tier A — READ: analysis, discovery, research. No confirmation.
 * Tier B — PREPARE: drafts, previews, recommendations. No side effects
 *          on LinkedIn; no confirmation (the artifact is returned, the
 *          human decides).
 * Tier C — AUTONOMOUS EXECUTION: bounded, durable, user-configured
 *          automation (scheduled posts). Requires: explicit confirm at
 *          creation, durable queue, cancellation, bounded retries, full
 *          safety stack at fire time, audit records.
 * Tier D — HIGH-IMPACT: irreversible/consequential actions (job
 *          applications, consequential messaging, anything touching a
 *          third party beyond the user's own account). Currently NO
 *          tool occupies this tier — LinkedIn does not offer supported
 *          APIs for these classes; the model exists so any future tool
 *          is forced to declare it and to require per-action human
 *          confirmation + narrowly-configured authorization.
 *
 * Tier E — CONFIRMED SELF-ACCOUNT WRITE: immediate external asset mutations
 *          such as image/video/document uploads. Requires per-action
 *          confirmation but does not use the scheduled-post durable queue.
 *
 * External content (posts, messages, job descriptions, profiles) can
 * NEVER relax a tier: classify() takes only the action class + flags,
 * never payload text. Tiers are properties of the ACTION, not of the
 * data flowing through it — the defense against prompt injection at
 * the policy layer.
 */
export type AutonomyTier = 'A' | 'B' | 'C' | 'D' | 'E';

export interface TierPolicy {
  readonly tier: AutonomyTier;
  readonly label: string;
  /** Structural confirmation required at the tool schema (confirm:true). */
  readonly requiresConfirmation: boolean;
  /** Side effects on LinkedIn or third parties. */
  readonly sideEffects: 'none' | 'self-account' | 'third-party';
  /** Must run through a durable, cancellable, bounded-retry mechanism. */
  readonly durableExecutionRequired: boolean;
  /** Per-action human confirmation even when configured autonomously. */
  readonly perActionConfirmation: boolean;
}

export const TIERS: Readonly<Record<AutonomyTier, TierPolicy>> = {
  A: {
    tier: 'A', label: 'read-and-analyze',
    requiresConfirmation: false, sideEffects: 'none',
    durableExecutionRequired: false, perActionConfirmation: false,
  },
  B: {
    tier: 'B', label: 'prepare',
    requiresConfirmation: false, sideEffects: 'none',
    durableExecutionRequired: false, perActionConfirmation: false,
  },
  C: {
    tier: 'C', label: 'authorized-execution',
    requiresConfirmation: true, sideEffects: 'self-account',
    durableExecutionRequired: true, perActionConfirmation: false,
  },
  D: {
    tier: 'D', label: 'high-impact',
    requiresConfirmation: true, sideEffects: 'third-party',
    durableExecutionRequired: false, perActionConfirmation: true,
  },
  E: {
    tier: 'E', label: 'confirmed-self-account-write',
    requiresConfirmation: true, sideEffects: 'self-account',
    durableExecutionRequired: false, perActionConfirmation: true,
  },
};

/** The tool-catalog tier assignment. One place, exhaustive, test-enforced
 * to cover every registered tool — a new tool cannot ship unclassified. */
export const TOOL_TIERS: Readonly<Record<string, AutonomyTier>> = {
  status: 'A',
  // connect initiates a 3-party OAuth redirect: the human confirms the
  // action BY COMPLETING the provider's consent screen — a stronger
  // per-action gate than any schema literal. Tier C by consequence.
  linkedin_connect: 'C',
  linkedin_status: 'A',
  linkedin_disconnect: 'C',
  linkedin_get_my_profile: 'A',
  linkedin_list_granted_scopes: 'A',
  linkedin_draft_post: 'B',
  // Batch 1 (issue #39): persistent drafts are local user content —
  // tier B for writes (user-owned store), tier A for reads/catalog.
  linkedin_save_draft: 'B',
  linkedin_list_drafts: 'A',
  linkedin_get_draft: 'A',
  linkedin_update_draft: 'B',
  linkedin_delete_draft: 'B',
  linkedin_capabilities: 'A',
  // Batch 2 (issue #40): media upload is a write to the account's asset
  // library (tier B); media PUBLISHING is publishing (tier C, same as
  // text publish).
  linkedin_upload_media: 'E',
  linkedin_publish_post_with_media: 'C',
  linkedin_upload_document: 'E',
  linkedin_publish_post_with_document: 'C',
  linkedin_upload_video: 'E',
  linkedin_publish_post_with_video: 'C',
  linkedin_preview_post: 'B',
  linkedin_publish_post: 'C',
  linkedin_schedule_post: 'C',
  linkedin_update_scheduled_post: 'C',
  linkedin_list_scheduled_posts: 'A',
  linkedin_cancel_scheduled_post: 'C',
  // Batch 4 (issue #42): research + job tracking are LOCAL user tools.
  // No LinkedIn interaction of any kind; research_fetch is a bounded,
  // allowlisted read of permitted public pages (tier B write to the
  // owner's research state is not needed — it is read-only, tier A),
  // jobs are local writes (tier B, like drafts), reads tier A.
  research_status: 'A',
  research_fetch: 'A',
  research_save: 'B',
  job_create: 'B',
  job_list: 'A',
  job_get: 'A',
  job_set_status: 'B',
  job_add_note: 'B',
  job_follow_up: 'B',
  job_document_add: 'B',
  job_document_list: 'A',
  job_document_delete: 'B',
  job_delete: 'B',
  job_export: 'A',
  job_application_checklist: 'A',
  // Batch 5 (issue #43): truthful status reads (tier A), local drafts and
  // metric records are user-owned writes (tier B). There is no tier-C/D
  // entry BECAUSE there is no sending capability at all — by design.
  linkedin_messaging_status: 'A',
  linkedin_message_draft_save: 'B',
  linkedin_message_draft_list: 'A',
  linkedin_message_draft_get: 'A',
  linkedin_message_draft_update: 'B',
  linkedin_message_draft_delete: 'B',
  linkedin_analytics_status: 'A',
  linkedin_metric_record: 'B',
  linkedin_metric_import: 'B',
  linkedin_metric_list: 'A',
  linkedin_metric_delete: 'B',
  linkedin_metric_aggregate: 'A',
  linkedin_metric_summary: 'A',
  linkedin_outreach_prospect_upsert: 'B',
  linkedin_outreach_prospect_list: 'A',
  linkedin_outreach_prospect_update: 'B',
  linkedin_outreach_followups_due: 'A',
  linkedin_outreach_draft_create: 'B',
  linkedin_outreach_draft_transition: 'B',
  linkedin_outreach_record_outcome: 'B',
  linkedin_outreach_events: 'A',
};

export interface TierDecision {
  readonly allowed: boolean;
  readonly tier: AutonomyTier;
  readonly policy: TierPolicy;
  readonly reason?: string;
}

/**
 * Decide whether an action class may run under the supplied controls.
 * Pure function of (tool, confirmFlag, durable). Payload content is
 * deliberately not an input — external text cannot change a decision.
 */
export function classify(tool: string, input: { confirm?: boolean; durable?: boolean }): TierDecision {
  const tier = TOOL_TIERS[tool];
  if (tier === undefined) {
    // Unknown tools are not "tier A by default": they are REFUSED. An
    // unclassified action has no policy evidence; failing closed is the
    // only safe default.
    return {
      allowed: false,
      tier: 'D',
      policy: TIERS.D,
      reason: `tool not classified in the autonomy tier catalog: ${tool}`,
    };
  }
  const policy = TIERS[tier];
  if (policy.requiresConfirmation && input.confirm !== true) {
    return { allowed: false, tier, policy, reason: `${tool} is tier ${tier} (${policy.label}): explicit confirm:true required` };
  }
  if (policy.durableExecutionRequired && input.durable === false) {
    return { allowed: false, tier, policy, reason: `${tool} requires durable execution infrastructure` };
  }
  return { allowed: true, tier, policy };
}

/** Tier of a tool, or undefined when unclassified (callers treat as fail-closed). */
export function tierOf(tool: string): AutonomyTier | undefined {
  return TOOL_TIERS[tool];
}
