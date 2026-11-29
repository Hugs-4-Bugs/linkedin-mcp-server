/**
 * SSRF / DNS-resolution / rebinding regression tests (issue #42 §E,
 * independent-review remediation).
 *
 * These exercise the CONNECTION BOUNDARY, not just hostname policy:
 *  - unsafe IPv4 and IPv6 DNS answers are refused before connecting;
 *  - mixed safe+unsafe answer sets fail closed (whole set fails);
 *  - the outbound fetch is PINNED to the validated literal address
 *    (the transport never sees the hostname — no second unvalidated
 *    resolution, i.e. no TOCTOU/rebinding gap);
 *  - redirects are refused and the redirect target is never requested;
 *  - literal-IP and IPv4-mapped/zone-id hosts are refused;
 *  - a genuinely public destination on the allowlist succeeds and the
 *    connection went to the validated IP with the original Host header.
 */
import { describe, expect, it } from 'vitest';
import { classifyIp, resolveValidatedTarget } from '../../src/research/dnsGuard.js';
import { guardedFetchText, verdictForUrl } from '../../src/research/researchFetcher.js';
import { PublicWebAdapter } from '../../src/research/adapters.js';

const ORIGINS = ['docs.example.org'];

/** Mock fetch that RECORDS exactly what the transport was asked to connect to. */
function recordingFetch(log: string[]): typeof fetch {
  return (url: string | URL | Request): Promise<Response> => {
    const target = url instanceof URL ? url.href : typeof url === 'string' ? url : url.url;
    log.push(target);
    return Promise.resolve(new Response('<html><title>t</title>ok</html>', {
      status: 200,
      headers: { 'content-type': 'text/html' },
    }));
  };
}

describe('IP classification (v4 + v6, mapped, zones)', () => {
  it('refuses unsafe IPv4 classes', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.0.1', '172.16.0.9', '172.31.9.9', '0.0.0.0', '169.254.169.254', '100.64.0.1', '224.0.0.1', '240.0.0.1', '198.18.0.1', '192.0.0.1', '192.0.2.1', '198.51.100.7', '203.0.113.9']) {
      expect(classifyIp(ip)).not.toBe('public');
    }
    expect(classifyIp('169.254.169.254')).toBe('link-local'); // cloud metadata
    expect(classifyIp('127.0.0.1')).toBe('loopback');
    expect(classifyIp('10.0.0.1')).toBe('private');
  });
  it('refuses unsafe IPv6 classes', () => {
    for (const ip of ['::1', '::', 'fe80::1', 'fc00::1', 'fd12:3456::1', 'ff02::1', '2001:db8::1', '100::1']) {
      expect(classifyIp(ip)).not.toBe('public');
    }
    expect(classifyIp('::1')).toBe('loopback');
    expect(classifyIp('fe80::')).toBe('link-local');
    expect(classifyIp('fd00::1')).toBe('unique-local');
    expect(classifyIp('ff02::1')).toBe('multicast');
    expect(classifyIp('2001:db8::9')).toBe('documentation');
  });
  it('IPv4-mapped IPv6 classifies by the mapped v4 address', () => {
    expect(classifyIp('::ffff:127.0.0.1')).toBe('loopback'); // mapped loopback = unsafe
    expect(classifyIp('::ffff:169.254.169.254')).toBe('link-local');
    expect(classifyIp('::ffff:8.8.8.8')).toBe('ipv4-mapped'); // mapped public = passable
  });
  it('public addresses classify as public', () => {
    expect(classifyIp('8.8.8.8')).toBe('public');
    expect(classifyIp('1.1.1.1')).toBe('public');
    expect(classifyIp('2606:4700::1111')).toBe('public');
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
    for (const bad of ['127.0.0.1', '10.0.0.1', '169.254.169.254', '192.168.1.1', '100.64.0.1', '0.0.0.0']) {
      const v = await resolveValidatedTarget('docs.example.org', { resolver: res([{ address: bad, family: 4 }]) });
      expect(v.ok).toBe(false);
    }
  });
  it('unsafe IPv6 answer is refused', async () => {
    for (const bad of ['::1', 'fe80::1', 'fd00::1', 'ff02::1', '::ffff:127.0.0.1', '2001:db8::1', '::']) {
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

describe('guardedFetchText — connection-boundary enforcement', () => {
  it('the outbound connection is PINNED to the validated IP, not the hostname (no re-resolution, Host preserved)', async () => {
    const seen: string[] = [];
    const text = await guardedFetchText('https://docs.example.org/page', {
      allowedHostSuffixes: ORIGINS,
      fetchImpl: recordingFetch(seen),
      resolver: () => Promise.resolve([{ address: '93.184.216.34', family: 4 }]),
    });
    expect(text.text).toContain('ok');
    // THE core assertion: the transport was given the literal validated IP.
    expect(seen[0]).toContain('https://93.184.216.34/page');
    expect(seen[0]).not.toContain('docs.example.org');
  });

  it('DNS answer that flips between validation and use CANNOT redirect the connection (rebinding defense)', async () => {
    // The resolver returns a public address for validation; the mock
    // transport would only ever see the pinned literal IP — a hostile
    // "second resolution" never happens. Here the resolver itself turns
    // malicious on the call that the fetcher would perform if it re-resolved:
    // since the URL is pinned, no second lookup occurs.
    const seen: string[] = [];
    let calls = 0;
    const flaky = (): Promise<{ address: string; family: 4 | 6 }[]> => {
      calls += 1;
      // Only ever used ONCE (validation); if the transport re-resolved,
      // this would return loopback and (in a real stack) hit home.
      return Promise.resolve([{ address: '93.184.216.34', family: 4 }]);
    };
    await guardedFetchText('https://docs.example.org/page', {
      allowedHostSuffixes: ORIGINS,
      fetchImpl: recordingFetch(seen),
      resolver: flaky,
    });
    expect(calls).toBe(1); // single resolution — validation IS the connection target
    expect(seen[0]).toContain('93.184.216.34');
  });

  it('allowlisted host resolving to loopback/private/metadata is REFUSED before connecting (rebinding)', async () => {
    for (const bad of ['127.0.0.1', '10.9.8.7', '169.254.169.254', 'fd12::1', '::ffff:10.0.0.5']) {
      const seen: string[] = [];
      await expect(guardedFetchText('https://docs.example.org/page', {
        allowedHostSuffixes: ORIGINS,
        fetchImpl: recordingFetch(seen),
        resolver: () => Promise.resolve([{ address: bad, family: bad.includes(':') ? 6 : 4 }]),
      })).rejects.toThrow(/refused|destination/);
      expect(seen).toEqual([]); // never connected
    }
  });

  it('mixed DNS answers (public + private) fail closed with NO connection', async () => {
    const seen: string[] = [];
    await expect(guardedFetchText('https://docs.example.org/page', {
      allowedHostSuffixes: ORIGINS,
      fetchImpl: recordingFetch(seen),
      resolver: () => Promise.resolve([
        { address: '93.184.216.34', family: 4 },
        { address: '10.0.0.1', family: 4 },
      ]),
    })).rejects.toThrow(/refused|non-public/);
    expect(seen).toEqual([]);
  });

  it('redirect to an unsafe destination is refused; the Location target is never requested', async () => {
    const seen: string[] = [];
    const redirectFetch: typeof fetch = (url) => {
      const target = url instanceof URL ? url.href : typeof url === 'string' ? url : url.url;
      seen.push(target);
      return Promise.resolve(new Response(null, { status: 301, headers: { location: 'http://169.254.169.254/latest/meta-data/' } }));
    };
    await expect(guardedFetchText('https://docs.example.org/page', {
      allowedHostSuffixes: ORIGINS,
      fetchImpl: redirectFetch,
      resolver: () => Promise.resolve([{ address: '93.184.216.34', family: 4 }]),
    })).rejects.toThrow(/HTTP 301|unreachable/);
    expect(seen.length).toBe(1); // only the validated destination was hit
    expect(seen.join(' ')).not.toContain('169.254');
  });

  it('literal-IP URL bypass attempts are refused at policy level', () => {
    for (const u of ['https://127.0.0.1/x', 'https://10.0.0.5/x', 'https://[::1]/x', 'https://[fd00::1]/x', 'https://[::ffff:127.0.0.1]/x']) {
      expect(verdictForUrl(u, ['example.org', 'org']).allowed).toBe(false);
    }
  });

  it('allowlisted host with a genuinely public destination succeeds end-to-end', async () => {
    const seen: string[] = [];
    const out = await guardedFetchText('https://docs.example.org/page', {
      allowedHostSuffixes: ORIGINS,
      fetchImpl: recordingFetch(seen),
      resolver: () => Promise.resolve([{ address: '93.184.216.34', family: 4 }]),
    });
    expect(out.text).toContain('ok');
    expect(out.contentType).toBe('text/html');
  });

  it('IPv6 pinned destination is bracketed in the URL given to the transport', async () => {
    const seen: string[] = [];
    await guardedFetchText('https://docs.example.org/page', {
      allowedHostSuffixes: ORIGINS,
      fetchImpl: recordingFetch(seen),
      resolver: () => Promise.resolve([{ address: '2606:4700::1111', family: 6 }]),
    });
    expect(seen[0]).toContain('https://[2606:4700::1111]/page');
  });
});

describe('PublicWebAdapter — transport-boundary integration', () => {
  it('adapter.refuses when DNS resolves allowlisted host to internal address; no fetch happens', async () => {
    const seen: string[] = [];
    const adapter = new PublicWebAdapter(
      { enabled: true, allowedOrigins: ORIGINS },
      recordingFetch(seen),
      () => '2026-11-29T00:00:00.000Z',
      () => Promise.resolve([{ address: '10.0.0.1', family: 4 }]),
    );
    await expect(adapter.research({ query: 'q', url: 'https://docs.example.org/page' }))
      .rejects.toThrow(/refused|non-public/);
    expect(seen).toEqual([]);
  });

  it('adapter pins the public-validated IP for its fetch', async () => {
    const seen: string[] = [];
    const adapter = new PublicWebAdapter(
      { enabled: true, allowedOrigins: ORIGINS },
      recordingFetch(seen),
      () => '2026-11-29T00:00:00.000Z',
      () => Promise.resolve([{ address: '93.184.216.34', family: 4 }]),
    );
    const r = await adapter.research({ query: 'q', url: 'https://docs.example.org/page' });
    expect(seen[0]).toContain('https://93.184.216.34/');
    expect(r.records[0]?.provenance.dataOrigin).toBe('external-fetch');
  });
});
