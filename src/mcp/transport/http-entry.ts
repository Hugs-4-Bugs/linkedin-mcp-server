/**
 * HTTP entry (local dev loopback + remote staging/production deployment).
 * Usage: node dist/mcp/transport/http-entry.js
 *
 * M1: loopback-only local, plain HTTP, exact /mcp route, body cap.
 * M2: OAuth web routes (connect/callback) + mock consent route.
 * M5: the remote security + product layer:
 *   - auth middleware: session cookie / bearer API token -> authenticated
 *     tenant (AsyncLocalStorage); caller-supplied tenant ids are never read;
 *   - /auth/login enforces same-origin POSTs; logout uses CSRF double-submit;
 *   - /mcp requires authentication in staging/production (401 otherwise);
 *     local remains open on loopback for M1–M4 compatibility;
 *   - /admin UI page (self-contained, CSP-safe, speaks MCP itself);
 *   - security headers on every response + request-size cap + per-IP rate
 *     limit;
 *   - /healthz for load balancers; SIGTERM/SIGINT graceful shutdown;
 *   - TLS: production/staging EXPECT termination at the proxy; this process
 *     binds HTTP_HOST only (config-enforced loopback in local).
 *
 * stdio mode (stdio-entry) is untouched by all of this.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import { loadConfig, type AppConfig } from '../../config/config.js';
import { createLogger } from '../../observability/logger.js';
import { buildPersistentRuntime, createMcpServer, type AppRuntime } from '../serverFactory.js';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { LinkedInMockProvider } from '../../auth/linkedin/mockProvider.js';
import { CallbackError, RateLimitError } from '../../auth/linkedin/connectionService.js';
import { AuthError, type UserAuthStore } from '../../auth/users/userAuthStore.js';
import { handleMcpOAuthRoutes, wwwAuthenticateForResource } from '../../auth/mcpOAuth/routes.js';
import { runWithTenant } from '../../identity/requestTenant.js';
import { ADMIN_PAGE_HTML } from './adminPage.js';
import { TokenBucket } from '../../usage/tokenBucket.js';
import {
  processWebhook,
  webhookStatusFor,
  type WebhookResult,
} from '../../billing/webhookRoute.js';
import { isBillingEnabled } from '../../billing/enforcement.js';
import { handleBillingApiRoutes, isBillingApiRoute } from './billingApi.js';
import { metrics, MetricsRegistry } from '../../observability/metrics.js';

const log = createLogger('entry:http');

/** Request-body cap at the bridge (config: MAX_BODY_MIB, default 1 MiB). */
function maxBodyBytes(config: AppConfig): number {
  return config.MAX_BODY_MIB * 1024 * 1024;
}

function routePath(url: string | undefined): string {
  return url?.split('?')[0] ?? '';
}

function isMcpRoute(url: string | undefined): boolean {
  const path = routePath(url);
  return path === '/mcp' || path === '/mcp/';
}

/** M9 issue #13: the webhook route exists only when billing is enabled. */
function isBillingWebhookRoute(req: IncomingMessage, runtime: AppRuntime): boolean {
  if (req.method !== 'POST') {
    return false;
  }
  const path = routePath(req.url);
  if (path !== '/webhooks/razorpay') {
    return false;
  }
  // Self-hosted / disabled: the route is never mounted — a probe gets 404.
  const enforcement = runtime.billing;
  return enforcement !== undefined && isBillingEnabled(enforcement) && runtime.billingStore !== undefined;
}

/**
 * M9 issue #13: webhook handler. Raw bytes are accumulated BEFORE any JSON
 * parse (HMAC must run over the exact received bytes); the signature is
 * timing-safe-verified, the event id deduped, and the state machine applied
 * in one transaction by the store. Audit rows via the existing audit_log
 * (actor 'billing:webhook', action = event code, no payloads).
 */
async function handleBillingWebhook(
  req: IncomingMessage,
  res: ServerResponse,
  runtime: AppRuntime,
  config: AppConfig,
): Promise<void> {
  const store = runtime.billingStore;
  const enforcement = runtime.billing;
  if (store === undefined || enforcement === undefined || !isBillingEnabled(enforcement)) {
    jsonError(res, 404, 'not found');
    return;
  }
  const secret = config.RAZORPAY_WEBHOOK_SECRET ?? '';
  const signature = req.headers['x-razorpay-signature'];
  const eventId = req.headers['x-razorpay-event-id'];
  const chunks: Buffer[] = [];
  let total = 0;
  let failed = false;
  req.on('data', (chunk: Buffer) => {
    total += chunk.length;
    if (total > maxBodyBytes(config)) {
      failed = true; // cap BEFORE buffering (same app rule as /mcp)
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });
  req.on('error', () => {
    failed = true;
  });
  // Issue #32: after req.destroy() ('too large') the 'end' event never
  // fires — also resolve on 'close' (emitted for destroyed sockets) and
  // 'error' so the handler cannot hang open on its closure.
  await new Promise<void>((resolve) => {
    req.on('end', resolve);
    req.on('close', resolve);
    req.on('error', resolve);
  });
  if (failed as boolean) {
    jsonError(res, 413, 'payload too large');
    return;
  }
  const raw = Buffer.concat(chunks);
  const audit = (action: string, detail: string): Promise<void> => {
    const s = runtime.authStore;
    if (s === undefined) return Promise.resolve();
    // Webhook actions are provider-driven (no authenticated tenant); the
    // store's audit() signature needs a tenant id — use the operator
    // system scope. Payloads are never included.
    return s.audit('system:billing', action, detail).catch(() => undefined);
  };
  const sigStr = typeof signature === 'string' ? signature : undefined;
  const evtStr = typeof eventId === 'string' ? eventId : undefined;
  let result: WebhookResult;
  try {
    result = await processWebhook(
      raw,
      sigStr,
      evtStr,
      { store, secret, maxBodyBytes: maxBodyBytes(config), audit },
    );
  } catch (err) {
    log.error('webhook processing failed', { error: err instanceof Error ? err.message : String(err) });
    result = 'invalid-payload';
  }
  // Cache invalidation so revocations take effect on the next tool call
  // (bounded by the TTL anyway; this makes it immediate for this process).
  if (result === 'verified-applied') {
    enforcement.invalidate('*');
  }
  const status = webhookStatusFor(result);
  if (status === 200) {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: result === 'verified-duplicate' ? 'duplicate' : 'received' }));
    return;
  }
  jsonError(res, status, result === 'invalid-signature' ? 'invalid signature' : 'bad request');
}

/** Parse cookies into a simple map (single header, small values). */
function cookieValue(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers.cookie;
  if (typeof raw !== 'string') return undefined;
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

function bearerToken(req: IncomingMessage): string | undefined {
  const h = req.headers.authorization;
  if (typeof h === 'string' && h.startsWith('Bearer ')) return h.slice(7).trim();
  return undefined;
}

/** Browser POSTs that create a session must originate from this server's UI. */
function requestOriginMatches(
  req: IncomingMessage,
  configuredIssuer: string | undefined,
  environment: AppConfig['ENVIRONMENT'],
): boolean {
  const rawOrigin = req.headers.origin;
  if (typeof rawOrigin !== 'string') return false;
  let actualOrigin: string;
  let expectedOrigin: string;
  try {
    actualOrigin = new URL(rawOrigin).origin;
    if (configuredIssuer !== undefined && configuredIssuer !== '') {
      expectedOrigin = new URL(configuredIssuer).origin;
    } else {
      const host = req.headers.host;
      if (typeof host !== 'string' || host.length === 0) return false;
      const scheme = environment === 'local' ? 'http' : 'https';
      expectedOrigin = new URL(`${scheme}://${host}`).origin;
    }
  } catch {
    return false;
  }
  return actualOrigin === expectedOrigin;
}

/** Security headers applied to every response this process emits. */
function secureHeaders(res: ServerResponse, nonce: string): void {
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('x-frame-options', 'DENY');
  res.setHeader('referrer-policy', 'no-referrer');
  res.setHeader('content-security-policy', `default-src 'none'; script-src 'self' 'nonce-${nonce}'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'`);
  res.setHeader('cache-control', 'no-store');
}

function jsonError(res: ServerResponse, status: number, code: string): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: code }));
}

/**
 * M10 issue #17 (Operational health): readiness check behind /ready.
 * In-memory mode has no external dependency — always ready. Persistent
 * mode answers a bounded 1s SELECT 1 through the ACTUAL executor the
 * tools use (no second pool, no divergent path). A DB that cannot answer
 * one trivial query within 1s must pull the replica from rotation.
 */
async function isRuntimeReady(runtime: AppRuntime): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (runtime.storageBackend === 'in-memory') {
    return { ok: true };
  }
  const exec = runtime.readinessExecutor;
  if (exec === undefined) {
    // No executor exposed: fail-open only for in-memory (covered above);
    // a persistent backend without an executor is a build inconsistency.
    return { ok: false, reason: 'persistence configured but no executor' };
  }
  try {
    await Promise.race([
      exec.query({ sql: 'SELECT 1 AS one' }),
      new Promise<never>((_, reject) => { setTimeout(() => { reject(new Error('readiness probe timeout (1s)')); }, 1000).unref(); }),
    ]);
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

interface AuthParts {
  authStore: UserAuthStore | undefined;
  authMode: 'session' | 'mock';
  /** Session cookie name (config.SESSION_COOKIE_NAME — issue #32). */
  sessionCookieName: string;
  /** ChatGPT Cloud connector (issues #52/#10): the MCP OAuth 2.1 AS store,
   * present only when MCP_OAUTH_ISSUER is configured with persistence.
   * Bearer tokens issued by /oauth/token authenticate /mcp through it. */
  mcpOAuth: import('../../auth/mcpOAuth/store.js').SqlMcpOAuthStore | undefined;
}

/** Authenticated request credential: the server-authoritative tenant the
 * request will run under (never client-supplied), plus the credential kind:
 * console session, static bearer API token, or a ChatGPT-connector MCP
 * OAuth token (issues #52/#10). */
interface AuthCredential {
  tenantId: string;
  via: 'session' | 'bearer' | 'mcp-oauth';
  username?: string;
  csrf?: string;
}

/** Extract + validate the request credential; returns null when unauthenticated. */
async function authenticate(
  req: IncomingMessage,
  parts: AuthParts,
): Promise<AuthCredential | null> {
  if (parts.authStore === undefined) return null; // in-memory mode: open local
  const bearer = bearerToken(req);
  if (bearer !== undefined) {
    // ChatGPT Cloud connector tokens (mcp-t_ prefix) resolve through the
    // MCP OAuth AS store; other bearers stay on the API-token path. The
    // token's tenant is authoritative — never a client-supplied tenant.
    if (parts.mcpOAuth !== undefined && bearer.startsWith('mcp-t_')) {
      try {
        const token = await parts.mcpOAuth.resolveAccessToken(bearer);
        if (!(await parts.authStore.isUserActive(token.userId, token.tenantId))) return null;
        return { tenantId: token.tenantId, via: 'mcp-oauth' };
      } catch {
        return null;
      }
    }
    try {
      const user = await parts.authStore.resolveApiToken(bearer);
      return { tenantId: user.tenantId, username: user.username, via: 'bearer' };
    } catch {
      return null;
    }
  }
  const cookie = cookieValue(req, parts.sessionCookieName);
  if (cookie !== undefined) {
    try {
      const session = await parts.authStore.resolveSession(cookie);
      return { tenantId: session.user.tenantId, via: 'session', csrf: session.csrfTokenDigest };
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * OAuth web routes (owner D-A8 flow), now tenant-bound to the AUTHENTICATED
 * tenant in remote mode (state rows are per-tenant; cross-tenant state reuse
 * fails). In local in-memory mode the fixed local tenant applies.
 */
async function handleOAuthRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  runtime: AppRuntime,
  auth: { tenantId: string } | null,
): Promise<boolean> {
  const path = routePath(req.url);
  if (path !== '/linkedin/connect' && path !== '/linkedin/callback') return false;
  if (req.method !== 'GET') {
    res.writeHead(405, { 'content-type': 'application/json', allow: 'GET' });
    res.end(JSON.stringify({ error: 'method not allowed' }));
    return true;
  }
  // Remote mode: OAuth routes require an authenticated browser session.
  if (runtime.authStore !== undefined && auth === null) {
    jsonError(res, 401, 'authentication required');
    return true;
  }
  // Tenant for OAuth routes: the authenticated user's tenant, or the
  // LOCAL_DEV_TENANT constant (NOT a hand-rolled tenant object — the vault
  // keys include userId, so a mismatched userId splits the token store).
  const tenantCtx = auth !== null
    ? { tenantId: auth.tenantId, userId: auth.tenantId }
    : runtime.tenant;
  if (path === '/linkedin/connect') {
    try {
      const start = await runtime.connection.connect(tenantCtx);
      log.info('oauth connect redirect', { tenant: tenantCtx.tenantId });
      res.writeHead(303, { location: start.authorizationUrl });
      res.end();
    } catch (err) {
      if (err instanceof RateLimitError) {
        res.writeHead(429, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'rate limit: too many connect attempts; retry later' }));
      } else {
        log.error('connect route failed', { error: err instanceof Error ? err.message : String(err) });
        jsonError(res, 500, 'failed to start connection flow');
      }
    }
    return true;
  }
  // /linkedin/callback
  const url = new URL(req.url ?? '/', `http://${runtime.config.HTTP_HOST}:${String(runtime.config.HTTP_PORT)}`);
  const state = url.searchParams.get('state') ?? '';
  const code = url.searchParams.get('code') ?? '';
  const errorParam = url.searchParams.get('error');
  // This endpoint is an OAuth browser redirect URI, not a JSON API.
  // LinkedIn controls the redirect request's Accept header, so it is not a
  // reliable signal for deciding whether to render JSON or return the user
  // to the console. Always finish the browser flow in the application UI.
  const dashboardRedirect = (result: 'connected' | 'error'): void => {
    res.writeHead(303, {
      location: '/admin?linkedin=' + result,
      'cache-control': 'no-store',
    });
    res.end();
  };
  if (errorParam !== null) {
    log.info('oauth callback error param', { errorParam });
    dashboardRedirect('error');
    return true;
  }
  if (state === '' || code === '') {
    dashboardRedirect('error');
    return true;
  }
  try {
    const status = await runtime.connection.handleCallback(tenantCtx, state, code);
    log.info('oauth callback accepted', { scopes: status.scopes.join(' '), tenant: tenantCtx.tenantId });
    dashboardRedirect('connected');
  } catch (err) {
    if (err instanceof CallbackError) {
      log.warn('oauth callback rejected', { code: err.code, tenant: tenantCtx.tenantId });
      dashboardRedirect('error');
    } else {
      log.error('callback failed', { error: err instanceof Error ? err.message : String(err) });
      dashboardRedirect('error');
    }
  }
  return true;
}

/**
 * Mock-provider consent route (local mock OAuth only, unchanged from M2).
 */
function handleMockAuthorize(
  req: IncomingMessage,
  res: ServerResponse,
  runtime: AppRuntime,
): boolean {
  const path = routePath(req.url);
  if (path !== '/mock/linkedin/authorize') return false;
  const provider = (runtime as { mockProvider?: LinkedInMockProvider }).mockProvider;
  if (runtime.config.OAUTH_PROVIDER !== 'mock' || provider === undefined) {
    jsonError(res, 404, 'mock provider not active');
    return true;
  }
  const url = new URL(req.url ?? '/', `http://${runtime.config.HTTP_HOST}:${String(runtime.config.HTTP_PORT)}`);
  const state = url.searchParams.get('state') ?? '';
  const redirectUri = url.searchParams.get('redirect_uri') ?? 'http://127.0.0.1/mock-callback';
  if (state === '') {
    jsonError(res, 400, 'missing state');
    return true;
  }
  // redirect_uri is bounded: only the configured callback origin is honored
  // (default loopback) — no arbitrary third-party redirect.
  const back = new URL(redirectUri);
  if (back.hostname !== '127.0.0.1' && back.hostname !== 'localhost' && back.hostname !== runtime.config.HTTP_HOST) {
    jsonError(res, 400, 'redirect_uri not allowed');
    return true;
  }
  const code = provider.issueCode(['openid', 'profile', 'email', 'w_member_social']);
  back.searchParams.set('code', code);
  back.searchParams.set('state', state);
  res.writeHead(303, { location: back.toString() });
  res.end();
  return true;
}

/** Read a JSON body with a hard byte cap. */
function readJsonBody(req: IncomingMessage, limit: number): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (c: Buffer) => {
      if (tooLarge) return; // Drain without retaining attacker-controlled bytes.
      size += c.length;
      if (size > limit) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (tooLarge) {
        reject(new Error('payload too large'));
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>);
      } catch {
        reject(new Error('invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

/**
 * Auth + product routes (M5):
 *   POST /auth/login    {username,password}  -> session cookie + CSRF token
 *   POST /auth/logout   (CSRF)               -> revoke session
 *   GET  /auth/state                          -> who am I (safe fields only)
 *   GET  /admin                                -> the UI page
 *   GET  /healthz                              -> liveness (no auth)
 */
async function handleAuthAndUiRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  runtime: AppRuntime,
  auth: AuthCredential | null,
  authStore: UserAuthStore | undefined,
  nonce: string,
  sessionCookieName: string,
): Promise<boolean> {
  const path = routePath(req.url);
  const isUi = path === '/admin' || path === '/admin/';
  const isAuthRoute = path.startsWith('/auth/');
  if (!isUi && !isAuthRoute && path !== '/healthz' && path !== '/metrics' && path !== '/ready') return false;

  if (path === '/healthz') {
    if (req.method !== 'GET') {
      jsonError(res, 405, 'method not allowed');
      return true;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, backend: runtime.storageBackend, env: runtime.config.ENVIRONMENT }));
    return true;
  }

  // M10 issue #17 (Observability): Prometheus text exposition. Liveness
  // probe semantics (not readiness): unauthenticated by design so a
  // scrape works before login; exposes ONLY this process's own counters
  // — no tenant data, no secrets, no payloads, bounded label space.
  if (path === '/metrics') {
    if (req.method !== 'GET') {
      jsonError(res, 405, 'method not allowed');
      return true;
    }
    res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' });
    res.end(metrics.render());
    return true;
  }

  // M10 issue #17 (Operational health): readiness probe. Liveness says
  // "the process exists"; readiness says "it can serve traffic" — for
  // this deployment that means the persistence layer answers. In-memory
  // mode is always ready (no DB dependency to check).
  if (path === '/ready') {
    if (req.method !== 'GET') {
      jsonError(res, 405, 'method not allowed');
      return true;
    }
    const started = Date.now();
    const ready = await isRuntimeReady(runtime);
    const body = {
      ok: ready.ok,
      backend: runtime.storageBackend,
      checkedMs: Date.now() - started,
    };
    if (!ready.ok) {
      // 503: load balancers must pull this replica out of rotation.
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ...body, reason: ready.reason }));
      return true;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
    return true;
  }

  if (isUi) {
    if (req.method !== 'GET') {
      jsonError(res, 405, 'method not allowed');
      return true;
    }
    // The page is static; auth state is fetched by the client itself.
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(ADMIN_PAGE_HTML.replace('<script>', `<script nonce="${nonce}">`));
    return true;
  }

  // --- /auth/* routes ---
  if (authStore === undefined) {
    // in-memory local mode: no user database configured.
    jsonError(res, 503, 'authentication not configured (no DATABASE_URL)');
    return true;
  }
  if (path === '/auth/login' && req.method === 'POST') {
    try {
      const body = await readJsonBody(req, maxBodyBytes(runtime.config));
      // Login CSRF is distinct from authenticated-session CSRF: no session
      // cookie exists yet, so bind the browser POST to the configured public
      // origin (or the canonical request origin in local/session-only mode).
      if (!requestOriginMatches(req, runtime.config.MCP_OAUTH_ISSUER, runtime.config.ENVIRONMENT)) {
        jsonError(res, 403, 'origin validation failed');
        return true;
      }
      const username = typeof body.username === 'string' ? body.username : '';
      const password = typeof body.password === 'string' ? body.password : '';
      if (username === '' || password === '') {
        jsonError(res, 400, 'username and password required');
        return true;
      }
      const user = await authStore.verifyCredential(username, password);
      const session = await authStore.issueSession(user);
      await authStore.audit(user.tenantId, user.username, 'login', 'session issued');
      // HttpOnly + SameSite=Lax (the OAuth redirect chain needs Lax so the
      // callback fetch carries the cookie) + Secure in staging/production.
      const secure = runtime.config.ENVIRONMENT === 'local' ? '' : '; Secure';
      res.writeHead(200, {
        'content-type': 'application/json',
        'cache-control': 'no-store',
        'set-cookie': `${runtime.config.SESSION_COOKIE_NAME}=${session.token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${String(Math.floor(runtime.config.SESSION_TTL_SECONDS))}${secure}`,
      });
      res.end(JSON.stringify({
        authenticated: true,
        username: user.username,
        tenantId: user.tenantId,
        csrfToken: session.csrfToken,
        expiresAt: session.expiresAt,
      }));
    } catch (err) {
      if (err instanceof AuthError) {
        // Uniform message; never reveal which factor failed.
        jsonError(res, 401, 'invalid credentials');
        return true;
      }
      if (err instanceof Error && err.message === 'payload too large') {
        jsonError(res, 413, 'payload too large');
        return true;
      }
      log.error('login route failed', { error: err instanceof Error ? err.message : String(err) });
      jsonError(res, 500, 'login failed');
    }
    return true;
  }
  if (path === '/auth/logout' && req.method === 'POST') {
    const cookie = cookieValue(req, sessionCookieName);
    if (cookie === undefined || auth === null) {
      jsonError(res, 401, 'authentication required');
      return true;
    }
    // CSRF: session cookie + header double-submit.
    const headerRaw = req.headers['x-csrf-token'];
    const header = Array.isArray(headerRaw) ? headerRaw[0] : headerRaw;
    if (auth.via !== 'session' || !authStore.verifyCsrfDigest(auth.csrf ?? '', header)) {
      jsonError(res, 403, 'csrf validation failed');
      return true;
    }
    // Revocation is the security boundary. Once it succeeds, an audit
    // storage failure must not turn a completed logout into an apparent
    // failure (or leave the browser holding a stale session cookie).
    await authStore.revokeSession(cookie);
    if (auth.tenantId) {
      try {
        await authStore.audit(auth.tenantId, 'user', 'logout', 'session revoked');
      } catch (err) {
        log.error('logout audit write failed after session revocation', {
          tenantId: auth.tenantId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    res.writeHead(200, {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'set-cookie': `${runtime.config.SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`,
    });
    res.end(JSON.stringify({ authenticated: false }));
    return true;
  }
  if (path === '/auth/state' && req.method === 'GET') {
    if (auth === null) {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ authenticated: false }));
      return true;
    }
    // The console reloads this endpoint to restore its authenticated UI.
    // Re-issue the session's existing CSRF token to the same-origin client so
    // a page refresh does not leave the user authenticated but unable to POST
    // protected actions such as logout. Never expose a token for bearer auth.
    let csrfToken: string | undefined;
    if (auth.via === 'session' && authStore !== undefined) {
      const cookie = cookieValue(req, sessionCookieName);
      if (cookie !== undefined) {
        const session = await authStore.resolveSession(cookie);
        csrfToken = session.csrfToken;
      }
    }
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify({
      authenticated: true,
      tenantId: auth.tenantId,
      username: auth.username ?? null,
      via: auth.via,
      ...(csrfToken ? { csrfToken } : {}),
    }));
    return true;
  }
  jsonError(res, 404, 'not found');
  return true;
}

/**
 * MCP request bridge: absorb the body with the byte cap, then forward the
 * web-standard Request to the SDK handler — all inside the tenant ALS
 * scope so tool calls resolve the authenticated tenant.
 */
function setupBodyBridge(
  req: IncomingMessage,
  res: ServerResponse,
  tenantCtx: { tenantId: string; userId: string },
  config: AppConfig,
  handler: ReturnType<typeof createMcpHandler>,
): void {
  const chunks: Buffer[] = [];
  let size = 0;
  let oversized = false;
  req.on('data', (c: Buffer) => {
    if (oversized) return; // Drain the stream without retaining further bytes.
    size += c.length;
    if (size > maxBodyBytes(config)) {
      oversized = true;
      chunks.length = 0;
      jsonError(res, 413, 'payload too large');
      return;
    }
    chunks.push(c);
  });
  req.on('end', () => {
    if (oversized) return;
    // Re-enter the tenant scope for the SDK's async chain.
    runWithTenant(tenantCtx, () => {
      const url = `http://${config.HTTP_HOST}:${String(config.HTTP_PORT)}${req.url ?? ''}`;
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === 'string') headers.set(k, v);
        else if (Array.isArray(v)) for (const item of v) headers.append(k, item);
      }
      const init: RequestInit = { method: req.method ?? 'GET', headers };
      const buf = Buffer.concat(chunks);
      if (buf.length > 0) init.body = new Uint8Array(buf);
      handler
        .fetch(new Request(url, init))
        .then(async (resp) => {
          res.writeHead(resp.status, Object.fromEntries(resp.headers.entries()));
          const out = Buffer.from(await resp.arrayBuffer());
          res.end(out);
        })
        .catch((err: unknown) => {
          log.error('fetch bridge failed', { error: err instanceof Error ? err.message : String(err) });
          jsonError(res, 500, 'internal');
        });
    });
  });
  req.on('error', (err: Error) => {
    log.warn('request stream error', { error: err.message });
  });
}

async function main(): Promise<void> {
  const config = loadConfig();
  const runtime = await buildPersistentRuntime(config);
  const handler = createMcpHandler(() => createMcpServer(runtime), {
    onerror: (err) => {
      log.error('http handler error', { error: err.message });
    },
  });

  const authParts: AuthParts = {
    authStore: runtime.authStore,
    authMode: config.AUTH_MODE,
    sessionCookieName: config.SESSION_COOKIE_NAME,
    mcpOAuth: runtime.mcpOAuth,
  };
  // ChatGPT Cloud connector (issues #52/#10): the MCP OAuth 2.1
  // authorization-server routes (RFC 8414/9728 metadata, RFC 7591 DCR,
  // authorize + token + revoke). Mounted before the /mcp auth gate so
  // discovery/DCR/token exchanges work pre-authentication; the authorize
  // round-trip itself rides the existing console session. No issuer
  // configured -> the whole surface is absent (fail-closed, no guessed
  // internal URLs advertised to the public internet).
  const mcpOAuthIssuer = config.MCP_OAUTH_ISSUER;
  // Per-client rate limiter (in-process fixed window). Issue #32:
  // - When HTTP_TRUSTED_PROXY is set and the socket peer IS that proxy,
  //   the client identity comes from X-Forwarded-For (the FIRST value —
  //   closest to the client; later values are untrusted appends). This
  //   keeps the shipped Caddy deployment from collapsing ALL clients
  //   into ONE shared bucket (one noisy tenant used to rate-limit the
  //   whole deployment).
  // - Without the knob, the socket address is used — XFF is IGNORED, so
  //   no client can spoof its identity by sending the header directly.
  // - The bucket Map is periodically EVICTED (idle buckets dropped) so
  //   unique client IPs cannot grow it without bound.
  const ipBuckets = new Map<string, TokenBucket>();
  const clientIpOf = (req: IncomingMessage): string => {
    const peer = req.socket.remoteAddress ?? 'unknown';
    if (config.HTTP_TRUSTED_PROXY !== undefined && peer === config.HTTP_TRUSTED_PROXY) {
      const xff = req.headers['x-forwarded-for'];
      const first = Array.isArray(xff) ? xff[0] : xff;
      const client = first?.split(',')[0]?.trim();
      if (client !== undefined && client.length > 0) return client;
    }
    return peer;
  };
  const rateLimit = (ip: string): boolean => {
    let b = ipBuckets.get(ip);
    if (b === undefined) {
      b = new TokenBucket({ key: `ip:${ip}`, capacity: config.HTTP_RATE_LIMIT_PER_MINUTE, windowMs: 60_000 });
      ipBuckets.set(ip, b);
    }
    return b.take();
  };
  // Evict idle buckets every 10 minutes (a bucket whose window has fully
  // elapsed holds no live hits; recreating it later is free).
  const eviction = setInterval(() => {
    const cutoff = Date.now() - 60_000;
    for (const [ip, b] of ipBuckets) {
      if (b.lastTake() < cutoff) ipBuckets.delete(ip);
    }
  }, 600_000);
  eviction.unref();

  const server = createServer((req, res) => {
    const nonce = randomBytes(16).toString('base64');
    secureHeaders(res, nonce);
    const routeClass = MetricsRegistry.routeClassOf(routePath(req.url));
    metrics.httpStart();
    // Response/finish hook: record status + in-flight decrement exactly
    // once (close fires for aborted connections too).
    res.on('close', () => {
      if (res.writableEnded) metrics.httpEnd(routeClass, res.statusCode);
      else metrics.httpAborted();
    });
    const ip = clientIpOf(req);
    if (!rateLimit(ip)) {
      jsonError(res, 429, 'rate limit exceeded');
      return;
    }
    void (async () => {
      try {
        const auth = await authenticate(req, authParts);
        // ChatGPT Cloud connector (issues #52/#10): MCP OAuth AS routes
        // (metadata / DCR / authorize / token / revoke). Before the auth
        // gate: discovery and token exchange are pre-auth by design;
        // authorize itself resolves the console session internally.
        if (mcpOAuthIssuer !== undefined && runtime.mcpOAuth !== undefined && runtime.authStore !== undefined) {
          const mcpOAuthStore = runtime.mcpOAuth;
          const authStore = runtime.authStore;
          const handled = await handleMcpOAuthRoutes(req, res, {
            store: mcpOAuthStore,
            issuer: mcpOAuthIssuer,
            accessTtlMs: config.MCP_OAUTH_ACCESS_TTL_SECONDS * 1000,
            codeTtlMs: 5 * 60_000, // RFC 6749: recommend <= 10min; 5 is tighter
            resolveSession: async (cookie) => {
              try {
                if (cookie === undefined) return null;
                return await authStore.resolveSession(cookie);
              } catch {
                return null;
              }
            },
            // Inline sign-in inside the connector popup (fresh browser
            // context, no console cookie): same credential store, same
            // uniform failure — never distinguishes bad-user from
            // bad-password.
            verifyCredentials: async (username, password) => {
              try {
                return await authStore.verifyCredential(username, password);
              } catch {
                return null;
              }
            },
            issueSession: async (user) => authStore.issueSession(user),
            sessionTtlSeconds: config.SESSION_TTL_SECONDS,
            secureCookie: config.ENVIRONMENT !== 'local',
            audit: (tenantId, actor, action, detail) => authStore.audit(tenantId, actor, action, detail),
          }, config.SESSION_COOKIE_NAME);
          if (handled) return;
        }
        // Remote mode: /mcp and OAuth routes require authentication.
        const authRequired = runtime.authStore !== undefined;
        if (await handleAuthAndUiRoutes(req, res, runtime, auth, runtime.authStore, nonce, authParts.sessionCookieName)) return;
        if (await handleOAuthRoutes(req, res, runtime, auth)) return;
        if (handleMockAuthorize(req, res, runtime)) return;
        // M9 issue #13: provider webhook route (mounted ONLY when billing is
        // enabled; raw-body capture precedes ALL parsing because the HMAC is
        // computed over the exact received bytes).
        if (isBillingWebhookRoute(req, runtime)) {
          await handleBillingWebhook(req, res, runtime, config);
          return;
        }
        // M9: authenticated billing REST API for the console UI (mounted
        // only when billing is enabled; disabled servers 404 via the
        // fall-through below — self-hosted boundary).
        if (isBillingApiRoute(req, runtime)) {
          await handleBillingApiRoutes(req, res, {
            runtime,
            config,
            auth,
            authStore: runtime.authStore,
          });
          return;
        }
        if (!isMcpRoute(req.url)) {
          jsonError(res, 404, 'not found');
          return;
        }
        if (authRequired && auth === null) {
          // RFC 9728: point the connector at the protected-resource
          // document so it can discover the AS and start OAuth. Without an
          // issuer the plain 401 stands (nothing to advertise).
          if (mcpOAuthIssuer !== undefined) {
            res.writeHead(401, {
              'content-type': 'application/json',
              'www-authenticate': wwwAuthenticateForResource(mcpOAuthIssuer),
            });
            res.end(JSON.stringify({ error: 'authentication required' }));
            return;
          }
          jsonError(res, 401, 'authentication required');
          return;
        }
        // Authenticated tenant from the credential; the fixed local-dev
        // tenant constant otherwise (same object the tools use).
        const tenantCtx = auth !== null
          ? { tenantId: auth.tenantId, userId: auth.tenantId }
          : runtime.tenant;
        // The MCP handler + tools run with the AUTHENTICATED tenant
        // installed. The scope is re-entered inside 'end' so the SDK's
        // async chain resolves tools with the right tenant.
        runWithTenant(tenantCtx, () => {
          setupBodyBridge(req, res, tenantCtx, config, handler);
        });
      } catch (err) {
        log.error('request dispatch failed', { error: err instanceof Error ? err.message : String(err) });
        jsonError(res, 500, 'internal');
      }
    })();
  });

  await new Promise<void>((resolve) => {
    server.listen(config.HTTP_PORT, config.HTTP_HOST, () => {
      resolve();
    });
  });
  log.info('http MCP server started', {
    host: config.HTTP_HOST,
    port: config.HTTP_PORT,
    route: '/mcp',
    environment: config.ENVIRONMENT,
    storage: runtime.storageBackend,
    auth: runtime.authStore !== undefined ? 'session' : 'none (local)',
  });

  // Graceful shutdown: stop accepting, close DB, exit.
  const shutdown = (signal: string): void => {
    log.info('shutting down', { signal });
    server.close(() => {
      void runtime.close().then(() => {
        process.exit(0);
      });
    });
    // Hard stop if the graceful path hangs.
    setTimeout(() => {
      process.exit(1);
    }, 10_000).unref();
  };
  process.on('SIGTERM', () => { shutdown('SIGTERM'); });
  process.on('SIGINT', () => { shutdown('SIGINT'); });
}

void main();
