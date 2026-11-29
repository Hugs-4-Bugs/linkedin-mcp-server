/**
 * Connection-boundary SSRF enforcement (issue #42 §E — review remediation).
 *
 * Hostname validation alone cannot stop DNS rebinding: an allowlisted
 * hostname can resolve to a private/loopback address, or flip answers
 * between check and use. This module resolves the hostname through
 * Node's dns.lookup BEFORE the outbound connection and validates EVERY
 * returned address; the fetch is then pinned to connect to a validated
 * literal IP (with the original Host header) so the transport cannot
 * perform a second, uncontrolled resolution. That closes the classic
 * time-of-check/time-of-use gap.
 *
 * Fail-closed semantics:
 *  - ANY unsafe answer in a mixed A/AAAA set fails the whole set.
 *  - Literal-IP and IPv4-mapped-IPv6 / zone-id hosts are validated as
 *    addresses directly (and are refused unless they are provably
 *    global-scope public addresses — which they can be if someone
 *    deliberately allowlists an exact public IP; suffix-allowlists
 *    can never match an IP literal, so in practice they are refused).
 *  - Resolution failure is 'unreachable', not a bypass.
 */
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export type AddressFamily = 4 | 6;

export interface ResolvedTarget {
  readonly address: string;
  readonly family: AddressFamily;
}

export type IpClass =
  | 'loopback'
  | 'private'
  | 'link-local'
  | 'unique-local'
  | 'multicast'
  | 'reserved'
  | 'unspecified'
  | 'ipv4-mapped'
  | 'documentation'
  | 'public';

/**
 * Classify a literal IPv4/IPv6 address. Accepts the exact canonical
 * textual forms Node emits; zones are handled by the caller (they are
 * refused outright — a zone id selects a local interface).
 */
export function classifyIp(address: string): IpClass | undefined {
  // Strip a %zone suffix if any got here (caller normally refuses
  // earlier); classify the address part.
  const bare = address.split('%')[0] ?? address;
  const kind = isIP(bare);
  if (kind === 4) return classifyIPv4(bare);
  if (kind === 6) return classifyIPv6(bare);
  return undefined; // not an IP literal at all
}

function classifyIPv4(a: string): IpClass {
  const o = a.split('.').map((x) => Number.parseInt(x, 10));
  const [a1, a2] = [o[0] ?? 0, o[1] ?? 0];
  if (a1 === 0) return 'unspecified';
  if (a1 === 10) return 'private';
  if (a1 === 127) return 'loopback';
  if (a1 === 169 && a2 === 254) return 'link-local';
  if (a1 === 172 && a2 >= 16 && a2 <= 31) return 'private';
  if (a1 === 192 && a2 === 168) return 'private';
  if (a1 === 100 && a2 >= 64 && a2 <= 127) return 'private'; // CGNAT
  if (a1 === 192 && a2 === 0) return 'reserved';
  if (a1 === 198 && (a2 === 18 || a2 === 19)) return 'reserved'; // benchmarking
  if (a1 >= 224 && a1 <= 239) return 'multicast';
  if (a1 >= 240) return 'reserved';
  if (a1 === 192 && a2 === 88) return 'reserved'; // 192.88.99.0/24 (6to4 relay anycast)
  if (a1 === 203 && a2 === 0) return 'reserved'; // 203.0.113.0/24 documentation
  if (a1 === 198 && a2 === 51) return 'documentation'; // 198.51.100.0/24
  if (a1 === 192 && a2 === 0 && o[2] === 2) return 'documentation'; // 192.0.2.0/24
  return 'public';
}

function classifyIPv6(raw: string): IpClass {
  const a = raw.toLowerCase();
  if (a === '::' || a === '::1') return a === '::1' ? 'loopback' : 'unspecified';
  if (a === '::ffff:0:0') return 'unspecified';
  // IPv4-mapped: ::ffff:a.b.c.d — the SAFEST reading is that the
  // mapped v4 governs classification (mapped public = public,
  // mapped private = private). Undici/connect refuses many of these
  // anyway; we classify precisely so tests are exact.
  const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(a);
  const mappedV4 = m?.[1];
  if (mappedV4 !== undefined) {
    const v4 = classifyIPv4(mappedV4);
    // Keep 'ipv4-mapped' distinct for reporting; safety uses the v4 class.
    return v4 === 'public' ? 'ipv4-mapped' : v4;
  }
  const h = expandIPv6(a);
  if (h === undefined) return 'reserved'; // unparsable = unsafe
  const f = Number.parseInt(h[0] ?? '0', 16);
  if ((f & 0xfe00) === 0xfc00) return 'unique-local'; // fc00::/7
  if ((f & 0xffc0) === 0xfe80) return 'link-local';
  if ((f & 0xff00) === 0xff00) return 'multicast';
  if (a.startsWith('2001:db8')) return 'documentation'; // 2001:db8::/32
  if (a.startsWith('100::')) return 'reserved'; // discard-only
  return 'public';
}

/** Expand an IPv6 address to 8 hex groups ('' -> undefined-safe). */
function expandIPv6(a: string): string[] | undefined {
  const halves = a.split('::');
  if (halves.length > 2) return undefined;
  const left = halves[0] === '' ? [] : (halves[0] ?? '').split(':');
  const right = halves.length === 2 ? (halves[1] === '' ? [] : (halves[1] ?? '').split(':')) : [];
  const groups = [...left, ...right];
  if (halves.length === 2) {
    const missing = 8 - groups.length;
    if (missing < 0) return undefined;
    groups.splice(left.length, 0, ...Array.from({ length: missing }, () => '0'));
  }
  if (groups.length !== 8) return undefined;
  return groups.map((g) => g.padStart(4, '0'));
}

const SAFE_CLASSES: ReadonlySet<IpClass> = new Set(['public', 'ipv4-mapped']);

export interface ResolutionVerdict {
  readonly ok: boolean;
  readonly reason?: string;
  /** The validated destination to pin the connection to (first safe one). */
  readonly target?: ResolvedTarget;
}

export interface ResolveOptions {
  /** Injected resolver for deterministic tests. */
  readonly resolver?: ((host: string) => Promise<ResolvedTarget[]>) | undefined;
}

/**
 * Resolve + validate EVERY destination a hostname would connect to.
 * Mixed sets fail closed. Literal IPs are classified directly. The
 * returned target is the exact address the connection must use — the
 * caller pins the connection to it, which is what prevents rebinding
 * (there is no second resolution between validation and use).
 */
export async function resolveValidatedTarget(host: string, opts: ResolveOptions = {}): Promise<ResolutionVerdict> {
  const lower = host.toLowerCase().replace(/\.$/, '');

  // Zone identifiers select a local interface — refused outright.
  if (lower.includes('%')) {
    return { ok: false, reason: 'IPv6 zone identifiers are refused' };
  }

  // Literal IP host: classify directly, no DNS involved.
  const literal = isIP(lower);
  if (literal !== 0) {
    const cls = classifyIp(lower);
    if (cls !== undefined && SAFE_CLASSES.has(cls)) {
      return { ok: true, target: { address: lower, family: literal === 4 ? 4 : 6 } };
    }
    return { ok: false, reason: 'literal IP targets are refused' };
  }

  const resolve = opts.resolver ?? defaultResolve;
  let answers: ResolvedTarget[];
  try {
    answers = await resolve(lower);
  } catch {
    return { ok: false, reason: 'DNS resolution failed' };
  }
  if (answers.length === 0) {
    return { ok: false, reason: 'DNS resolution returned no addresses' };
  }
  // ANY unsafe answer fails the whole set (mixed-answer fail-closed).
  let first: ResolvedTarget | undefined;
  for (const ans of answers) {
    const cls = classifyIp(ans.address);
    if (cls === undefined || !SAFE_CLASSES.has(cls)) {
      return { ok: false, reason: 'host resolves to a non-public destination' };
    }
    first ??= ans;
  }
  if (first === undefined) {
    return { ok: false, reason: 'host resolves to a non-public destination' };
  }
  return { ok: true, target: first };
}

async function defaultResolve(host: string): Promise<ResolvedTarget[]> {
  const r = await lookup(host, { all: true, order: 'verbatim' });
  return r.map((x) => ({ address: x.address, family: x.family === 6 ? 6 : 4 }));
}
