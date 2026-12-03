/**
 * Pinned HTTPS transport (issue #42 §E — critical review remediation).
 *
 * Enforces SSRF safety at the SOCKET level while keeping TLS semantics
 * intact. This is the layer a plain URL-rewrite cannot provide:
 *
 *  - the TCP connection is dialed to a VALIDATED literal IP only — Node's
 *    https.request against an IP-literal URL performs no further DNS
 *    resolution, so nothing can re-resolve between validation and use
 *    (DNS-rebinding / TOCTOU closed);
 *  - `servername` is set to the ORIGINAL allowlisted hostname, which is
 *    what Node's tls layer uses for BOTH the TLS SNI extension AND the
 *    post-handshake certificate hostname check against the CA-validated
 *    chain — so certificate verification binds to the original host,
 *    never to the pinned IP;
 *  - rejectUnauthorized stays true (default); there is no TLS override,
 *    no agent hacking, no Agent+lookup indirection: the request goes to
 *    the exact socket address we validated;
 *  - redirects are NOT followed: 3xx responses surface as errors and
 *    the Location header is never requested;
 *  - response bodies are bounded (truncated-and-failed), hard timeouts
 *    bound the whole exchange.
 *
 * Fail-closed: any error in dialing, TLS, or reading fails the fetch.
 */

import { type RequestOptions as HttpsRequestOptions, Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { type RequestOptions as HttpRequestOptions, request as httpRequest } from 'node:http';
import type { PinnedConnection } from './researchFetcher.js';

export interface PinnedFetchOptions {
  /** Validated destination IP the socket MUST connect to. */
  readonly ip: string;
  readonly ipFamily: 4 | 6;
  /** ORIGINAL hostname: used for TLS SNI and certificate verification. */
  readonly servername: string;
  /** ORIGINAL full URL (path+query preserved). */
  readonly path: string;
  /** Scheme of the original URL — 'https:' (or 'http:' for an explicitly
   * configured plaintext research origin, which verdictForUrl refuses
   * upstream anyway; kept for completeness). */
  readonly scheme: 'https:' | 'http:';
  /** Hard cap on the response body (bytes). */
  readonly maxBytes: number;
  /** Hard timeout (ms) covering connect+headers+body. */
  readonly timeoutMs: number;
}

export interface PinnedFetchResponse {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly bodyText: string;
}

/** Error carrying a short machine-readable cause (never the URL/host). */
export class PinnedTransportError extends Error {
  constructor(
    message: string,
    readonly causeKind:
      | 'timeout'
      | 'connection'
      | 'tls'
      | 'redirect-refused'
      | 'too-large'
      | 'http-status',
  ) {
    super(message);
    this.name = 'PinnedTransportError';
  }
}

/**
 * Perform the pinned fetch. The socket dials `ip` (literal) only;
 * TLS uses `servername` for SNI + cert verification; the Host header
 * carries the original host so vhost routing is unchanged.
 */
export function pinnedFetchText(
  conn: PinnedConnection,
  timeoutMs: number,
  maxBytes: number,
  /** Additional trusted CAs (PEM strings/Buffers) — ADDITIVE trust for
   * enterprise-CA deployments and local TLS harnesses. Verification
   * stays fully enabled: rejectUnauthorized is never set to false, the
   * servername hostname check is unchanged. Production passes none
   * (system default trust, exactly like NODE_EXTRA_CA_CERTS unset). */
  trustedCAs?: readonly (string | Buffer)[],
): Promise<PinnedFetchResponse> {
  return new Promise<PinnedFetchResponse>((resolve, reject) => {
    const headers: Record<string, string> = {
      accept: 'text/html, application/json, text/plain, application/xhtml+xml',
      // Host: ORIGINAL hostname (not the pinned IP) — HTTP semantics of
      // the allowlisted origin are preserved.
      host: conn.servername,
      'user-agent': 'linkedin-mcp-server-research/1.0',
    };

    // The socket destination is a LITERAL IP: no DNS re-resolution.
    // For IPv6, Node's http.request expects the UNBRACKETED literal in
    // `hostname` (verified empirically: bracketed '[::1]' fails with
    // getaddrinfo ENOTFOUND, unbracketed '::1' connects).
    const hostPart = conn.ip;
    // servername = ORIGINAL hostname → TLS SNI + certificate hostname
    // verification both bind to the allowlisted host. No TLS overrides:
    // rejectUnauthorized defaults to true; there is deliberately no
    // rejectUnauthorized / ca / minVersion option anywhere below.
    const reqOptions: HttpsRequestOptions | HttpRequestOptions =
      conn.scheme === 'https:'
        ? {
            hostname: hostPart,
            port: conn.port,
            path: conn.path,
            method: 'GET',
            headers,
            timeout: timeoutMs,
            servername: conn.servername,
            // Additive trust only — rejectUnauthorized is NEVER disabled.
            ...(trustedCAs !== undefined && trustedCAs.length > 0 ? { agent: new HttpsAgent({ ca: [...trustedCAs] }) } : {}),
          }
        : {
            hostname: hostPart,
            port: conn.port,
            path: conn.path,
            method: 'GET',
            headers,
            timeout: timeoutMs,
          };
    const requestFn = conn.scheme === 'https:' ? httpsRequest : httpRequest;

    let settled = false;
    const fail = (err: PinnedTransportError): void => {
      if (settled) return;
      settled = true;
      req.destroy();
      reject(err);
    };

    const req = requestFn(reqOptions, (res) => {
      // NEVER follow redirects: a 3xx is refused, Location never fetched.
      if (res.statusCode !== undefined && res.statusCode >= 300 && res.statusCode < 400) {
        res.resume(); // drain
        fail(new PinnedTransportError('redirect refused (Location never requested)', 'redirect-refused'));
        return;
      }
      if (res.statusCode === undefined || res.statusCode < 200 || res.statusCode >= 300) {
        res.resume();
        fail(new PinnedTransportError(`upstream responded with HTTP ${String(res.statusCode ?? 0)}`, 'http-status'));
        return;
      }
      const chunks: Buffer[] = [];
      let received = 0;
      res.on('data', (c: Buffer) => {
        received += c.length;
        if (received > maxBytes) {
          fail(new PinnedTransportError('research response exceeds the configured size bound', 'too-large'));
          return;
        }
        chunks.push(c);
      });
      res.on('end', () => {
        if (settled) return;
        settled = true;
        resolve({
          status: res.statusCode ?? 200,
          headers: res.headers,
          bodyText: Buffer.concat(chunks).toString('utf-8'),
        });
      });
      res.on('error', () => {
        fail(new PinnedTransportError('response stream failed', 'connection'));
      });
    });

    req.on('timeout', () => {
      fail(new PinnedTransportError(`research fetch timed out after ${String(timeoutMs)}ms`, 'timeout'));
    });
    req.on('error', (err: NodeJS.ErrnoException) => {
      // TLS verification failures (ERR_TLS_CERT_ALTNAME_INVALID,
      // UNABLE_TO_VERIFY_LEAF_SIGNATURE, DEPTH_ZERO_SELF_SIGNED_CERT...)
      // surface here — all fail-closed as 'tls'.
      if ((err.code ?? '').startsWith('ERR_TLS')) {
        fail(new PinnedTransportError('TLS verification failed (certificate rejected)', 'tls'));
        return;
      }
      if (err.message === 'socket hang up') {
        fail(new PinnedTransportError('upstream connection failed', 'connection'));
        return;
      }
      fail(new PinnedTransportError('upstream connection failed', 'connection'));
    });
    req.end();
  });
}
