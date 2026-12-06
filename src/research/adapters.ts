/**
 * Permitted-public HTTP research adapter + registry (issue #42 §A/§B).
 *
 * One concrete adapter ships: 'public-web' — fetches a USER-SUPPLIED
 * https URL on the configured origin allowlist (or the allowlist
 * default), extracts a bounded title/snippet. It never queries any
 * search engine by default (no scraping, no undocumented search APIs);
 * the owner can enable additional textual origins via
 * RESEARCH_ALLOWED_ORIGINS (comma-separated host suffixes).
 *
 * Adapters are modular: new ones implement ResearchAdapter and are
 * registered with an enable predicate + provenance factory. The
 * registry is the ONLY place adapter availability is decided, and it
 * reports truth (enabled/disabled + reason) — no adapter pretends to
 * search LinkedIn (LinkedIn is not a research source in this framework).
 */
import {
  ResearchError,
  assertQueryShape,
  clampSnippet,
  researchLog,
  type AdapterCapabilities,
  type ResearchAdapter,
  type ResearchQuery,
  type ResearchResult,
} from './adapterContract.js';
import { guardedFetchText, type PinnedConnection } from './researchFetcher.js';

/** LinkedIn-owned domains are never research-fetch targets, even if an operator adds them to the allowlist. */
export function isLinkedInOwnedHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\*?\./, '').replace(/\.$/, '');
  return ['linkedin.com', 'linkedin.cn', 'licdn.com', 'lnkd.in'].some((domain) => host === domain || host.endsWith(`.${domain}`));
}

/** Owner-configured origin allowlist (env: RESEARCH_ALLOWED_ORIGINS). */
export interface ResearchAdapterConfig {
  /** Host suffixes the public-web adapter may fetch. */
  readonly allowedOrigins: readonly string[];
  /** Master switch (env: RESEARCH_ENABLED, default false). */
  readonly enabled: boolean;
}

export function researchConfigFromEnv(env: NodeJS.ProcessEnv | Record<string, unknown>): ResearchAdapterConfig {
  // Accept BOTH raw process-env strings ('true'/'false'/absent) and the
  // parsed AppConfig booleans (buildPersistentRuntime hands us the
  // validated config object). A boolean passes through; a string must
  // be exactly 'true'; anything else is OFF (fail-closed).
  const rawFlag: unknown = env.RESEARCH_ENABLED;
  const enabled = rawFlag === true || rawFlag === 'true';
  const rawVal: unknown = env.RESEARCH_ALLOWED_ORIGINS;
  const raw = (typeof rawVal === 'string' ? rawVal : '').trim();
  const allowedOrigins = raw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0 && s.includes('.') && !isLinkedInOwnedHost(s))
    .map((s) => s.replace(/\.$/, ''));
  return { enabled, allowedOrigins };
}

/** Extract a bounded title from HTML head (no DOM engine; regex on the
 * first KiB — research snippets, not rendering). */
function htmlTitle(html: string): string {
  const head = html.slice(0, 2048);
  const m = /<title[^>]*>([\s\S]{0,200}?)<\/title>/i.exec(head);
  const t = m?.[1]?.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  return clampSnippet(t && t.length > 0 ? t : '(untitled document)');
}

function textExcerpt(html: string): string {
  const body = html
    // strip script/style blocks, tags, entities-lite; keep it bounded
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
  return clampSnippet(body);
}

const PUBLIC_WEB_CAPABILITIES: AdapterCapabilities = {
  contentKinds: ['public web pages on configured origins (title + bounded text excerpt)'],
  cannotDo: [
    'searching LinkedIn (not a research source in this framework)',
    'searching any search engine (no scraping or undocumented APIs)',
    'accessing private, internal, or non-HTTPS resources',
    'executing JavaScript or rendering pages',
  ],
};

export class PublicWebAdapter implements ResearchAdapter {
  readonly id = 'public-web';
  readonly displayName = 'Permitted public web (user-supplied URLs on configured origins)';
  readonly kind = 'permitted-public' as const;

  constructor(
    private readonly cfg: ResearchAdapterConfig,
    private readonly transport?: ((conn: PinnedConnection) => Promise<{ status: number; headers: Record<string, string | string[] | undefined>; bodyText: string }>) | undefined,
    private readonly now: () => string = () => new Date().toISOString(),
    /** Injected DNS resolver (deterministic SSRF tests); production uses
     * node:dns — validation+pinning happens inside guardedFetchText. */
    private readonly resolver?: ((host: string) => Promise<{ address: string; family: 4 | 6 }[]>) | undefined,
  ) {}

  get enabled(): boolean {
    return this.cfg.enabled && this.cfg.allowedOrigins.length > 0;
  }
  get disabledReason(): string | undefined {
    if (!this.cfg.enabled) return 'research adapters disabled by configuration (RESEARCH_ENABLED != true)';
    if (this.cfg.allowedOrigins.length === 0) return 'no origins configured (RESEARCH_ALLOWED_ORIGINS is empty or contains no valid host suffixes)';
    return undefined;
  }
  get capabilities(): AdapterCapabilities {
    return PUBLIC_WEB_CAPABILITIES;
  }

  async research(query: ResearchQuery): Promise<ResearchResult> {
    assertQueryShape(query);
    if (!this.enabled) {
      // Truthful refusal — never fabricated results (§B).
      throw new ResearchError('public-web adapter is disabled: ' + (this.disabledReason ?? 'not enabled'), 'adapter-disabled');
    }
    const target = query.url ?? undefined;
    if (target === undefined) {
      // This adapter REQUIRES an explicit user-supplied URL; free-text
      // searching is not a capability we legitimately have.
      throw new ResearchError(
        'public-web research requires an explicit user-supplied https URL (free-text web search is not offered)',
        'invalid-input',
      );
    }
    let targetUrl: URL;
    try { targetUrl = new URL(target); } catch { throw new ResearchError('research URL must be an absolute HTTPS URL', 'invalid-input'); }
    if (isLinkedInOwnedHost(targetUrl.hostname)) {
      throw new ResearchError('LinkedIn-owned pages are not permitted research sources; use independent company-owned or public sources and do not use LinkedIn member data for prospecting.', 'adapter-disabled');
    }
    const fetched = await guardedFetchText(target, {
      allowedHostSuffixes: this.cfg.allowedOrigins,
      transport: this.transport,
      resolver: this.resolver,
    });
    researchLog('research:fetched', { bytes: fetched.text.length, origin: 'public-web' });
    const record = {
      title: htmlTitle(fetched.text),
      snippet: textExcerpt(fetched.text),
      url: target,
      provenance: {
        sourceName: htmlTitle(fetched.text),
        provider: this.id,
        sourceUrl: target,
        retrievedAt: this.now(),
        dataOrigin: 'external-fetch' as const,
        providerLimitations: 'bounded single-page text extraction on configured origins; no JavaScript rendering; no search-engine queries',
      },
    };
    const limit = query.limit ?? 5;
    return {
      records: [record].slice(0, limit),
      note: 'Retrieved one permitted public page (user-supplied URL, allowlisted origin). No other sources were queried.',
    };
  }
}

/** User-supplied-data "adapter": never fetches; wraps user-provided data
 * records with honest provenance (dataOrigin: 'user-supplied'). It is
 * ALWAYS available — it is local, no network, no provider. This keeps
 * "empty provider configurations" truthful: user data still works,
 * external fetch adapters honestly report themselves disabled. */
export class UserSuppliedDataAdapter implements ResearchAdapter {
  readonly id = 'user-data';
  readonly displayName = 'User-supplied research records (local, no external provider)';
  readonly kind = 'user-data' as const;
  readonly enabled = true;
  readonly disabledReason = undefined;

  readonly capabilities: AdapterCapabilities = {
    contentKinds: ['user-supplied records pasted/imported by the user (URL, title, notes)'],
    cannotDo: [
      'searching LinkedIn',
      'fetching or verifying any external page (local-only by design)',
    ],
  };

  constructor(private readonly now: () => string = () => new Date().toISOString()) {}

  research(query: ResearchQuery): Promise<ResearchResult> {
    assertQueryShape(query);
    if (query.url === undefined) {
      return Promise.reject(new ResearchError('user-data research requires a sourceUrl for the record', 'invalid-input'));
    }
    let u: URL;
    try {
      u = new URL(query.url);
    } catch {
      return Promise.reject(new ResearchError('user-supplied sourceUrl is not a valid absolute URL', 'invalid-input'));
    }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') {
      return Promise.reject(new ResearchError('user-supplied sourceUrl must be http(s)', 'invalid-input'));
    }
    return Promise.resolve(this.wrapRecord(query, u));
  }

  private wrapRecord(query: ResearchQuery, u: URL): ResearchResult {
    // NOTE: user-supplied URLs are stored as DATA (provenance) — they are
    // never fetched by this adapter, so SSRF rules above do not apply to
    // merely STORING them. Only the public-web adapter fetches, and only
    // through the guarded fetcher.
    return {
      records: [{
        title: clampSnippet(query.query),
        snippet: clampSnippet(`User-supplied research record (data origin: user input; not fetched). Reference: ${u.hostname}`),
        url: u.href,
        provenance: {
          sourceName: 'user-supplied record',
          provider: this.id,
          sourceUrl: u.href,
          retrievedAt: this.now(),
          dataOrigin: 'user-supplied',
          providerLimitations: 'record content is user-provided and unverified; no external fetch occurred',
        },
      }],
      note: 'Stored a user-supplied research record with provenance. Nothing was fetched or fabricated.',
    };
  }
}

export interface RegisteredAdapter {
  readonly adapter: ResearchAdapter;
  readonly enabled: boolean;
  readonly reason?: string | undefined;
}

/** The registry: adapter list + truthful capability report (§A). */
export class ResearchAdapterRegistry {
  private readonly adapters = new Map<string, RegisteredAdapter>();

  register(adapter: ResearchAdapter): void {
    this.adapters.set(adapter.id, { adapter, enabled: adapter.enabled, reason: adapter.disabledReason });
  }

  get(id: string): RegisteredAdapter | undefined {
    return this.adapters.get(id);
  }

  list(): readonly RegisteredAdapter[] {
    return [...this.adapters.values()];
  }

  /** Truthful capability report for the tools layer. */
  capabilityReport(): {
    researchEnabled: boolean;
    adapters: {
      id: string;
      kind: string;
      enabled: boolean;
      reason?: string | undefined;
      contentKinds: readonly string[];
      cannotDo: readonly string[];
    }[];
  } {
    const entries = this.list().map(({ adapter, enabled, reason }) => ({
      id: adapter.id,
      kind: adapter.kind,
      enabled,
      reason,
      contentKinds: adapter.capabilities.contentKinds,
      cannotDo: adapter.capabilities.cannotDo,
    }));
    const anyEnabled = entries.some((e) => e.enabled);
    return { researchEnabled: anyEnabled, adapters: entries };
  }
}

/** What the tool layer receives: registry + the raw config truth. */
export interface ResearchRuntime {
  readonly registry: ResearchAdapterRegistry;
  readonly config: ResearchAdapterConfig;
}

export function buildRegistry(cfg: ResearchAdapterConfig): ResearchAdapterRegistry {
  const reg = new ResearchAdapterRegistry();
  // Production transport: pinnedFetchText inside guardedFetchText —
  // validated-IP socket, original-hostname SNI/cert verification.
  reg.register(new PublicWebAdapter(cfg));
  reg.register(new UserSuppliedDataAdapter());
  return reg;
}
