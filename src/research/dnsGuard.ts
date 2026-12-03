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
  // Issue #44 (Run 1): the exported classifier is callable from other
  // modules; a non-string is unclassifiable — fail closed — instead of
  // crashing on .split. (Run 2: resolveValidatedTarget additionally
  // validates record shape + family BEFORE calling this.)
  if (typeof address !== 'string') return undefined;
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
  if (a1 === 192 && a2 === 0 && o[2] === 2) return 'documentation'; // 192.0.2.0/24 TEST-NET-1 (before the 192.0.0 reservation below)
  if (a1 === 192 && a2 === 0) return 'reserved'; // 192.0.0.0/24 special-purpose
  if (a1 === 198 && (a2 === 18 || a2 === 19)) return 'reserved'; // benchmarking
  if (a1 >= 224 && a1 <= 239) return 'multicast';
  if (a1 >= 240) return 'reserved';
  if (a1 === 192 && a2 === 88) return 'reserved'; // 192.88.99.0/24 (6to4 relay anycast)
  if (a1 === 203 && a2 === 0) return 'reserved'; // 203.0.113.0/24 documentation
  if (a1 === 198 && a2 === 51) return 'documentation'; // 198.51.100.0/24
  if (a1 === 192 && a2 === 0 && o[2] === 2) return 'documentation'; // 192.0.2.0/24
  return 'public';
}

/**
 * Expand an IPv6 textual form (compressed, full, and the legacy
 * embedded-IPv4 dotted tail '::ffff:1.2.3.4') into the canonical 32-hex-
 * nibble 128-bit string. Classification MUST operate on this expanded
 * form: textual prefix matching on the compressed form is bypassable
 * ('2001:0db8::' vs '2001:db8::', full-hex IPv4-mapped
 * '0:0:0:0:0:ffff:c0a8:101', IPv4-compatible '::127.0.0.1', …).
 * Unparsable → undefined (callers treat that as unsafe).
 */
function ipv6Bits(raw: string): string | undefined {
  let s = raw.toLowerCase();
  // Embedded IPv4 dotted tail → two hex groups (e.g. ::ffff:1.2.3.4).
  const m = /^(.*:)((?:\d{1,3}\.){3}\d{1,3})$/.exec(s);
  if (m !== null) {
    const octets = (m[2] ?? '').split('.').map((x) => Number.parseInt(x, 10));
    if (octets.length !== 4 || octets.some((o) => Number.isNaN(o) || o < 0 || o > 255)) return undefined;
    const g1 = (((octets[0] ?? 0) << 8) | (octets[1] ?? 0)).toString(16).padStart(4, '0');
    const g2 = (((octets[2] ?? 0) << 8) | (octets[3] ?? 0)).toString(16).padStart(4, '0');
    s = `${m[1] ?? ''}${g1}:${g2}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return undefined;
  const left = halves[0] === '' ? [] : (halves[0] ?? '').split(':');
  const right = halves.length === 2 ? (halves[1] === '' ? [] : (halves[1] ?? '').split(':')) : [];
  const total = left.length + right.length;
  let groups: string[];
  if (halves.length === 2) {
    if (total > 7) return undefined; // '::' must stand for >= 1 group
    groups = [...left, ...Array.from({ length: 8 - total }, () => '0'), ...right];
  } else {
    if (total !== 8) return undefined;
    groups = [...left, ...right];
  }
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return undefined;
  }
  return groups.map((g) => g.padStart(4, '0')).join('');
}

/** Group value of the expanded form (0..7); returns NaN if out of range. */
const groupOf = (b: string, i: number): number => Number.parseInt(b.slice(i * 4, i * 4 + 4), 16);
const isAllZeros = (b: string): boolean => /^0+$/.test(b);

function classifyIPv6(raw: string): IpClass {
  const b = ipv6Bits(raw);
  if (b === undefined) return 'reserved'; // unparsable = unsafe

  // ::1 loopback / :: unspecified — exact.
  if (b === '0'.repeat(31) + '1') return 'loopback';
  if (isAllZeros(b)) return 'unspecified';

  // IPv4-mapped ::ffff:0:0/96 (ANY textual spelling, incl. full-hex
  // 0:0:0:0:0:ffff:c0a8:101): groups 0-4 zero, group 5 = ffff. The
  // embedded v4 (groups 6-7) governs classification (mapped public = the
  // one documented passable exception; mapped private/loopback/… = the
  // v4's unsafe class).
  if (groupOf(b, 5) === 0xffff && groupOf(b, 0) === 0 && groupOf(b, 1) === 0 && groupOf(b, 2) === 0 && groupOf(b, 3) === 0 && groupOf(b, 4) === 0) {
    const v4 = classifyIPv4(v4OfGroups(b, 6));
    return v4 === 'public' ? 'ipv4-mapped' : v4;
  }
  // IPv4-compatible ::a.b.c.d (deprecated RFC 4291 form; ::/96 with a
  // nonzero low 32 bits): the embedded v4 governs — '::127.0.0.1' is
  // loopback, never 'public'.
  if (groupOf(b, 0) === 0 && groupOf(b, 1) === 0 && groupOf(b, 2) === 0 && groupOf(b, 3) === 0 && groupOf(b, 4) === 0 && groupOf(b, 5) === 0 && !isAllZeros(b)) {
    return classifyIPv4(v4OfGroups(b, 6));
  }

  // 6to4 2002::/16 — embedded IPv4 in groups 1-2. Conservative: even a
  // public-embedded 6to4 address is refused (no relay justification).
  if (groupOf(b, 0) === 0x2002) {
    const v4 = classifyIPv4(v4OfGroups(b, 1));
    return v4 === 'public' ? 'reserved' : v4;
  }
  // Teredo 2001:0::/32 — refused wholesale.
  if (groupOf(b, 0) === 0x2001 && groupOf(b, 1) === 0x0000) return 'reserved';
  // Benchmarking 2001:2::/48 (RFC 5180).
  if (groupOf(b, 0) === 0x2001 && groupOf(b, 1) === 0x0002) return 'reserved';
  // Documentation 2001:db8::/32.
  if (groupOf(b, 0) === 0x2001 && groupOf(b, 1) === 0x0db8) return 'documentation';
  // IPv4-translated (SIIT) ::ffff:0:0/96: '::ffff:0:102:304' expands to
  // groups [0,0,0,0,ffff,0000,0102,0304] — group 4 = ffff, group 5 = 0.
  // These are stateless-translation constructs, not normal global
  // unicast → refused wholesale (conservative).
  if (groupOf(b, 0) === 0 && groupOf(b, 1) === 0 && groupOf(b, 2) === 0 && groupOf(b, 3) === 0 && groupOf(b, 4) === 0xffff && groupOf(b, 5) === 0) {
    return 'reserved';
  }
  // NAT64 well-known 64:ff9b::/96 — the embedded IPv4 (groups 6-7)
  // governs; a public embedded v4 is reported as the documented
  // 'ipv4-mapped' class (same semantics as ::ffff: mapped public).
  if (groupOf(b, 0) === 0x0064 && groupOf(b, 1) === 0xff9b
      && groupOf(b, 2) === 0 && groupOf(b, 3) === 0 && groupOf(b, 4) === 0 && groupOf(b, 5) === 0) {
    const v4 = classifyIPv4(v4OfGroups(b, 6));
    return v4 === 'public' ? 'ipv4-mapped' : v4;
  }
  // NAT64 local-use 64:ff00::/96 (RFC 8215): operator-specific
  // translation of LOCAL networks — refused wholesale.
  if (groupOf(b, 0) === 0x0064 && groupOf(b, 1) === 0xff00
      && groupOf(b, 2) === 0 && groupOf(b, 3) === 0 && groupOf(b, 4) === 0 && groupOf(b, 5) === 0) {
    return 'reserved';
  }
  // Discard-only 100::/64.
  if (groupOf(b, 0) === 0x0100 && groupOf(b, 1) === 0 && groupOf(b, 2) === 0 && groupOf(b, 3) === 0 && groupOf(b, 4) === 0 && groupOf(b, 5) === 0 && groupOf(b, 6) === 0) return 'reserved';

  // ULA fc00::/7, link-local fe80::/10, multicast ff00::/8.
  const g0 = groupOf(b, 0);
  if ((g0 & 0xfe00) === 0xfc00) return 'unique-local';
  if ((g0 & 0xffc0) === 0xfe80) return 'link-local';
  if ((g0 & 0xff00) === 0xff00) return 'multicast';

  return 'public';
}

/** Groups i..i+1 → dotted IPv4. */
function v4OfGroups(b: string, i: number): string {
  const x1 = groupOf(b, i);
  const x2 = groupOf(b, i + 1);
  return `${String((x1 >> 8) & 0xff)}.${String(x1 & 0xff)}.${String((x2 >> 8) & 0xff)}.${String(x2 & 0xff)}`;
}

// The only deliberately permitted non-'public' class: an IPv4-mapped
// IPv6 whose EMBEDDED v4 is itself public (::ffff:8.8.8.8). Justification:
// Node renders some answers in mapped form and the embedded address has
// already passed the full IPv4 classification; treating the mapped form
// of a public address as public is the IANA-correct reading. Every other
// mapped form (loopback/private/link-local/…) is classified by its v4
// class and refused. All other non-public classes fail closed.
const SAFE_CLASSES: ReadonlySet<IpClass> = new Set(['public', 'ipv4-mapped']);

/**
 * Issue #44 (Run 2): validate ONE resolver answer record at the boundary.
 * A record is usable only if it is a plain object (NOT an array — arrays
 * are 'object' to typeof and can carry smuggled address/family props),
 * its address is an actual string naming an IPv4/IPv6 literal, its family
 * is exactly 4 or 6, AND the declared family matches the address's real
 * IP version. Anything else — null/undefined records, array-shaped
 * records, non-string addresses, missing or invalid family, a family that
 * lies about the address — is malformed and fails closed. The record
 * enters as unknown and only a verified shape leaves the guard, so no
 * cast ever forces a malformed value into the typed classifier.
 */
function isUsableAnswer(value: unknown): value is ResolvedTarget {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  const { address, family } = rec;
  if (typeof address !== 'string') return false;
  const kind = isIP(address);
  if (kind !== 4 && kind !== 6) return false;
  if (family !== 4 && family !== 6) return false;
  return (family === 4) === (kind === 4);
}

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
  // Issue #44 (Run 1): an unexpected resolver result (non-array) is 'no
  // usable addresses' — fail closed, never a crash and never a
  // guessed-valid target. (Run 2: the same boundary now also validates
  // every individual record's shape and family/address consistency.)
  if (!Array.isArray(answers)) {
    return { ok: false, reason: 'DNS resolution returned no addresses' };
  }
  if (answers.length === 0) {
    return { ok: false, reason: 'DNS resolution returned no addresses' };
  }
  // ANY unsafe answer fails the whole set (mixed-answer fail-closed).
  // Issue #44 (Run 2): a malformed record (array-shaped, null, non-string
  // address, family missing/invalid, or a family that disagrees with the
  // actual IP version) is unsafe BY DEFINITION and rejects the entire
  // answer set — no cast ever forces it into the typed classifier.
  let first: ResolvedTarget | undefined;
  for (const ans of answers) {
    if (!isUsableAnswer(ans)) {
      return { ok: false, reason: 'host resolves to a non-public destination' };
    }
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
