/**
 * Research adapter framework (issue #42 / Batch 4).
 *
 * Modular, extensible adapters for PERMITTED external research sources
 * only. The contract every adapter must satisfy:
 *  - identify itself (id, displayName, kind);
 *  - report capability truthfully (enabled/disabled + reason, and what it
 *    can and cannot search — no adapter may pretend to search LinkedIn:
 *    LinkedIn is not a research source in this framework at all);
 *  - carry provenance on every result (source name, provider, source
 *    URL, retrieval timestamp, data origin, provider limitations);
 *  - fail typed (ResearchError with a code) instead of throwing raw.
 *
 * Compliance invariants (issue #42): no LinkedIn scraping, no browser
 * automation, no session cookies, no unofficial endpoints, no
 * republishing restricted LinkedIn content. Nothing in this module can
 * express any of those: adapters fetch only their OWN configured
 * allow-listed origins via the guarded fetch (see researchFetcher.ts).
 */
import { createLogger } from '../observability/logger.js';

const log = createLogger('research:adapters');

/** Typed adapter-layer error surfaced to MCP as a tool code. */
export class ResearchError extends Error {
  constructor(
    message: string,
    readonly code:
      | 'adapter-disabled'
      | 'adapter-misconfigured'
      | 'source-unreachable'
      | 'url-rejected'
      | 'invalid-input'
      | 'rate-limited'
      | 'response-too-large'
      | 'unsupported-media-type',
  ) {
    super(message);
    this.name = 'ResearchError';
  }
}

/** Full provenance block every research result MUST carry (issue #42). */
export interface ResearchProvenance {
  /** Human-readable source name (page/site/record title). */
  readonly sourceName: string;
  /** Adapter/provider id that produced the result. */
  readonly provider: string;
  /** URL the record was retrieved from (empty for user-supplied data). */
  readonly sourceUrl: string;
  /** ISO-8601 retrieval timestamp (when WE fetched or received it). */
  readonly retrievedAt: string;
  /** Where the data came from: fetched external page, or user input. */
  readonly dataOrigin: 'external-fetch' | 'user-supplied';
  /** Provider terms/limitations the consumer must be shown. */
  readonly providerLimitations: string;
}

/** A single research record returned by an adapter. */
export interface ResearchRecord {
  readonly title: string;
  readonly snippet: string;
  readonly url: string;
  readonly provenance: ResearchProvenance;
}

/** Static capability report (what this adapter CAN search). */
export interface AdapterCapabilities {
  /** Truthful domains/kinds this adapter can query. */
  readonly contentKinds: readonly string[];
  /** Things it must never be assumed to do (shown in capability output). */
  readonly cannotDo: readonly string[];
}

export interface ResearchQuery {
  /** Free-text query. Adapters bound its length themselves. */
  readonly query: string;
  /** Optional target URL for adapters that support direct fetch. */
  readonly url?: string | undefined;
  readonly limit?: number | undefined;
}

export interface ResearchResult {
  readonly records: readonly ResearchRecord[];
  /** Truthful note when nothing could be retrieved (NEVER fabricated). */
  readonly note: string;
}

/** The adapter contract (issue #42 §A). */
export interface ResearchAdapter {
  readonly id: string;
  readonly displayName: string;
  /** 'official-api' | 'permitted-public' | 'user-url' | 'user-data'. */
  readonly kind: 'official-api' | 'permitted-public' | 'user-url' | 'user-data';
  /** True only when configuration is present and valid. */
  readonly enabled: boolean;
  /** Machine-readable reason whenever enabled === false. */
  readonly disabledReason?: string | undefined;
  readonly capabilities: AdapterCapabilities;
  /** Execute a research query. Disabled adapters MUST throw
   * ResearchError('adapter-disabled') — never fabricate results. */
  research(query: ResearchQuery): Promise<ResearchResult>;
}

/** Shared input bounds (§E input validation). */
export const RESEARCH_QUERY_MAX = 400;
export const RESEARCH_SNIPPET_MAX = 500;
export const RESEARCH_TITLE_MAX = 200;

export function assertQueryShape(query: ResearchQuery): void {
  if (query.query.trim().length === 0) {
    throw new ResearchError('Research query must not be empty.', 'invalid-input');
  }
  if (query.query.length > RESEARCH_QUERY_MAX) {
    throw new ResearchError(`Research query must be at most ${String(RESEARCH_QUERY_MAX)} characters.`, 'invalid-input');
  }
  if (query.limit !== undefined && (query.limit < 1 || query.limit > 20)) {
    throw new ResearchError('Research limit must be 1..20.', 'invalid-input');
  }
}

export function clampSnippet(text: string): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length <= RESEARCH_SNIPPET_MAX ? t : `${t.slice(0, RESEARCH_SNIPPET_MAX)}…`;
}

export function researchLog(event: string, data: Record<string, unknown>): void {
  log.info(event, data);
}
