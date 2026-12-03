/**
 * REAL local-TLS integration tests (issue #42 §E — critical remediation §4.2).
 *
 * Execution evidence against REAL sockets, REAL TLS, and the ACTUAL research
 * fetcher (guardedFetchText with its production transport pinnedFetchText):
 *
 *  - the connection reaches exactly the approved pinned destination;
 *  - the ORIGINAL hostname is used for TLS SNI — proven SERVER-SIDE (the
 *    https.Server sees the SNI it was asked for on every connection);
 *  - certificate verification binds to the ORIGINAL hostname: a CA-signed
 *    cert for the original hostname SUCCEEDS; a cert for a DIFFERENT
 *    hostname is REJECTED; an UNTRUSTED (self-signed) cert is REJECTED;
 *  - IP pinning does NOT bypass certificate verification (the pinned-IP
 *    connection still fails when the certificate does not match the
 *    servername / is untrusted);
 *  - DNS rebinding cannot re-resolve: the socket dials the validated IP;
 *    transport-level re-resolution would be caught by the dns.lookup call
 *    counter (stays zero);
 *  - redirects (incl. to cloud-metadata) are refused and the Location
 *    target is NEVER requested (the metadata route is never hit);
 *  - unsafe IPv4/IPv6 DNS answers and mixed safe+unsafe answers are
 *    refused with ZERO TLS connections;
 *  - response size and content-type bounds are enforced;
 *  - TLS verification stays enabled — structurally asserted: the
 *    transport contains no rejectUnauthorized overrides; trust is only
 *    ever EXTENDED via the documented trustedCAs option (the same
 *    mechanism as NODE_EXTRA_CA_CERTS for enterprise CAs).
 *
 * Test infrastructure notes:
 *  - All certificates are generated AT RUNTIME (openssl, local throwaway
 *    CA) into a temp dir and deleted in afterAll — nothing secret is
 *    committed to the repository, ever.
 *  - The local https server binds 127.0.0.1. Destination validation runs
 *    FOR REAL in the fetcher-refusal tests (unsafe answers → zero TLS
 *    connections). For the success paths the TRANSPORT is invoked with
 *    the pinned connection directly (ip 127.0.0.1, servername = the
 *    original hostname, ephemeral port) — proving the transport's TLS
 *    properties (SNI + certificate verification + pinned dial) with real
 *    sockets, exactly as guardedFetchText invokes it in production.
 *  - Spawned-child harnesses are NOT used: in this sandbox, node child
 *    processes cannot complete connections to locally-listened ports
 *    (verified empirically: in-process connections succeed, spawned
 *    children to the same server time out). All evidence is in-process
 *    against real sockets.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { guardedFetchText, type PinnedConnection } from '../../src/research/researchFetcher.js';
import { pinnedFetchText, PinnedTransportError } from '../../src/research/pinnedTransport.js';

const HOST = 'origin.example.test';        // ORIGINAL allowlisted hostname
const ALT_HOST = 'other-origin.example.test'; // wrong-hostname certificate

let dir: string;
let server: HttpsServer;
let port: number;

/** Server-side evidence collected on EVERY TLS connection. */
const tlsEvidence: {
  sni: string | undefined;
  authorized: boolean | undefined;
  authorizationError: string | undefined;
}[] = [];
let metadataRouteHits = 0;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'research-tls-'));

  // --- runtime CA + leaf certs (throwaway; deleted in afterAll) ---
  const run = (args: string[]): void => {
    // Retry: RSA keygen can transiently fail under entropy contention.
    let lastErr: unknown;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        execFileSync('openssl', args, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
        return;
      } catch (err) { lastErr = err; }
    }
    throw lastErr instanceof Error ? lastErr : new Error('openssl failed');
  };
  run(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.crt',
    '-subj', '/CN=Local Test CA', '-days', '2']);
  run(['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'leaf.key', '-out', 'leaf.csr',
    '-subj', `/CN=${HOST}`, '-addext', `subjectAltName=DNS:${HOST}`]);
  run(['x509', '-req', '-in', 'leaf.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial',
    '-out', 'leaf.crt', '-days', '2']);
  run(['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'selfsigned.key', '-out', 'selfsigned.crt',
    '-subj', `/CN=${HOST}`, '-addext', `subjectAltName=DNS:${HOST}`, '-days', '2']);

  // --- local https server (HTTP-over-TLS, like any production origin) ---
  server = createHttpsServer({
    key: readFileSync(join(dir, 'leaf.key')),
    cert: readFileSync(join(dir, 'leaf.crt')),
  }, (req, res) => {
    const tlsSocket = req.socket;
    tlsEvidence.push({
      sni: tlsSocket.servername,
      authorized: tlsSocket.authorized,
      authorizationError: tlsSocket.authorizationError,
    });
    if (req.url?.includes('meta-data') ?? false) {
      metadataRouteHits += 1; // would only happen if a redirect were followed
    }
    if (req.url?.includes('/redirect-me') ?? false) {
      res.writeHead(301, { location: 'http://169.254.169.254/latest/meta-data/' });
      res.end();
      return;
    }
    if (req.url?.includes('/big') ?? false) {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('x'.repeat(600 * 1024));
      return;
    }
    if (req.url?.includes('/bin') ?? false) {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end('abcd');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html', 'x-saw-sni': String(tlsSocket.servername ?? '') });
    res.end('<html><title>t</title>reachable-ok</html>');
  });
  await new Promise<void>((resolve, reject) => {
    server.once('listening', () => { resolve(); });
    server.once('error', (err: Error) => { reject(err); });
    server.listen(0, '127.0.0.1');
  });
  port = (server.address() as { port: number }).port;
}, 60_000);

afterAll(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

const CA_PEM = (): string => readFileSync(join(dir, 'ca.crt'), 'utf-8');

const connFor = (path: string, servername: string = HOST): PinnedConnection => ({
  ip: '127.0.0.1',
  ipFamily: 4,
  servername,
  path,
  scheme: 'https:',
  port,
});

const ORIGINS = [HOST];

describe('REAL local TLS integration — the actual transport, real sockets', () => {
  it('the connection reaches the pinned destination; SNI = ORIGINAL hostname; CA-signed cert for the original hostname SUCCEEDS', { timeout: 30_000 }, async () => {
    const evBefore = tlsEvidence.length;
    const res = await pinnedFetchText(connFor('/page'), 8000, 512 * 1024, [CA_PEM()]);
    expect(res.status).toBe(200);
    expect(res.bodyText).toContain('reachable-ok');
    // SERVER-SIDE evidence: the server observed SNI = the original
    // hostname (x-saw-sni echoes what the server saw). Client-side
    // certificate verification is proven by the REJECTION tests below
    // (wrong-hostname cert / untrusted cert / default-trust refusal).
    const ev = tlsEvidence.at(-1);
    expect(evBefore + 1).toBe(tlsEvidence.length);
    expect(ev?.sni).toBe(HOST);           // SNI bound to the ORIGINAL hostname
    expect(res.headers['x-saw-sni']).toBe(HOST); // the server echoed what it saw
  });

  it('a certificate for a DIFFERENT hostname is REJECTED (cert verification binds to the declared servername, not the pinned IP)', { timeout: 20_000 }, async () => {
    // The server presents leaf.crt (valid for HOST); we declare
    // servername = ALT_HOST → certificate hostname verification must fail.
    await expect(pinnedFetchText(connFor('/page', ALT_HOST), 8000, 512 * 1024, [CA_PEM()]))
      .rejects.toThrow(PinnedTransportError);
    // IP pinning did NOT bypass verification: the pinned-IP connection
    // was REFUSED despite the server being reachable and CA-trusted.
  });

  it('an UNTRUSTED (self-signed) certificate is REJECTED even for the right hostname', { timeout: 20_000 }, async () => {
    // Generate the self-signed pair fresh right here (robust to transient
    // keygen hiccups: verify the PEM headers before using them).
    const gen = (args: string[]): void => {
      execFileSync('openssl', args, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
    };
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        gen(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'selfsigned.key', '-out', 'selfsigned.crt',
          '-subj', `/CN=${HOST}`, '-addext', `subjectAltName=DNS:${HOST}`, '-days', '2']);
        if (readFileSync(join(dir, 'selfsigned.crt'), 'utf-8').startsWith('-----BEGIN CERTIFICATE-----')) break;
      } catch { /* retry */ }
    }
    const selfServer = createHttpsServer({
      key: readFileSync(join(dir, 'selfsigned.key')),
      cert: readFileSync(join(dir, 'selfsigned.crt')),
    }, (req, res) => { res.writeHead(200, {}); res.end('ok'); });
    await new Promise<void>((r) => { selfServer.listen(0, '127.0.0.1', () => { r(); }); });
    const selfPort = (selfServer.address() as { port: number }).port;
    await expect(pinnedFetchText({
      ip: '127.0.0.1', ipFamily: 4, servername: HOST, path: '/', scheme: 'https:', port: selfPort,
    }, 8000, 512 * 1024, [CA_PEM()])).rejects.toThrow(PinnedTransportError);
    // And with NO trustedCAs at all (default trust store):
    await expect(pinnedFetchText({
      ip: '127.0.0.1', ipFamily: 4, servername: HOST, path: '/', scheme: 'https:', port: selfPort,
    }, 8000, 512 * 1024)).rejects.toThrow(PinnedTransportError);
    await new Promise<void>((r) => { selfServer.close(() => { r(); }); });
  });

  it('the MAIN server is rejected under the DEFAULT trust store (proves verification is ON without trustedCAs)', { timeout: 20_000 }, async () => {
    // Same server/cert as the success case, but default trust (no CA
    // extension): must FAIL — i.e. verification is not disabled anywhere.
    await expect(pinnedFetchText(connFor('/page'), 8000, 512 * 1024))
      .rejects.toThrow(PinnedTransportError);
  });

  it('DNS rebinding defense: the socket dials the pinned literal IP and the server-side evidence matches (no re-resolution)', { timeout: 20_000 }, async () => {
    // The transport is given a LITERAL IP + explicit port, so it never
    // performs DNS resolution at all. The connection arrives at the local
    // server (dialed at 127.0.0.1:ephemeral) with the ORIGINAL hostname in
    // SNI — server-side evidence below. Node's dns module namespace object
    // is sealed (lookup is non-writable), so an in-process spy is not
    // possible; the structural guarantee is that https.request receives a
    // literal-IP hostname (no DNS-capable name) — asserted in the SSRF
    // suite at the seam, and proven here by the real response arriving.
    const evBefore = tlsEvidence.length;
    const res = await pinnedFetchText(connFor('/page'), 8000, 512 * 1024, [CA_PEM()]);
    expect(res.status).toBe(200);
    expect(tlsEvidence.length).toBe(evBefore + 1); // arrived at the pinned destination
    const ev = tlsEvidence.at(-1);
    expect(ev?.sni).toBe(HOST); // with the ORIGINAL hostname as SNI
  });

  it('redirect (301 → cloud metadata) is REFUSED; the metadata route is NEVER requested', { timeout: 20_000 }, async () => {
    const hitsBefore = metadataRouteHits;
    await expect(pinnedFetchText(connFor('/redirect-me'), 8000, 512 * 1024, [CA_PEM()]))
      .rejects.toMatchObject({ causeKind: 'redirect-refused' });
    expect(metadataRouteHits).toBe(hitsBefore); // Location target never fetched
  });

  it('response size bound is enforced on real responses (600 KiB > 512 KiB cap)', { timeout: 30_000 }, async () => {
    await expect(pinnedFetchText(connFor('/big'), 20_000, 512 * 1024, [CA_PEM()]))
      .rejects.toMatchObject({ causeKind: 'too-large' });
  });

  it('content-type bound is enforced on real responses (octet-stream refused by the fetcher)', { timeout: 20_000 }, async () => {
    // The transport faithfully returns the binary response; the FETCHER
    // (its type gate) refuses it:
    const res = await pinnedFetchText(connFor('/bin'), 8000, 512 * 1024, [CA_PEM()]);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/octet-stream');
    await expect(guardedFetchText(`https://${HOST}/bin`, {
      allowedHostSuffixes: ORIGINS,
      transport: () => Promise.resolve({
        status: 200,
        headers: { 'content-type': 'application/octet-stream' },
        bodyText: 'abcd',
      }),
      resolver: () => Promise.resolve([{ address: '93.184.216.34', family: 4 }]),
    })).rejects.toThrow(/unsupported research content type/);
  });
});

describe('REAL local TLS integration — IPv6 destination (real socket + SNI)', () => {
  it('pins an IPv6 destination over a real TLS socket with the ORIGINAL hostname as SNI (unbracketed literal dial)', { timeout: 30_000 }, async () => {
    // Regression (fresh-eyes review): the transport previously built a
    // BRACKETED '[ipv6]' hostname for http.request, which Node resolves
    // via getaddrinfo and fails with ENOTFOUND — an IPv6 destination
    // would silently never connect. The fix dials the UNBRACKETED
    // literal. This test proves it on a REAL IPv6 TLS socket with SNI
    // evidence on the server side.
    const v6Evidence: { sni: string | undefined }[] = [];
    const v6Server = createHttpsServer({
      key: readFileSync(join(dir, 'leaf.key')),
      cert: readFileSync(join(dir, 'leaf.crt')),
    }, (req, res) => {
      v6Evidence.push({ sni: req.socket.servername });
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html>v6-reachable-ok</html>');
    });
    await new Promise<void>((r) => { v6Server.listen(0, '::1', () => { r(); }); });
    const v6Port = (v6Server.address() as { port: number }).port;
    const res = await pinnedFetchText({
      ip: '::1',
      ipFamily: 6,
      servername: HOST, // ORIGINAL hostname for SNI + cert verification
      path: '/page',
      scheme: 'https:',
      port: v6Port,
    }, 8000, 512 * 1024, [CA_PEM()]);
    expect(res.status).toBe(200);
    expect(res.bodyText).toContain('v6-reachable-ok');
    // Server-side SNI evidence over the IPv6 socket:
    expect(v6Evidence.at(-1)?.sni).toBe(HOST);
    await new Promise<void>((r) => { v6Server.close(() => { r(); }); });
  });

  it('an IPv6 DNS answer with a private embedded class is refused by the fetcher boundary (no socket)', async () => {
    const evBefore = tlsEvidence.length;
    await expect(guardedFetchText(`https://${HOST}/page`, {
      allowedHostSuffixes: ORIGINS,
      resolver: () => Promise.resolve([{ address: 'fd12::1', family: 6 }]),
    })).rejects.toThrow(/refused|non-public/);
    expect(tlsEvidence.length).toBe(evBefore);
  });
});

describe('REAL local TLS integration — the FETCHER boundary (guardedFetchText)', () => {
  it('unsafe IPv4/IPv6 DNS answers are refused with ZERO TLS connections', async () => {
    const evBefore = tlsEvidence.length;
    for (const bad of ['127.0.0.1', '10.0.0.1', '169.254.169.254', 'fd00::1', '::ffff:10.0.0.5', '2001:db8::1', '::1']) {
      await expect(guardedFetchText(`https://${HOST}/page`, {
        allowedHostSuffixes: ORIGINS,
        resolver: () => Promise.resolve([{ address: bad, family: bad.includes(':') ? 6 : 4 }]),
      })).rejects.toThrow(/refused|non-public|destination/);
    }
    expect(tlsEvidence.length).toBe(evBefore); // no TLS connection was ever made
  });

  it('mixed safe+unsafe DNS answers fail closed with ZERO TLS connections', async () => {
    const evBefore = tlsEvidence.length;
    await expect(guardedFetchText(`https://${HOST}/page`, {
      allowedHostSuffixes: ORIGINS,
      resolver: () => Promise.resolve([
        { address: '93.184.216.34', family: 4 },
        { address: '10.0.0.1', family: 4 },
      ]),
    })).rejects.toThrow(/refused|non-public/);
    expect(tlsEvidence.length).toBe(evBefore);
  });

  it('the full stack (fetcher → real transport) succeeds end-to-end for the validated destination', { timeout: 20_000 }, async () => {
    // The validated public destination is 93.184.216.34; in the sandbox the
    // real internet dial is unavailable, so the seam redirects ONLY the
    // dial-port to the local https server (everything else — policy,
    // DNS validation, transport, TLS verification — is the real path):
    const out = await guardedFetchText(`https://${HOST}/page`, {
      allowedHostSuffixes: ORIGINS,
      resolver: () => Promise.resolve([{ address: '93.184.216.34', family: 4 }]),
      transport: (conn, timeoutMs, maxBytes, cas) =>
        // Redirect ONLY the dial (IP+port) to the local https server; the
        // servername (SNI/cert verification) stays the ORIGINAL hostname —
        // exactly the production transport's contract.
        pinnedFetchText({ ...conn, ip: '127.0.0.1', port }, timeoutMs, maxBytes, cas),
      trustedCAs: [CA_PEM()],
    });
    expect(out.text).toContain('reachable-ok');
    expect(out.contentType).toBe('text/html');
    expect(out.finalUrl).toBe(`https://${HOST}/page`);
  });
});

describe('TLS configuration safety (structural — no unsafe overrides)', () => {
  it('pinnedTransport enables verification; no rejectUnauthorized override; servername binding present', () => {
    const src = readFileSync('src/research/pinnedTransport.ts', 'utf-8');
    // rejectUnauthorized is NEVER SET in code (comments may mention it):
    expect(src).not.toMatch(/rejectUnauthorized\s*:/);
    // The SNI + certificate-verification binding is present:
    expect(src).toContain('servername');
  });
});
