/**
 * Research tools (issue #42 §A/§B) — the MCP surface for the adapter
 * framework. Everything here is truthful-by-construction:
 *  - research_status: capability report (enabled/disabled + reasons);
 *  - research_fetch: guarded fetch of a user-supplied URL on the
 *    configured origins, provenance attached;
 *  - research_save: register a user-supplied record (URL/title/notes)
 *    as provenance-bearing data — never fetched, never fabricated.
 *
 * There is deliberately NO "search" tool: free-text web search is not
 * a capability this deployment legitimately has. Adapters never
 * pretend to search LinkedIn (LinkedIn is not a research source here).
 */
import { z } from 'zod';
import type { ToolContext } from './toolContext.js';
import type { ToolResult } from './connectionTools.js';
import { RESEARCH_QUERY_MAX } from '../research/adapterContract.js';

// ---- schemas ---- //

export const ResearchStatusInputSchema = z.object({}).strict();
export type ResearchStatusInput = z.infer<typeof ResearchStatusInputSchema>;

export const ResearchFetchInputSchema = z.object({
  url: z.string().min(1).max(2048),
  query: z.string().min(1).max(RESEARCH_QUERY_MAX),
  limit: z.number().int().min(1).max(20).optional(),
}).strict();
export type ResearchFetchInput = z.infer<typeof ResearchFetchInputSchema>;

export const ResearchSaveInputSchema = z.object({
  sourceUrl: z.string().min(1).max(2048),
  title: z.string().min(1).max(200),
  notes: z.string().max(1000).optional(),
}).strict();
export type ResearchSaveInput = z.infer<typeof ResearchSaveInputSchema>;

// ---- tool specs ---- //

export const RESEARCH_STATUS_TOOL_SPEC = {
  name: 'research_status',
  title: 'Research capability status',
  description:
    'Truthfully reports which research adapters are enabled and why (or why not). Never fabricates availability: disabled/empty configurations are listed with their reason. No network calls.',
  inputSchema: ResearchStatusInputSchema,
  policy: {
    requiredScopes: [],
    effects: 'read' as const,
    confirmation: 'none' as const,
    audit: true,
  },
};

export const RESEARCH_FETCH_TOOL_SPEC = {
  name: 'research_fetch',
  title: 'Fetch a permitted public research page',
  description:
    'Fetches ONE user-supplied https URL on the configured research origins (SSRF-guarded: https only, allowlisted hosts, no redirects, bounded). Returns title + bounded excerpt with provenance (provider, source URL, retrieval time, limitations).',
  inputSchema: ResearchFetchInputSchema,
  policy: {
    requiredScopes: [],
    effects: 'read' as const,
    confirmation: 'none' as const,
    audit: true,
  },
};

export const RESEARCH_SAVE_TOOL_SPEC = {
  name: 'research_save',
  title: 'Register a user-supplied research record',
  description:
    'Registers a user-provided source (URL + title + notes) as a provenance-bearing research record. Nothing is fetched: data origin is recorded as user-supplied. For creating a tracked job record use job_create.',
  inputSchema: ResearchSaveInputSchema,
  policy: {
    requiredScopes: [],
    effects: 'write' as const,
    confirmation: 'none' as const,
    audit: true,
  },
};

// ---- helpers ---- //

function ok(payload: object): ToolResult {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
    isError: false,
  };
}

function fail(message: string, code: string): ToolResult {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify({ error: message, code }) }],
    isError: true,
  };
}

// ---- tools ---- //

export function researchStatusTool(ctx: ToolContext): ToolResult {
  const registry = ctx.research?.registry;
  if (registry === undefined) {
    // Persistence-layer runtime required for research tooling.
    return ok({
      researchEnabled: false,
      reason: 'research framework not initialized (persistence required)',
      adapters: [],
    });
  }
  const report = registry.capabilityReport();
  return ok(report);
}

export async function researchFetchTool(ctx: ToolContext, input: ResearchFetchInput): Promise<ToolResult> {
  const research = ctx.research;
  if (research === undefined) {
    return fail('research framework not initialized (persistence required)', 'not-available');
  }
  const entry = research.registry.get('public-web');
  if (entry?.enabled !== true) {
    // Truthful refusal — NEVER fabricated results (§B).
    return fail(
      'public-web research adapter is disabled: ' + (entry?.reason ?? 'unknown reason'),
      'adapter-disabled',
    );
  }
  try {
    const result = await entry.adapter.research({ query: input.query, url: input.url, limit: input.limit });
    return ok({ records: result.records, note: result.note });
  } catch (err) {
    if (err instanceof Error && 'code' in err) {
      const code = String((err as { code?: unknown }).code);
      const message = err.message;
      return fail(message, code);
    }
    return fail('research fetch failed', 'source-unreachable');
  }
}

export async function researchSaveTool(ctx: ToolContext, input: ResearchSaveInput): Promise<ToolResult> {
  const research = ctx.research;
  if (research === undefined) {
    return fail('research framework not initialized (persistence required)', 'not-available');
  }
  const entry = research.registry.get('user-data');
  if (entry === undefined) {
    return fail('user-data adapter missing from registry', 'not-available');
  }
  try {
    const query = input.notes !== undefined ? `${input.title}\n${input.notes}` : input.title;
    const result = await entry.adapter.research({ query, url: input.sourceUrl });
    // Hand back the provenance-carrying record; the job_create tool can
    // persist it as a job's research provenance.
    return ok({ record: result.records[0], note: result.note });
  } catch (err) {
    if (err instanceof Error && 'code' in err) {
      return fail(err.message, String((err as { code?: unknown }).code));
    }
    return fail('research save failed', 'invalid-input');
  }
}
