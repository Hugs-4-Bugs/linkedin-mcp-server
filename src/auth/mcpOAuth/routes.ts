/**
 * MCP OAuth 2.1 authorization-server HTTP routes (issues #52/#10 — ChatGPT
 * Cloud connector). Implements the surface the MCP authorization spec and
 * ChatGPT's connector client actually drive:
 *
 *   GET  /.well-known/oauth-authorization-server   RFC 8414 AS metadata
 *   GET  /.well-known/oauth-protected-resource     RFC 9728 resource metadata
 *   POST /oauth/register                            RFC 7591 dynamic client registration
 *   GET  /oauth/authorize                          authorization-code flow start
 *   POST /oauth/authorize                           login + consent submit
 *   POST /oauth/token                              code + refresh grants (PKCE S256)
 *   POST /oauth/revoke                             token revocation
 *
 * The authorize browser round-trip reuses the EXISTING /auth/login session
 * (cookie) so a user connects the same account they use on the console;
 * consent is explicit and per-client. 401s on /mcp carry a
 * WWW-Authenticate header pointing at the protected-resource document so
 * the connector can start discovery.
 *
 * Identity: tokens are bound to the authenticating user's tenant; the /mcp
 * request runs under that tenant (never a client-supplied one).
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { createLogger } from '../../observability/logger.js';
import { McpOAuthError, SqlMcpOAuthStore } from './store.js';

const log = createLogger('auth:mcp-oauth:routes');

export const MCP_SCOPE = 'mcp';
/** Authorization-server scopes; offline_access supports durable client refresh. */
export const MCP_SUPPORTED_SCOPES = [MCP_SCOPE, 'offline_access'] as const;

/** PKCE S256 verifier validation (RFC 7636 §4.4.1 + §4.2). */
const CODE_VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;

/**
 * HTTPS is required for OAuth callbacks, except local loopback callbacks
 * used by development tools such as MCP Inspector.
 */
function isAllowedRedirectUri(value: string): boolean {
  try {
    const parsed = new URL(value);

    if (parsed.hash !== '') return false;
    if (parsed.protocol === 'https:') return true;
    if (parsed.protocol !== 'http:') return false;

    const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');

    return hostname === 'localhost'
      || hostname === '127.0.0.1'
      || hostname === '::1';
  } catch {
    return false;
  }
}

function json(res: ServerResponse, status: number, body: Record<string, unknown>, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}

function oauthError(res: ServerResponse, status: number, code: string, description: string): void {
  json(res, status, { error: code, error_description: description });
}

function qs(params: Record<string, string | null | undefined>): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(params)) {
    if (v !== null && v !== undefined && v.length > 0) parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
  }
  return parts.length > 0 ? `?${parts.join('&')}` : '';
}

/** Bounded read of a small form/JSON body (authorize POST / token POST /
 * register POST). Form-encoded pairs map to strings; JSON bodies keep
 * their types (RFC 7591 sends redirect_uris as a JSON ARRAY, not a
 * comma-joined string). */
async function readBody(req: IncomingMessage, limit = 32 * 1024): Promise<Map<string, string | readonly string[]>> {
  const fields = new Map<string, string | readonly string[]>();
  const chunks: Buffer[] = [];
  let size = 0;
  const overflow = { value: false };
  await new Promise<void>((resolve, reject) => {
    req.on('data', (c: Buffer) => {
      if (overflow.value) return; // Drain without retaining attacker-controlled bytes.
      size += c.length;
      if (size > limit) {
        overflow.value = true;
        chunks.length = 0;
        return;
      }
      chunks.push(c);
    });
    req.on('end', resolve);
    req.on('error', reject);
  });
  if (overflow.value) throw new Error('payload too large');
  const raw = Buffer.concat(chunks).toString('utf8');
  if (raw.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === 'string') fields.set(k, v);
        else if (Array.isArray(v) && v.every((item) => typeof item === 'string')) fields.set(k, v);
      }
      return fields;
    } catch {
      return fields;
    }
  }
  for (const part of raw.split('&')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    try {
      fields.set(decodeURIComponent(part.slice(0, eq)), decodeURIComponent(part.slice(eq + 1)));
    } catch {
      // malformed percent-encoding: skip the pair
    }
  }
  return fields;
}

/** A body field as a string list: JSON arrays pass through; form strings
 * split on commas/whitespace (RFC 7591 client metadata form encoding). */
function fieldList(fields: ReadonlyMap<string, string | readonly string[]>, key: string): readonly string[] {
  const v = fields.get(key);
  if (v === undefined) return [];
  if (typeof v === 'string') {
    return v.split(/[,\s]+/).map((s) => s.trim()).filter((s) => s.length > 0);
  }
  return v.filter((s) => s.length > 0);
}

/** A body field as a scalar string (or undefined). */
function fieldString(params: ReadonlyMap<string, string | readonly string[]>, key: string): string {
  const v = params.get(key);
  return typeof v === 'string' ? v : '';
}

export interface McpOAuthRouteDeps {
  readonly store: SqlMcpOAuthStore;
  readonly issuer: string;
  /** Whether RFC 7591 dynamic client registration is exposed. */
  readonly dcrEnabled: boolean;
  readonly accessTtlMs: number;
  readonly codeTtlMs: number;
  /** Resolve the session cookie -> user (reuse the console session layer). */
  resolveSession: (cookie: string | undefined) => Promise<{ user: { id: string; tenantId: string; username: string; role: string } } | null>;
  /** Verify console credentials inline (the connector popup's sign-in step —
   * same store, same scrypt work, same uniform failure message). Returns null
   * on any failure; never distinguishes bad-user from bad-password. */
  verifyCredentials: (username: string, password: string) => Promise<{ id: string; tenantId: string; username: string; role: string } | null>;
  /** Create a persistent console session after successful inline sign-in. */
  issueSession: (user: { id: string; tenantId: string; username: string; role: string }) => Promise<{ token: string; csrfToken: string; expiresAt: number }>;
  sessionTtlSeconds: number;
  secureCookie: boolean;
  /** Audit sink: tenant, actor, action, detail (never payloads/tokens). */
  audit: (tenantId: string, actor: string, action: string, detail?: string) => Promise<void>;
}

function issuerOf(issuer: string): string {
  return issuer.replace(/\/+$/, '');
}

/** Prevent cross-origin form POSTs from authorizing a connector under a victim session. */
function requestOriginMatches(req: IncomingMessage, issuer: string): boolean {
  const rawOrigin = req.headers.origin;
  if (typeof rawOrigin !== 'string') return false;
  try {
    return new URL(rawOrigin).origin === new URL(issuer).origin;
  } catch {
    return false;
  }
}

/**
 * Route dispatch. Returns true when the request was handled. Mounted before
 * the /mcp gate; all routes are unauthenticated EXCEPT authorize, which
 * requires an existing session (the login round-trip is part of the flow).
 */
export async function handleMcpOAuthRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: McpOAuthRouteDeps,
  sessionCookieName: string,
): Promise<boolean> {
  const url = new URL(req.url ?? '/', 'http://mcp-oauth-internal.invalid');
  const path = url.pathname.replace(/\/+$/, '') || '/';
  if (
    path !== '/.well-known/oauth-authorization-server'
    && path !== '/.well-known/oauth-protected-resource'
    && path !== '/oauth/register'
    && path !== '/oauth/authorize'
    && path !== '/oauth/token'
    && path !== '/oauth/revoke'
  ) {
    return false;
  }
  const iss = issuerOf(deps.issuer);

  try {
    // --- RFC 8414: authorization-server metadata ---
    if (path === '/.well-known/oauth-authorization-server' && req.method === 'GET') {
      json(res, 200, {
        issuer: iss,
        authorization_endpoint: `${iss}/oauth/authorize`,
        token_endpoint: `${iss}/oauth/token`,
        ...(deps.dcrEnabled ? { registration_endpoint: `${iss}/oauth/register` } : {}),
        revocation_endpoint: `${iss}/oauth/revoke`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['client_secret_post'],
        scopes_supported: [...MCP_SUPPORTED_SCOPES],
      });
      return true;
    }

    // --- RFC 9728: protected-resource metadata (the /mcp 401 discovery doc) ---
    if (path === '/.well-known/oauth-protected-resource' && req.method === 'GET') {
      json(res, 200, {
        resource: `${iss}/mcp`,
        authorization_servers: [iss],
        scopes_supported: [MCP_SCOPE],
        // RFC 9207 issuer identification: advertise support and echo `iss`
        // in authorization responses so connectors can use the stable
        // redirect URI instead of a per-connection callback id.
        authorization_response_iss_parameter_supported: true,
      });
      return true;
    }

    // --- RFC 7591: dynamic client registration ---
    if (path === '/oauth/register' && req.method === 'POST') {
      if (!deps.dcrEnabled) {
        oauthError(res, 404, 'registration_not_supported', 'Dynamic client registration is disabled.');
        return true;
      }
      const fields = await readBody(req);
      const uris = fieldList(fields, 'redirect_uris').slice(0, 20);
      const bad = uris.find((u) => !isAllowedRedirectUri(u));
      if (uris.length === 0 || bad !== undefined) {
        oauthError(res, 400, 'invalid_redirect_uri', 'redirect_uris must use HTTPS, except for localhost loopback URLs, and must not contain fragments.');
        return true;
      }
      const requestedGrants = fieldList(fields, 'grant_types');
      const unsupportedGrant = requestedGrants.find((g) => !['authorization_code', 'refresh_token'].includes(g));
      if (unsupportedGrant !== undefined) {
        oauthError(res, 400, 'invalid_client_metadata', 'Only authorization_code and refresh_token grants are supported.');
        return true;
      }
      const grantTypes = requestedGrants.length > 0 ? requestedGrants : ['authorization_code', 'refresh_token'];
      const requestedScopes = fieldList(fields, 'scope')
        .flatMap((s) => s.split(/\s+/))
        .filter((s) => s.length > 0);
      if (requestedScopes.some((scope) => !(MCP_SUPPORTED_SCOPES as readonly string[]).includes(scope))) {
        oauthError(res, 400, 'invalid_scope', 'This server supports only the mcp and offline_access scopes.');
        return true;
      }
      const scopes = requestedScopes.includes(MCP_SCOPE) ? requestedScopes : [MCP_SCOPE];
      const effectiveGrants = grantTypes;
      const registered = await deps.store.registerClient({
        clientName: (fieldString(fields, 'client_name') || 'mcp-client').slice(0, 200),
        redirectUris: uris,
        grantTypes: effectiveGrants,
        scopes,
      });
      json(res, 201, {
        client_id: registered.clientId,
        client_secret: registered.clientSecret,
        client_secret_expires_at: 0, // non-expiring (rotation not implemented)
        redirect_uris: uris,
        grant_types: effectiveGrants,
        token_endpoint_auth_method: 'client_secret_post',
        scope: scopes.join(' '),
      });
      return true;
    }

    // --- Authorization endpoint: GET = login/consent page, POST = submit ---
    if (path === '/oauth/authorize') {
      if (req.method !== 'GET' && req.method !== 'POST') {
        oauthError(res, 405, 'unsupported_method', 'Use GET or POST.');
        return true;
      }
      const params: ReadonlyMap<string, string | readonly string[]> = req.method === 'GET'
        ? new Map(Array.from(url.searchParams.entries()))
        : await readBody(req);
      if (req.method === 'POST' && !requestOriginMatches(req, deps.issuer)) {
        oauthError(res, 403, 'invalid_request', 'Authorization form origin validation failed.');
        return true;
      }
      const clientId = fieldString(params, 'client_id');
      const redirectUri = fieldString(params, 'redirect_uri');
      const responseType = fieldString(params, 'response_type') || 'code';
      const codeChallenge = fieldString(params, 'code_challenge');
      const codeChallengeMethod = fieldString(params, 'code_challenge_method');
      const state = fieldString(params, 'state');
      const resource = fieldString(params, 'resource') || null;
      const scope = fieldString(params, 'scope') || MCP_SCOPE;
      if (clientId === '' || redirectUri === '') {
        oauthError(res, 400, 'invalid_request', 'client_id and redirect_uri are required.');
        return true;
      }
      if (responseType !== 'code') {
        // Never redirect error responses to the redirect URI for malformed
        // non-code requests (RFC 6749 §4.2.1: refuse at the AS itself).
        oauthError(res, 400, 'unsupported_response_type', 'Only response_type=code is supported.');
        return true;
      }
      if (codeChallengeMethod !== 'S256' || !CODE_VERIFIER_RE.test(codeChallenge)) {
        oauthError(res, 400, 'invalid_request', 'PKCE S256 with a valid code_challenge is required.');
        return true;
      }
      const client = await deps.store.findClient(clientId);
      if (client === null) {
        oauthError(res, 400, 'invalid_client', 'Unknown client.');
        return true;
      }
      if (!client.grantTypes.includes('authorization_code')) {
        oauthError(res, 400, 'unauthorized_client', 'This client is not registered for authorization_code.');
        return true;
      }
      const requestedScopeValues = scope.split(/\s+/).filter((s) => s.length > 0);
      if (requestedScopeValues.some((requested) => !client.scopes.includes(requested))) {
        oauthError(res, 400, 'invalid_scope', 'Requested scope was not registered for this client.');
        return true;
      }
      if (!client.redirectUris.includes(redirectUri)) {
        // Exact-match redirect registration: NEVER redirect an error back
        // to an unregistered URI (open-redirect guard, RFC 6749 §3.1.2.3).
        oauthError(res, 400, 'invalid_redirect_uri', 'redirect_uri is not registered for this client.');
        return true;
      }

      // Session: the authorize round-trip rides the EXISTING console
      // session cookie when present; the connector popup may also arrive
      // with NO cookie (fresh browser context) — then the POST below can
      // authenticate INLINE with console credentials and the consent page
      // follows in the same popup, completing the flow without ever
      // touching the JSON /auth/login route.
      const cookieHeader = req.headers.cookie;
      let user: { id: string; tenantId: string; username: string; role: string } | null = null;
      if (typeof cookieHeader === 'string') {
        const m = new RegExp(`(?:^|;\\s*)${sessionCookieName}=([^;]+)`).exec(cookieHeader);
        if (m !== null) {
          try {
            const s = await deps.resolveSession(m[1]);
            if (s !== null) user = { id: s.user.id, tenantId: s.user.tenantId, username: s.user.username, role: s.user.role };
          } catch {
            user = null;
          }
        }
      }
      // Inline credentials (POST only): sign-in inside the connector popup.
      // On failure the login page re-renders with a generic error — the
      // authorize request itself never leaks whether the user exists.
      const submittedUser = fieldString(params, 'username');
      const submittedPass = fieldString(params, 'password');
      if (user === null && req.method === 'POST' && submittedUser !== '' && submittedPass !== '') {
        try {
          const verified = await deps.verifyCredentials(submittedUser, submittedPass);
          if (verified !== null) {
            const session = await deps.issueSession(verified);
            user = verified;
            const secure = deps.secureCookie ? '; Secure' : '';
            res.setHeader(
              'set-cookie',
              `${sessionCookieName}=${session.token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${String(deps.sessionTtlSeconds)}${secure}`,
            );
            await deps.audit(verified.tenantId, verified.username, 'mcp-oauth-login', 'session issued');
          }
        } catch {
          user = null;
        }
        if (user === null) {
          log.warn('mcp oauth inline sign-in failed', { client: clientId });
        }
      }
      const loginError = user === null && req.method === 'POST' && submittedUser !== '';
      const loginNeeded = user === null;

      const repost = (fields: Record<string, string | null | undefined>): string =>
        `${iss}/oauth/authorize${qs({
          client_id: clientId,
          redirect_uri: redirectUri,
          response_type: 'code',
          code_challenge: codeChallenge,
          code_challenge_method: 'S256',
          state,
          resource,
          scope,
          ...fields,
        })}`;

      if (loginNeeded) {
        // Login page (inline form posting BACK to this endpoint — the flow
        // completes inside the connector popup; CSP-strict, no external
        // resources, generic error so nothing leaks).
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(`<!doctype html><html><head><meta charset="utf-8"><title>Sign in — MCP connector</title></head>
<body style="font-family:system-ui;max-width:32rem;margin:4rem auto">
<h1>Sign in to connect an MCP client</h1>
${loginError ? '<p style="color:#b00">Invalid username or password.</p>' : ''}
<form method="post" action="/oauth/authorize">
<input type="hidden" name="client_id" value="${escapeHtml(clientId)}">
<input type="hidden" name="redirect_uri" value="${escapeHtml(redirectUri)}">
<input type="hidden" name="response_type" value="code">
<input type="hidden" name="code_challenge" value="${escapeHtml(codeChallenge)}">
<input type="hidden" name="code_challenge_method" value="S256">
${state.length > 0 ? `<input type="hidden" name="state" value="${escapeHtml(state)}">` : ''}
${resource !== null ? `<input type="hidden" name="resource" value="${escapeHtml(resource)}">` : ''}
<input type="hidden" name="scope" value="${escapeHtml(scope)}">
<input name="username" placeholder="Username" autocomplete="username" style="width:100%;padding:.5rem;margin:.25rem 0">
<input name="password" type="password" placeholder="Password" autocomplete="current-password" style="width:100%;padding:.5rem;margin:.25rem 0">
<button type="submit" style="padding:.5rem 1rem">Sign in</button>
</form></body></html>`);
        return true;
      }

      // Logged in: consent (GET shows it; POST with consent=yes issues the code).
      // (loginNeeded above returned early for every not-logged-in path, so a
      // non-null user is guaranteed here — the assertion is a type refinement.)
      if (user === null) {
        oauthError(res, 401, 'login_required', 'Sign in is required to authorize this client.');
        return true;
      }
      const signedIn = user;
      const consentGiven = fieldString(params, 'consent');
      if (req.method === 'GET' || consentGiven !== 'yes') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(`<!doctype html><html><head><meta charset="utf-8"><title>Authorize MCP client</title></head>
<body style="font-family:system-ui;max-width:32rem;margin:4rem auto">
<h1>Authorize ${escapeHtml(client.clientId)}</h1>
<p>Signed in as <strong>${escapeHtml(signedIn.username)}</strong>.</p>
<p>This MCP client will be able to run the LinkedIn MCP server tools under your account (${escapeHtml(signedIn.tenantId)}) with scope <code>${escapeHtml(scope)}</code>.</p>
<form method="post" action="${escapeHtml(repost({}))}">
<input type="hidden" name="client_id" value="${escapeHtml(clientId)}">
<input type="hidden" name="redirect_uri" value="${escapeHtml(redirectUri)}">
<input type="hidden" name="response_type" value="code">
<input type="hidden" name="code_challenge" value="${escapeHtml(codeChallenge)}">
<input type="hidden" name="code_challenge_method" value="S256">
<input type="hidden" name="state" value="${escapeHtml(state)}">
<input type="hidden" name="scope" value="${escapeHtml(scope)}">
${resource !== null ? `<input type="hidden" name="resource" value="${escapeHtml(resource)}">` : ''}
<button name="consent" value="yes" style="padding:.5rem 1rem">Authorize</button>
<button name="consent" value="no" formaction="${escapeHtml(repost({}))}" style="padding:.5rem 1rem">Deny</button>
</form></body></html>`);
        return true;
      }

      // Consent given: issue the one-time code and redirect with iss (RFC 9207).
      const code = await deps.store.issueCode({
        clientId,
        tenantId: signedIn.tenantId,
        userId: signedIn.id,
        redirectUri,
        scope,
        resource,
        codeChallenge,
        codeChallengeMethod: 'S256',
        ttlMs: deps.codeTtlMs,
      });
      await deps.audit(signedIn.tenantId, signedIn.username, 'mcp-oauth-consent', `client:${clientId}`);
      const target = new URL(redirectUri);
      target.searchParams.set('code', code);
      target.searchParams.set('iss', iss); // RFC 9207
      if (state.length > 0) target.searchParams.set('state', state);
      res.writeHead(302, { location: target.toString(), 'cache-control': 'no-store' });
      res.end();
      log.info('mcp oauth code issued', { client: clientId, tenant: signedIn.tenantId });
      return true;
    }

    // --- Token endpoint: authorization_code (PKCE) + refresh_token grants ---
    if (path === '/oauth/token' && req.method === 'POST') {
      const fields = await readBody(req);
      const grantType = fieldString(fields, 'grant_type');
      const clientId = fieldString(fields, 'client_id');
      const clientSecret = fieldString(fields, 'client_secret') || undefined;
      if (clientId === '') {
        oauthError(res, 400, 'invalid_request', 'client_id is required.');
        return true;
      }
      const client = await deps.store.findClient(clientId);
      if (client === null) {
        oauthError(res, 401, 'invalid_client', 'Unknown client.');
        return true;
      }
      // Confidential clients authenticate; DCR-registered clients carry a
      // secret and MUST present it (public 'none' clients are DCR clients
      // without a stored secret — not produced by this AS).
      if (client.clientSecretHash === null || !deps.store.verifyClientSecret(client.clientSecretHash, clientSecret)) {
        oauthError(res, 401, 'invalid_client', 'Client authentication failed.');
        return true;
      }
      if (!client.grantTypes.includes(grantType)) {
        oauthError(res, 400, 'unsupported_grant_type', 'This client is not registered for the requested grant type.');
        return true;
      }

      if (grantType === 'authorization_code') {
        const code = fieldString(fields, 'code');
        const redirectUri = fieldString(fields, 'redirect_uri');
        const codeVerifier = fieldString(fields, 'code_verifier');
        if (code === '' || redirectUri === '' || codeVerifier === '') {
          oauthError(res, 400, 'invalid_request', 'code, redirect_uri and code_verifier are required.');
          return true;
        }
        if (!CODE_VERIFIER_RE.test(codeVerifier)) {
          oauthError(res, 400, 'invalid_request', 'Malformed code_verifier.');
          return true;
        }
        // Consume the one-time code and persist BOTH tokens atomically. A
        // wrong redirect/PKCE attempt still commits code consumption; a DB
        // failure during either token insert rolls the whole grant back so
        // the client never receives a partial token pair.
        const exchange = await deps.store.withTransaction(async (txStore) => {
          const consumed = await txStore.consumeCode(code, clientId);
          if (consumed.redirectUri !== redirectUri) {
            return { ok: false as const, error: 'redirect_uri does not match the authorization request.' };
          }
          // PKCE S256: base64url(sha256(verifier)) == stored challenge.
          const computed = createHash('sha256').update(codeVerifier).digest('base64url');
          if (computed !== consumed.codeChallenge) {
            return { ok: false as const, error: 'PKCE verification failed.' };
          }
          const familyId = randomBytes(16).toString('hex');
          const access = await txStore.issueToken({
            kind: 'access',
            tenantId: consumed.tenantId,
            userId: consumed.userId,
            clientId,
            scope: consumed.scope,
            ttlMs: deps.accessTtlMs,
            familyId,
          });
          const refresh = await txStore.issueToken({
            kind: 'refresh',
            tenantId: consumed.tenantId,
            userId: consumed.userId,
            clientId,
            scope: consumed.scope,
            // Refresh lives as long as the user's sessions do.
            ttlMs: 30 * 86_400_000,
            familyId,
          });
          return { ok: true as const, consumed, access, refresh };
        });
        if (!exchange.ok) {
          oauthError(res, 400, 'invalid_grant', exchange.error);
          return true;
        }
        json(res, 200, {
          access_token: exchange.access.token,
          token_type: 'Bearer',
          expires_in: Math.floor(deps.accessTtlMs / 1000),
          refresh_token: exchange.refresh.token,
          scope: exchange.consumed.scope,
        });
        log.info('mcp oauth tokens issued', { client: clientId, tenant: exchange.consumed.tenantId });
        return true;
      }

      if (grantType === 'refresh_token') {
        const refreshToken = fieldString(fields, 'refresh_token');
        if (refreshToken === '') {
          oauthError(res, 400, 'invalid_request', 'refresh_token is required.');
          return true;
        }
        const tokens = await deps.store.withTransaction(async (txStore) => {
          const family = await txStore.rotateRefreshToken(refreshToken, clientId);
          if (!family.ok) return { ok: false as const };

          const access = await txStore.issueToken({
            kind: 'access',
            tenantId: family.tenantId,
            userId: family.userId,
            clientId,
            scope: family.scope,
            ttlMs: deps.accessTtlMs,
            familyId: family.familyId,
          });
          const nextRefresh = await txStore.issueToken({
            kind: 'refresh',
            tenantId: family.tenantId,
            userId: family.userId,
            clientId,
            scope: family.scope,
            ttlMs: 30 * 86_400_000,
            familyId: family.familyId,
          });
          return { ok: true as const, family, access, nextRefresh };
        });

        // Reuse revocation has committed before the OAuth error is returned.
        if (!tokens.ok) {
          throw new McpOAuthError(
            'invalid-grant',
            'Refresh token reuse detected; grant family revoked.',
          );
        }

        json(res, 200, {
          access_token: tokens.access.token,
          token_type: 'Bearer',
          expires_in: Math.floor(deps.accessTtlMs / 1000),
          refresh_token: tokens.nextRefresh.token,
          scope: tokens.family.scope,
        });
        log.info('mcp oauth refresh rotated', { client: clientId, tenant: tokens.family.tenantId });
        return true;
      }

      oauthError(res, 400, 'unsupported_grant_type', 'grant_type must be authorization_code or refresh_token.');
      return true;
    }

    // --- Revocation (RFC 7009): authenticate client; unknown tokens are a no-op ---
    if (path === '/oauth/revoke' && req.method === 'POST') {
      const fields = await readBody(req);
      const token = fieldString(fields, 'token');
      const clientId = fieldString(fields, 'client_id');
      const clientSecret = fieldString(fields, 'client_secret');

      if (clientId === '') {
        oauthError(res, 400, 'invalid_request', 'client_id is required.');
        return true;
      }

      const client = await deps.store.findClient(clientId);
      if (
        client === null
        || (client.clientSecretHash !== null
          && !deps.store.verifyClientSecret(client.clientSecretHash, clientSecret))
      ) {
        oauthError(res, 401, 'invalid_client', 'Client authentication failed.');
        return true;
      }

      if (token !== '') {
        await deps.store.revokeToken(token, clientId);
      }

      json(res, 200, {});
      return true;
    }

    oauthError(res, 405, 'method_not_allowed', 'Unsupported method for this endpoint.');
    return true;
  } catch (err) {
    if (err instanceof McpOAuthError) {
      const status = err.kind === 'server' ? 500 : 400;
      oauthError(res, status, err.kind, err.message);
      return true;
    }
    log.error('mcp oauth route failed', { error: err instanceof Error ? err.message : String(err) });
    oauthError(res, 500, 'server_error', 'internal');
    return true;
  }
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => {
    switch (c) {
      case '&': return '&amp;';
      case '<': return '&lt;';
      case '>': return '&gt;';
      case '"': return '&quot;';
      default: return '&#39;';
    }
  });
}

/**
 * WWW-Authenticate header for /mcp 401s: points the connector at RFC 9728
 * discovery so it can find the AS (resource = the issuer's /mcp URL).
 */
export function wwwAuthenticateForResource(issuer: string): string {
  const iss = issuer.replace(/\/+$/, '');
  return `Bearer resource_metadata="${iss}/.well-known/oauth-protected-resource"`;
}
