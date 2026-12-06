/**
 * Tool context: what every registered tool receives besides its arguments.
 * Keeps identity/policy plumbing out of tool bodies.
 */
import type { AppConfig } from '../config/config.js';
import type { TenantContext } from '../identity/tenant.js';
import type { LinkedInConnectionService } from '../auth/linkedin/connectionService.js';
import type { LinkedInOAuthProvider } from '../auth/linkedin/provider.js';
import type { TokenBucket } from '../usage/tokenBucket.js';
import { NoTokenError, type TokenVault } from '../auth/linkedin/tokenVault.js';
import type { PostOperationStore } from '../auth/linkedin/postOperationStore.js';
import type { SqlPostOperationStore, SqlPublishBudget } from '../auth/linkedin/sqlPublishStores.js';

export interface ToolContext {
  config: AppConfig;
  tenant: TenantContext;
  connection: LinkedInConnectionService;
  /** LinkedIn-call budget for this tenant (M4 tools consume from it). */
  callBudget: TokenBucket;
  vault: TokenVault;
  /** OAuth provider (for provider-backed capabilities like userinfo). */
  provider: LinkedInOAuthProvider;
  /** Publication operation ledger (M4 duplicate/write safety, ADR-016). */
  postOps: PostOperationStore | SqlPostOperationStore;
  /** SQL publish budget when persistence is active (ADR-018). */
  publishBudgetSql?: SqlPublishBudget | undefined;
  /** Scheduled-post store when persistence is active (issue #28:
   * disconnect cascade-cancels outstanding schedules). */
  scheduledPosts?: import('../scheduling/scheduledPostStore.js').SqlScheduledPostStore | undefined;
  /** Daily publication budget for this tenant (app safety limit, ADR-015). */
  publishBudget: TokenBucket;
  /** Time source; injectable for deterministic expiry tests. */
  now: () => number;
  /** Persistent draft store (issue #39). Undefined in local stdio mode. */
  drafts?: import('../drafts/draftStore.js').SqlDraftStore | undefined;
  /** Media provider (issue #40) when LINKEDIN_MEDIA_ENABLED. */
  mediaProvider?: import('../auth/linkedin/mediaProvider.js').LinkedInMediaProvider | undefined;
  /** Documents API adapter; only present when explicitly enabled with real LinkedIn OAuth. */
  documentsProvider?: import('../auth/linkedin/documentsProvider.js').LinkedInDocumentsProvider | undefined;
  videosProvider?: import('../auth/linkedin/realVideosProvider.js').LinkedInRealVideosProvider | undefined;
  /**
   * Audit sink (M7 issues #12/#16): tool name + outcome, NEVER payloads or
   * arguments. Undefined in local stdio mode; SQL audit rows in remote
   * mode (wired in serverFactory.toolContext).
   */
  auditSink?: ((tool: string, outcome: 'ok' | 'error') => Promise<void>) | undefined;
  /** Job store (issue #42) when persistence is active. */
  jobs?: import('../jobs/jobStore.js').SqlJobStore | undefined;
  /** Prospect and manual outreach workflow store (issue #59). */
  outreach?: import('../outreach/outreachStore.js').SqlOutreachStore | undefined;
  /** Research framework (issue #42): adapter registry + config. */
  research?: import('../research/adapters.js').ResearchRuntime | undefined;
  /** Messaging registry (issue #43): truthful capability seam. */
  messaging?: import('../messaging/messagingProvider.js').MessagingChannelRegistry | undefined;
  /** Local messaging drafts (issue #43). */
  messagingDrafts?: import('../messaging/messagingDraftStore.js').SqlMessagingDraftStore | undefined;
  /** Analytics metric store (issue #43). */
  metrics?: import('../analytics/analyticsStore.js').SqlAnalyticsStore | undefined;
  /** Approval-gated live LinkedIn analytics provider seam (issue #69); unavailable by default. */
  analyticsProvider?: import('../analytics/analyticsProvider.js').LinkedInAnalyticsProvider | undefined;
}

/** Fetch the decrypted token for a tenant or throw a typed error. */
export async function requireAccessToken(ctx: ToolContext): Promise<string> {
  const tokens = await ctx.vault.get(ctx.tenant);
  if (tokens === undefined || tokens.expiresAt <= ctx.now()) {
    throw new NoTokenError();
  }
  return tokens.accessToken;
}
