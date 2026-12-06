/**
 * SSRF / DNS-resolution / rebinding regression tests (issue #42 §E,
 * critical review remediation — pinned-transport seam).
 *
 * These exercise the CONNECTION BOUNDARY through the transport seam:
 * the fetcher hands the transport a PINNED CONNECTION — validated
 * literal destination IP + ORIGINAL hostname as servername (the TLS
 * SNI / certificate-verification name) + original path — never a
 * re-resolvable URL:
 *  - unsafe IPv4/IPv6 DNS answers are refused BEFORE any transport call;
 *  - mixed safe+unsafe answer sets fail closed (whole set fails);
 *  - the transport receives the validated literal IP, never the hostname
 *    (no second unvalidated resolution — no TOCTOU/rebinding gap);
 *  - servername is ALWAYS the original allowlisted hostname;
 *  - redirects are refused and the redirect target is never requested;
 *  - literal-IP, IPv4-mapped and zone-id hosts are refused;
 *  - a genuinely public destination on the allowlist succeeds and the
 *    connection went to the validated IP with the original servername.
 *
 * Real-socket TLS behavior (SNI, certificate verification, trusted CAs,
 * wrong-hostname rejection) is covered by the SEPARATE local-TLS
 * integration suite (research-tls.test.ts) which runs the real
 * pinnedFetchText against local https servers.
 */
import { describe, expect, it, vi } from 'vitest';
import { classifyIp, resolveValidatedTarget } from '../../src/research/dnsGuard.js';
import { guardedFetchText, type PinnedConnection, verdictForUrl } from '../../src/research/researchFetcher.js';
import { PublicWebAdapter, researchConfigFromEnv } from '../../src/research/adapters.js';

const ORIGINS = ['docs.example.org'];

interface Recorded {
  readonly conns: PinnedConnection[];
}

/** Mock transport recording the exact pinned-connection parameters. */
function recordingTransport(rec: Recorded): (conn: PinnedConnection) => Promise<{ status: number; headers: Record<string, string | string[] | undefined>; bodyText: string }> {
  return (conn: PinnedConnection) => {
    rec.conns.push(conn);
    return Promise.resolve({
      status: 200,
      headers: { 'content-type': 'text/html' },
      bodyText: '<html><title>t</title>ok</html>',
    });
  };
}

describe('LinkedIn member-data exclusion (compliance boundary)', () => {
  it('filters LinkedIn-owned domains out of operator-configured research origins', () => {
    const config = researchConfigFromEnv({
      RESEARCH_ENABLED: 'true',
      RESEARCH_ALLOWED_ORIGINS: 'docs.example.org,linkedin.com,www.linkedin.com,linkedin.cn,licdn.com,lnkd.in',
    });
    expect(config.allowedOrigins).toEqual(['docs.example.org']);
  });

  it('refuses LinkedIn-owned pages even if a caller constructs an allowlist that includes them', async () => {
    const transport = vi.fn(() => Promise.resolve({
      status: 200,
      headers: { 'content-type': 'text/html' },
      bodyText: '<title>must not fetch</title>',
    }));
    const resolver = vi.fn(() => Promise.resolve([{ address: '93.184.216.34', family: 4 as const }]));
    const adapter = new PublicWebAdapter(
      { enabled: true, allowedOrigins: ['linkedin.com'] },
      transport,
      () => '2026-12-06T00:00:00.000Z',
      resolver,
    );
    await expect(adapter.research({
      query: 'member profile',
      url: 'https://www.linkedin.com/in/example-member',
      limit: 1,
    })).rejects.toMatchObject({ code: 'adapter-disabled' });
    expect(resolver).not.toHaveBeenCalled();
    expect(transport).not.toHaveBeenCalled();
  });

  it('blocks LinkedIn-owned short-link and licdn domains, including subdomains', async () => {
    for (const url of [
      'https://lnkd.in/example',
      'https://dms.licdn.com/member-data',
      'https://sales.linkedin.com/sales/lead/123',
      'https://www.linkedin.cn/in/example-member',
    ]) {
      const adapter = new PublicWebAdapter({ enabled: true, allowedOrigins: ['*'] });
      await expect(adapter.research({ query: 'company research', url, limit: 1 }))
        .rejects.toMatchObject({ code: 'adapter-disabled' });
    }
  });
});

describe('IP classification (v4 + v6, mapped, zones, IANA special-purpose)', () => {
  it('refuses unsafe IPv4 classes', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.0.1', '172.16.0.9', '172.31.9.9', '0.0.0.0', '169.254.169.254', '100.64.0.1', '224.0.0.1', '240.0.0.1', '198.18.0.1', '192.0.0.1', '192.0.2.1', '198.51.100.7', '203.0.113.9', '192.88.99.1']) {
      expect(classifyIp(ip)).not.toBe('public');
    }
    expect(classifyIp('169.254.169.254')).toBe('link-local'); // cloud metadata
    expect(classifyIp('127.0.0.1')).toBe('loopback');
    expect(classifyIp('10.0.0.1')).toBe('private');
  });
  it('refuses unsafe IPv6 classes incl. IANA special-purpose ranges', () => {
    for (const ip of [
      '::1', '::',                         // loopback, unspecified
      'fe80::1',                           // link-local
      'fc00::1', 'fd12:3456::1',           // unique-local fc00::/7
      'ff02::1',                           // multicast
      '2001:db8::1',                       // documentation
      '100::1',                            // discard-only
      '2001:0:1234::1',                   // Teredo 2001:0::/32
      '2001:2::1',                         // benchmarking 2001:2::/48
      '64:ff9b::0a00:0001',               // NAT64 embedding 10.0.0.1 (private)
      '::ffff:127.0.0.1',                  // mapped loopback
      '::ffff:169.254.169.254',            // mapped link-local
    ]) {
      expect(classifyIp(ip)).not.toBe('public');
    }
    // 6to4 embeds an IPv4: 2002:c0a8:0101:: embeds 192.168.1.1 (private).
    expect(classifyIp('2002:c0a8:101::1')).toBe('private');
    // 6to4 embedding a PUBLIC v4 is STILL refused (conservative — no
    // 6to4 relay justification exists for this deployment).
    expect(classifyIp('2002:0808:0808::1')).toBe('reserved');
    // NAT64 embedding a private v4 is private:
    expect(classifyIp('64:ff9b::0a00:0001')).toBe('private');
  });
  it('ALTERNATE TEXTUAL SPELLINGS of special-purpose ranges are classified identically (no textual-prefix bypass)', () => {
    // Regression (fresh-eyes review): the original classifier matched
    // textual prefixes on the COMPRESSED form, so e.g. '2001:0db8::'
    // (4-digit group spelling of 2001:db8::) fell through to 'public'.
    // Classification now operates on the expanded 128-bit form.
    expect(classifyIp('2001:0db8::1')).toBe('documentation');        // 4-digit doc spelling
    expect(classifyIp('2001:db8:0:0:0:0:0:1')).toBe('documentation'); // full-length doc
    expect(classifyIp('2001:00:1234:5678:9abc:def0:1234:5678')).toBe('reserved'); // Teredo long form
    expect(classifyIp('2001:002:0:0:0:0:0:1')).toBe('reserved');      // benchmarking long form
    expect(classifyIp('100:0:0:0:0:0:0:1')).toBe('reserved');        // discard-only full form
    // IPv4-mapped written in FULL HEX (0:0:0:0:0:ffff:c0a8:101 ==
    // ::ffff:192.168.1.1) must classify by the embedded v4 — private:
    expect(classifyIp('0:0:0:0:0:ffff:c0a8:101')).toBe('private');
    // IPv4-COMPATIBLE form (::a.b.c.d and full-hex) — '::127.0.0.1' is
    // loopback, never public:
    expect(classifyIp('::127.0.0.1')).toBe('loopback');
    expect(classifyIp('0:0:0:0:0:0:7f00:1')).toBe('loopback');
    expect(classifyIp('::10.0.0.5')).toBe('private');
    // SIIT/DIVI IPv4-TRANSLATED prefix ::ffff:0:0/96 — refused wholesale:
    expect(classifyIp('::ffff:0:102:304')).toBe('reserved');
    // NAT64 public-embedded is the documented ipv4-mapped class:
    expect(classifyIp('64:ff9b::808:808')).toBe('ipv4-mapped');
    expect(classifyIp('64:ff9b::1.2.3.4')).toBe('ipv4-mapped');
    // NAT64 local-use 64:ff00::/96 (RFC 8215) — refused wholesale:
    expect(classifyIp('64:ff00::102:304')).toBe('reserved');
    // And the refused classes really are refused by the resolver:
    for (const bad of ['2001:0db8::1', '0:0:0:0:0:ffff:c0a8:101', '::127.0.0.1', '0:0:0:0:0:0:7f00:1', '::ffff:0:102:304', '64:ff00::102:304']) {
      expect(classifyIp(bad)).not.toBe('public');
    }
  });
  it('IPv4 documentation range 192.0.2.0/24 classifies as documentation (not blanket reserved)', () => {
    expect(classifyIp('192.0.2.1')).toBe('documentation');
    expect(classifyIp('198.51.100.7')).toBe('documentation');
  });
  it('IPv4-mapped IPv6 classifies by the mapped v4 address', () => {
    expect(classifyIp('::ffff:127.0.0.1')).toBe('loopback'); // mapped loopback = unsafe
    expect(classifyIp('::ffff:169.254.169.254')).toBe('link-local');
    expect(classifyIp('::ffff:8.8.8.8')).toBe('ipv4-mapped'); // mapped public = passable (documented)
  });
  it('public addresses classify as public', () => {
    expect(classifyIp('8.8.8.8')).toBe('public');
    expect(classifyIp('1.1.1.1')).toBe('public');
    expect(classifyIp('2606:4700::1111')).toBe('public');
    expect(classifyIp('2001:4860:4860::8888')).toBe('public');
  });
});

describe('resolveValidatedTarget (DNS answer validation)', () => {
  const res = (answers: { address: string; family: 4 | 6 }[]) => () => Promise.resolve(answers);

  it('safe public answer yields a pinned target', async () => {
    const v = await resolveValidatedTarget('docs.example.org', { resolver: res([{ address: '93.184.216.34', family: 4 }]) });
    expect(v.ok).toBe(true);
    expect(v.target?.address).toBe('93.184.216.34');
  });
  it('unsafe IPv4 answer is refused', async () => {
    for (const bad of ['127.0.0.1', '10.0.0.1', '169.254.169.254', '192.168.1.1', '100.64.0.1', '0.0.0.0', '203.0.113.5']) {
      const v = await resolveValidatedTarget('docs.example.org', { resolver: res([{ address: bad, family: 4 }]) });
      expect(v.ok).toBe(false);
    }
  });
  it('unsafe IPv6 answer is refused (incl. 6to4/Teredo/NAT64-embedded private)', async () => {
    for (const bad of ['::1', 'fe80::1', 'fd00::1', 'ff02::1', '::ffff:127.0.0.1', '2001:db8::1', '::', '2001:0::1', '2002:c0a8:101::1', '64:ff9b::0a00:0001']) {
      const v = await resolveValidatedTarget('docs.example.org', { resolver: res([{ address: bad, family: 6 }]) });
      expect(v.ok).toBe(false);
    }
  });
  it('MIXED safe+unsafe answer set fails closed (any unsafe answer fails the set)', async () => {
    const v = await resolveValidatedTarget('docs.example.org', {
      resolver: res([
        { address: '93.184.216.34', family: 4 },
        { address: '127.0.0.1', family: 4 },
      ]),
    });
    expect(v.ok).toBe(false);
    const v2 = await resolveValidatedTarget('docs.example.org', {
      resolver: res([
        { address: '2606:4700::1111', family: 6 },
        { address: 'fd12::1', family: 6 },
      ]),
    });
    expect(v2.ok).toBe(false);
  });
  it('all-public multi-answer set passes (A + AAAA)', async () => {
    const v = await resolveValidatedTarget('docs.example.org', {
      resolver: res([
        { address: '93.184.216.34', family: 4 },
        { address: '2606:4700::1111', family: 6 },
      ]),
    });
    expect(v.ok).toBe(true);
  });
  it('empty answer set and resolver failure fail closed', async () => {
    expect((await resolveValidatedTarget('docs.example.org', { resolver: res([]) })).ok).toBe(false);
    expect((await resolveValidatedTarget('docs.example.org', {
      resolver: () => Promise.reject(new Error('dns')),
    })).ok).toBe(false);
  });
  it('zone identifiers are refused outright', async () => {
    const v = await resolveValidatedTarget('fe80::1%eth0', { resolver: res([]) });
    expect(v.ok).toBe(false);
  });
});

describe('guardedFetchText — connection-boundary enforcement (pinned transport seam)', () => {
  it('the transport receives the PINNED IP as destination and the ORIGINAL hostname as servername', async () => {
    const rec: Recorded = { conns: [] };
    const out = await guardedFetchText('https://docs.example.org/page?q=1', {
      allowedHostSuffixes: ORIGINS,
      transport: recordingTransport(rec),
      resolver: () => Promise.resolve([{ address: '93.184.216.34', family: 4 }]),
    });
    expect(out.text).toContain('ok');
    // THE core assertions: destination is the validated literal IP...
    expect(rec.conns[0]?.ip).toBe('93.184.216.34');
    expect(rec.conns[0]?.ipFamily).toBe(4);
    // ...and servername (TLS SNI + cert-verification name) is the
    // ORIGINAL allowlisted hostname, NEVER the IP...
    expect(rec.conns[0]?.servername).toBe('docs.example.org');
    // ...and the original path+query is preserved.
    expect(rec.conns[0]?.path).toBe('/page?q=1');
    expect(rec.conns[0]?.scheme).toBe('https:');
  });

  it('DNS answer that flips between validation and use CANNOT redirect the connection (rebinding defense: single resolution)', async () => {
    const rec: Recorded = { conns: [] };
    let calls = 0;
    const flaky = (): Promise<{ address: string; family: 4 | 6 }[]> => {
      calls += 1;
      // Only ever used ONCE (validation); the transport gets the pinned
      // literal IP — a hostile "second resolution" never happens.
      return Promise.resolve([{ address: '93.184.216.34', family: 4 }]);
    };
    await guardedFetchText('https://docs.example.org/page', {
      allowedHostSuffixes: ORIGINS,
      transport: recordingTransport(rec),
      resolver: flaky,
    });
    expect(calls).toBe(1); // single resolution — validation IS the connection target
    expect(rec.conns[0]?.ip).toBe('93.184.216.34');
  });

  it('allowlisted host resolving to loopback/private/metadata is REFUSED before any transport call (rebinding)', async () => {
    for (const bad of ['127.0.0.1', '10.9.8.7', '169.254.169.254', 'fd12::1', '::ffff:10.0.0.5']) {
      const rec: Recorded = { conns: [] };
      await expect(guardedFetchText('https://docs.example.org/page', {
        allowedHostSuffixes: ORIGINS,
        transport: recordingTransport(rec),
        resolver: () => Promise.resolve([{ address: bad, family: bad.includes(':') ? 6 : 4 }]),
      })).rejects.toThrow(/refused|destination/);
      expect(rec.conns).toEqual([]); // never connected
    }
  });

  it('mixed DNS answers (public + private) fail closed with NO connection', async () => {
    const rec: Recorded = { conns: [] };
    await expect(guardedFetchText('https://docs.example.org/page', {
      allowedHostSuffixes: ORIGINS,
      transport: recordingTransport(rec),
      resolver: () => Promise.resolve([
        { address: '93.184.216.34', family: 4 },
        { address: '10.0.0.1', family: 4 },
      ]),
    })).rejects.toThrow(/refused|non-public/);
    expect(rec.conns).toEqual([]);
  });

  it('redirect to an unsafe destination is refused; the Location target is never requested', async () => {
    const rec: Recorded = { conns: [] };
    const redirectTransport = (conn: PinnedConnection): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; bodyText: string }> => {
      rec.conns.push(conn);
      return Promise.resolve({
        status: 301,
        headers: { location: 'http://169.254.169.254/latest/meta-data/' },
        bodyText: '',
      });
    };
    await expect(guardedFetchText('https://docs.example.org/page', {
      allowedHostSuffixes: ORIGINS,
      transport: redirectTransport,
      resolver: () => Promise.resolve([{ address: '93.184.216.34', family: 4 }]),
    })).rejects.toThrow(/HTTP 301|unreachable|redirect/);
    expect(rec.conns.length).toBe(1); // only the validated destination was contacted
  });

  it('literal-IP URL bypass attempts are refused at policy level', () => {
    for (const u of ['https://127.0.0.1/x', 'https://10.0.0.5/x', 'https://[::1]/x', 'https://[fd00::1]/x', 'https://[::ffff:127.0.0.1]/x']) {
      expect(verdictForUrl(u, ['example.org', 'org']).allowed).toBe(false);
    }
  });

  it('allowlisted host with a genuinely public destination succeeds end-to-end', async () => {
    const rec: Recorded = { conns: [] };
    const out = await guardedFetchText('https://docs.example.org/page', {
      allowedHostSuffixes: ORIGINS,
      transport: recordingTransport(rec),
      resolver: () => Promise.resolve([{ address: '93.184.216.34', family: 4 }]),
    });
    expect(out.text).toContain('ok');
    expect(out.contentType).toBe('text/html');
  });

  it('IPv6 pinned destination is delivered to the transport with the v6 family flag', async () => {
    const rec: Recorded = { conns: [] };
    await guardedFetchText('https://docs.example.org/page', {
      allowedHostSuffixes: ORIGINS,
      transport: recordingTransport(rec),
      resolver: () => Promise.resolve([{ address: '2606:4700::1111', family: 6 }]),
    });
    expect(rec.conns[0]?.ip).toBe('2606:4700::1111');
    expect(rec.conns[0]?.ipFamily).toBe(6);
    expect(rec.conns[0]?.servername).toBe('docs.example.org');
  });

  it('non-textual content type is refused (no binary drops)', async () => {
    const binTransport = (): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; bodyText: string }> =>
      Promise.resolve({ status: 200, headers: { 'content-type': 'application/octet-stream' }, bodyText: 'x' });
    await expect(guardedFetchText('https://docs.example.org/bin', {
      allowedHostSuffixes: ORIGINS,
      transport: binTransport,
      resolver: () => Promise.resolve([{ address: '93.184.216.34', family: 4 }]),
    })).rejects.toThrow(/unsupported research content type/);
  });
});

describe('PublicWebAdapter — transport-boundary integration', () => {
  it('adapter refuses when DNS resolves allowlisted host to internal address; no transport call happens', async () => {
    const rec: Recorded = { conns: [] };
    const adapter = new PublicWebAdapter(
      { enabled: true, allowedOrigins: ORIGINS },
      recordingTransport(rec),
      () => '2026-11-29T00:00:00.000Z',
      () => Promise.resolve([{ address: '10.0.0.1', family: 4 }]),
    );
    await expect(adapter.research({ query: 'q', url: 'https://docs.example.org/page' }))
      .rejects.toThrow(/refused|non-public/);
    expect(rec.conns).toEqual([]);
  });

  it('adapter pins the public-validated IP and keeps the original servername', async () => {
    const rec: Recorded = { conns: [] };
    const adapter = new PublicWebAdapter(
      { enabled: true, allowedOrigins: ORIGINS },
      recordingTransport(rec),
      () => '2026-11-29T00:00:00.000Z',
      () => Promise.resolve([{ address: '93.184.216.34', family: 4 }]),
    );
    const r = await adapter.research({ query: 'q', url: 'https://docs.example.org/page' });
    expect(rec.conns[0]?.ip).toBe('93.184.216.34');
    expect(rec.conns[0]?.servername).toBe('docs.example.org');
    expect(r.records[0]?.provenance.dataOrigin).toBe('external-fetch');
  });
});
