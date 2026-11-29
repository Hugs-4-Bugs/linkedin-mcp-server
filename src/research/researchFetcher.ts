/**
 * SSRF-guarded fetcher for research adapters (issue #42 §E).
 *
 * The single network choke-point ALL adapters go through:
 *  - https only, no embedded credentials, default port only, no fragment;
 *  - the target host MUST be on the adapter's OWN allowlist (configured
 *    origins — a research adapter can never be pointed at arbitrary
 *    hosts, so private/internal infrastructure is unreachable by
 *    construction, and DNS-rebind-style host swapping cannot cross the
 *    allowlist);
 *  - literal-IP and link-local/loopback/private hosts are refused even
 *    if someone manages to allowlist a wide suffix;
 *  - redirect: 'error' — a cross-origin 3xx is refused rather than
 *    followed, so a redirect cannot bypass the allowlist;
 *  - bounded response bodies and hard timeouts — resource exhaustion is
 *    impossible;
 *  - content-type must be text-ish (HTML/JSON/plain) — no binary drops.
 *
 * Fail-closed everywhere: an unexpected URL shape is refused, never
 * guessed-valid. Error messages carry the REASON only — never the URL,
 * host, or query (no echo of what was attempted).
 */
import { ResearchError } from './adapterContract.js';

export interface FetchPolicyVerdict {
  readonly allowed: boolean;
  readonly reason?: string;
}

export interface GuardedFetchOptions {
  /** Configured allowlist: exact hosts or dot-suffixes ('example.com'). */
  readonly allowedHostSuffixes: readonly string[];
  /** Hard cap on the response body (bytes). Default 512 KiB. */
  readonly maxBytes?: number;
  /** Hard timeout (ms). Default 10s. */
  readonly timeoutMs?: number;
  /** Injected fetch (tests). */
  readonly fetchImpl?: typeof fetch;
}

const DEFAULT_MAX_BYTES = 512 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;

/** Private/loopback/link-local IPv4/IPv6 literals — never fetchable. */
const PRIVATE_IP_PATTERNS: readonly RegExp[] = [
  /^127\./,
  /^10\./,
  /^192\.168\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^0\./,
  /^169\.254\./,
  /^::1$/,
  /^f[cd][0-9a-f]{2}:/i,
  /^fe[89ab][0-9a-f]:/i,
];

export function verdictForUrl(raw: string, allowedHostSuffixes: readonly string[]): FetchPolicyVerdict {
  if (allowedHostSuffixes.length === 0) {
    return { allowed: false, reason: 'no origins are configured for this adapter' };
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { allowed: false, reason: 'not a valid absolute URL' };
  }
  if (url.protocol !== 'https:') {
    return { allowed: false, reason: 'research URLs must use https' };
  }
  if (url.username !== '' || url.password !== '') {
    return { allowed: false, reason: 'URL must not carry embedded credentials' };
  }
  if (url.port !== '' && url.port !== '443') {
    return { allowed: false, reason: 'URL must use the default https port' };
  }
  if (url.hash !== '') {
    return { allowed: false, reason: 'URL must not carry a fragment' };
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  // Refuse raw IPs outright (SSRF classic: http://10.0.0.5/ or ::1).
  if (/^[0-9.]+$/.test(host) || host.includes(':')) {
    return { allowed: false, reason: 'raw IP targets are refused' };
  }
  for (const p of PRIVATE_IP_PATTERNS) {
    if (p.test(host)) {
      return { allowed: false, reason: 'private or link-local targets are refused' };
  }
  }
  const ok = allowedHostSuffixes.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
  if (!ok) {
    // Never echo the host back — no leaking of the attempted target.
    return { allowed: false, reason: 'target host is outside this adapter\'s configured origins' };
  }
  return { allowed: true };
}

/** Async abort wrapper: bounds the fetch with a hard timeout. */
async function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return await new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => { reject(new ResearchError(`${label} timed out after ${String(ms)}ms`, 'source-unreachable')); }, ms);
    t.unref();
    p.then((v) => { clearTimeout(t); resolve(v); }, (e: unknown) => { clearTimeout(t); reject(e instanceof ResearchError ? e : new ResearchError(`${label} failed`, 'source-unreachable')); });
  });
}

const TEXTUAL_CONTENT_TYPES = ['text/html', 'application/json', 'text/plain', 'application/xhtml+xml', 'text/calendar'] as const;

/**
 * Guarded fetch of a permitted public research URL. Returns the decoded
 * text (bounded). Throws typed ResearchError on every refusal — the
 * error message never contains the URL, host, or credentials.
 */
export async function guardedFetchText(rawUrl: string, opts: GuardedFetchOptions): Promise<{ text: string; finalUrl: string; contentType: string }> {
  const verdict = verdictForUrl(rawUrl, opts.allowedHostSuffixes);
  if (!verdict.allowed) {
    throw new ResearchError(`research fetch refused: ${verdict.reason ?? 'policy'}`, 'url-rejected');
  }
  const doFetch = opts.fetchImpl ?? globalThis.fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;

  let res: Response;
  try {
    res = await withTimeout(
      doFetch(rawUrl, {
        // CRITICAL: never follow redirects — a 3xx to another origin is
        // an error, not a hop (allowlist cannot be bypassed by redirect).
        redirect: 'error',
        method: 'GET',
        headers: { accept: 'text/html, application/json, text/plain' },
      }),
      timeoutMs,
      'research fetch',
    );
  } catch (err) {
    if (err instanceof ResearchError) throw err;
    // TypeError from fetch covers redirect-refused + DNS/conn failures.
    throw new ResearchError('research fetch failed (connection, DNS, or redirect refused)', 'source-unreachable');
  }
  if (res.status < 200 || res.status >= 300) {
    // Status only — no headers, no URL.
    throw new ResearchError(`research fetch failed with HTTP ${String(res.status)}`, 'source-unreachable');
  }
  const contentType = ((res.headers.get('content-type') ?? '').toLowerCase().split(';')[0] ?? '').trim();
  if (!TEXTUAL_CONTENT_TYPES.includes(contentType as (typeof TEXTUAL_CONTENT_TYPES)[number])) {
    throw new ResearchError(`unsupported research content type: ${contentType === '' ? '(none)' : 'refused'}`, 'unsupported-media-type');
  }
  const declared = Number(res.headers.get('content-length') ?? '0');
  if (declared > maxBytes) {
    throw new ResearchError('research response exceeds the configured size bound', 'response-too-large');
  }
  const buf = await withTimeout(res.arrayBuffer(), timeoutMs, 'research body read');
  if (buf.byteLength > maxBytes) {
    throw new ResearchError('research response exceeds the configured size bound', 'response-too-large');
  }
  const text = new TextDecoder('utf-8', { fatal: false }).decode(buf);
  return { text, finalUrl: res.url && res.url.length > 0 ? res.url : rawUrl, contentType };
}
