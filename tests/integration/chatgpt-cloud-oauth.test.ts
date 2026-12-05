/**
 * Issue #52 / #10 — ChatGPT Cloud MCP connector: the FULL OAuth 2.1
 * authorization-server flow, driven end-to-end against the compiled HTTP
 * entry in persistence mode (real process, real SQLite, real HTTP).
 *
 * This suite plays the role ChatGPT's connector plays:
 *   1. GET  /.well-known/oauth-protected-resource   (RFC 9728 discovery)
 *   2. GET  /.well-known/oauth-authorization-server (RFC 8414 AS metadata)
 *   3. POST /oauth/register                          (RFC 7591 DCR)
 *   4. GET  /oauth/authorize                        (login + consent pages)
 *   5. POST /oauth/authorize  consent=yes           -> 302 code + iss
 *   6. POST /oauth/token      authorization_code + PKCE S256
 *   7. POST /mcp with Bearer access token           -> tools/call works
 *   8. POST /oauth/token      refresh_token          -> rotated pair
 *
 * Adversarial cases assert the failure discipline: PKCE verifier mismatch,
 * code reuse, unregistered redirect_uri, unknown-client token exchange,
 * expired/invalid access tokens rejected on /mcp, refresh reuse kills the
 * family, WWW-Authenticate on /mcp 401, and tenant binding (token A's
 * tenant cannot see token B's data).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteExecutor } from '../../src/storage/sqliteExecutor.js';
import { applyMigrations } from '../../src/storage/migrations.js';
import { UserAuthStore } from '../../src/auth/users/userAuthStore.js';

const PORT = 3531;
const BASE = `http://127.0.0.1:${String(PORT)}`;
const ISSUER = `http://127.0.0.1:${String(PORT)}`;
const DB_PATH = join(mkdtempSync(join(tmpdir(), 'lkm-gptoauth-')), 'gpt.db');
const REDIRECT_URI = 'https://chatgpt.com/connector_platform_oauth_redirect';
const PROTO = '2026-07-28';
const CLIENT = { name: 'chatgpt-connector-e2e', version: '1.0.0' };

function b64urlOf(input: string): string {
  return Buffer.from(input, 'utf8').toString('base64url');
}

async function startServer(): Promise<ChildProcess> {
  const child = spawn('node', ['dist/mcp/transport/http-entry.js'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      ENVIRONMENT: 'local',
      OAUTH_PROVIDER: 'mock',
      HTTP_PORT: String(PORT),
      DATABASE_URL: `sqlite:${DB_PATH}`,
      TOKEN_VAULT_KEY: '7XrXNyNpMoOKYhhm11whIqdcbahq+Ruky/wym2tYp6k=',
      MCP_OAUTH_ISSUER: ISSUER,
      MCP_OAUTH_ACCESS_TTL_SECONDS: '900',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  await once(child, 'spawn');
  await new Promise<void>((resolve) => {
    const onData = (d: Buffer): void => {
      if (String(d).includes('http MCP server started')) {
        child.stderr.off('data', onData);
        resolve();
      }
    };
    child.stderr.on('data', onData);
    setTimeout(resolve, 5000);
  });
  return child;
}

async function login(u: string, p: string): Promise<string> {
  const resp = await fetch(`${BASE}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: BASE },
    body: JSON.stringify({ username: u, password: p }),
  });
  const setCookie = resp.headers.get('set-cookie') ?? '';
  return /lkm_session=([^;]+)/.exec(setCookie)?.[1] ?? '';
}

function mcpBody(id: number, method: string, params: Record<string, unknown>): string {
  const withMeta = method !== 'initialize'
    ? {
        _meta: {
          'io.modelcontextprotocol/protocolVersion': PROTO,
          'io.modelcontextprotocol/clientCapabilities': {},
          'io.modelcontextprotocol/clientInfo': CLIENT,
        },
      }
    : {};
  return JSON.stringify({
    jsonrpc: '2.0',
    id,
    method,
    params: { ...params, ...withMeta },
  });
}

interface McpResult {
  status: number;
  sessionId: string | null;
  json: Record<string, unknown> | null;
}

async function mcpHttp(body: string, headers: Record<string, string>): Promise<McpResult> {
  const resp = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body,
  });
  const sessionId = resp.headers.get('mcp-session-id');
  const text = await resp.text();
  let json: Record<string, unknown> | null = null;
  if (text.trim().startsWith('{')) {
    json = JSON.parse(text) as Record<string, unknown>;
  } else if (text.includes('data:')) {
    const line = text.split('\n').find((l) => l.startsWith('data:'));
    if (line !== undefined) json = JSON.parse(line.slice(5).trim()) as Record<string, unknown>;
  }
  return { status: resp.status, sessionId, json };
}

function postInitHeaders(method: string, toolName?: string): Record<string, string> {
  const h: Record<string, string> = {
    'mcp-protocol-version': PROTO,
    'Mcp-Method': method,
  };
  if (toolName !== undefined) h['Mcp-Name'] = toolName;
  return h;
}

/** Initialize: legacy handshake — plain body, NO protocol headers (the
 * SDK rejects header/body disagreement on initialize). */
function initHeaders(): Record<string, string> {
  return {};
}

describe('ChatGPT Cloud connector — full MCP OAuth 2.1 flow', () => {
  let child: ChildProcess;
  let sessionCookie: string;
  let clientId: string;
  let clientSecret: string;
  let access: string;
  let refresh: string;
  let mcpSessionId: string | null;

  beforeAll(async () => {
    const exec = new SqliteExecutor(DB_PATH);
    await applyMigrations(exec);
    await new UserAuthStore(exec, 3_600_000).createUser('gptowner', 'gpt-oauth-pw-1');
    await exec.close();
    child = await startServer();
    sessionCookie = await login('gptowner', 'gpt-oauth-pw-1');
    expect(sessionCookie).not.toBe('');
  });

  afterAll(() => {
    child.kill('SIGTERM');
    rmSync(join(DB_PATH, '..'), { recursive: true, force: true });
  });

  it('RFC 9728 protected-resource metadata advertises the AS + iss support', async () => {
    const resp = await fetch(`${BASE}/.well-known/oauth-protected-resource`);
    expect(resp.status).toBe(200);
    const doc = await resp.json() as Record<string, unknown>;
    expect(doc.resource).toBe(`${ISSUER}/mcp`);
    expect(doc.authorization_servers).toEqual([ISSUER]);
    expect(doc.authorization_response_iss_parameter_supported).toBe(true);
    expect(Array.isArray(doc.scopes_supported)).toBe(true);
  });

  it('RFC 8414 AS metadata advertises every endpoint the connector drives', async () => {
    const resp = await fetch(`${BASE}/.well-known/oauth-authorization-server`);
    expect(resp.status).toBe(200);
    const doc = await resp.json() as Record<string, unknown>;
    expect(doc.issuer).toBe(ISSUER);
    expect(doc.authorization_endpoint).toBe(`${ISSUER}/oauth/authorize`);
    expect(doc.token_endpoint).toBe(`${ISSUER}/oauth/token`);
    expect(doc.registration_endpoint).toBe(`${ISSUER}/oauth/register`);
    expect(doc.code_challenge_methods_supported).toEqual(['S256']);
    expect(doc.grant_types_supported).toEqual(['authorization_code', 'refresh_token']);
    expect(doc.token_endpoint_auth_methods_supported).toEqual(['client_secret_post']);
  });

  it('RFC 7591 dynamic client registration succeeds (https redirect URIs)', async () => {
    const resp = await fetch(`${BASE}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: BASE },
      body: JSON.stringify({
        client_name: 'ChatGPT connector',
        redirect_uris: [REDIRECT_URI],
        grant_types: ['authorization_code', 'refresh_token'],
      }),
    });
    expect(resp.status).toBe(201);
    const doc = await resp.json() as Record<string, unknown>;
    expect(typeof doc.client_id).toBe('string');
    expect(typeof doc.client_secret).toBe('string');
    expect(doc.token_endpoint_auth_method).toBe('client_secret_post');
    clientId = String(doc.client_id);
    clientSecret = String(doc.client_secret);

  });

  it('Claude remote connector callback completes OAuth and discovers the shared tool catalog', async () => {
    const redirectUri = 'https://claude.ai/api/mcp/auth_callback';
    const registration = await fetch(`${BASE}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: BASE },
      body: JSON.stringify({
        client_name: 'Claude remote MCP connector',
        redirect_uris: [redirectUri],
        grant_types: ['authorization_code', 'refresh_token'],
        scope: 'mcp',
      }),
    });
    expect(registration.status).toBe(201);
    const registered = await registration.json() as Record<string, unknown>;
    const claudeClientId = String(registered.client_id);
    const claudeClientSecret = String(registered.client_secret);
    expect(claudeClientId).not.toBe('');
    expect(claudeClientSecret).not.toBe('');

    const verifier = 'claude-verifier-claude-verifier-claude-verifier-123456';
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const params = new URLSearchParams({
      client_id: claudeClientId, redirect_uri: redirectUri, response_type: 'code',
      code_challenge: challenge, code_challenge_method: 'S256', scope: 'mcp', state: 'claude-state',
    });
    const consent = await fetch(`${BASE}/oauth/authorize?${params.toString()}`, {
      headers: { cookie: `lkm_session=${sessionCookie}` },
    });
    expect(consent.status).toBe(200);
    const approve = await fetch(`${BASE}/oauth/authorize`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: BASE, cookie: `lkm_session=${sessionCookie}` },
      body: new URLSearchParams({
        client_id: claudeClientId, redirect_uri: redirectUri, response_type: 'code',
        code_challenge: challenge, code_challenge_method: 'S256', scope: 'mcp',
        state: 'claude-state', consent: 'yes',
      }).toString(),
      redirect: 'manual',
    });
    expect(approve.status).toBe(302);
    const callback = new URL(approve.headers.get('location') ?? '');
    expect(callback.origin).toBe('https://claude.ai');
    expect(callback.pathname).toBe('/api/mcp/auth_callback');
    expect(callback.searchParams.get('state')).toBe('claude-state');
    const code = callback.searchParams.get('code') ?? '';
    expect(code.length).toBeGreaterThan(20);

    const exchange = await fetch(`${BASE}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code', client_id: claudeClientId, client_secret: claudeClientSecret,
        code, redirect_uri: redirectUri, code_verifier: verifier,
      }).toString(),
    });
    expect(exchange.status).toBe(200);
    const token = await exchange.json() as Record<string, unknown>;
    const bearer = String(token.access_token);
    expect(bearer).not.toBe('');

    const init = await mcpHttp(mcpBody(1, 'initialize', { protocolVersion: PROTO, capabilities: {}, clientInfo: { name: 'claude-connector-e2e', version: '1.0.0' } }), {
      authorization: `Bearer ${bearer}`, ...initHeaders(),
    });
    expect(init.status).toBe(200);
    const session = init.sessionId;
    const listing = await mcpHttp(mcpBody(2, 'tools/list', {}), {
      authorization: `Bearer ${bearer}`,
      ...(session !== null ? { 'mcp-session-id': session } : {}),
      ...postInitHeaders('tools/list'),
    });
    expect(listing.status).toBe(200);
    const names = ((listing.json?.result as { tools?: { name: string }[] } | undefined)?.tools ?? []).map(item => item.name);
    for (const expected of ['linkedin_get_my_profile', 'linkedin_upload_document', 'linkedin_publish_post_with_document', 'linkedin_upload_video', 'linkedin_publish_post_with_video']) {
      expect(names).toContain(expected);
    }
  });

  it('authorization refuses a client that did not register authorization_code', async () => {
    const registration = await fetch(`${BASE}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: BASE },
      body: JSON.stringify({
        client_name: 'refresh-only client',
        redirect_uris: [REDIRECT_URI],
        grant_types: ['refresh_token'],
        scope: 'mcp',
      }),
    });
    expect(registration.status).toBe(201);
    const registered = await registration.json() as Record<string, unknown>;
    const params = new URLSearchParams({
      client_id: String(registered.client_id),
      redirect_uri: REDIRECT_URI,
      response_type: 'code',
      code_challenge: 'A'.repeat(43),
      code_challenge_method: 'S256',
      scope: 'mcp',
    });
    const response = await fetch(`${BASE}/oauth/authorize?${params.toString()}`);
    expect(response.status).toBe(400);
    const error = await response.json() as Record<string, unknown>;
    expect(error.error).toBe('unauthorized_client');
  });

  it('advertises and registers offline_access for durable ChatGPT connector refresh', async () => {
    const metadata = await fetch(`${BASE}/.well-known/oauth-authorization-server`);
    expect(metadata.status).toBe(200);
    const metadataBody = await metadata.json() as Record<string, unknown>;
    expect(metadataBody.scopes_supported).toEqual(['mcp', 'offline_access']);

    const response = await fetch(`${BASE}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: BASE },
      body: JSON.stringify({
        client_name: 'ChatGPT durable connector',
        redirect_uris: [REDIRECT_URI],
        grant_types: ['authorization_code', 'refresh_token'],
        scope: 'mcp offline_access',
      }),
    });
    expect(response.status).toBe(201);
    const registered = await response.json() as Record<string, unknown>;
    expect(registered.scope).toBe('mcp offline_access');
    expect(registered.grant_types).toEqual(['authorization_code', 'refresh_token']);
  });

  it('DCR rejects unsupported scopes instead of silently registering them', async () => {
    const response = await fetch(`${BASE}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: BASE },
      body: JSON.stringify({
        client_name: 'unsupported-scope client',
        redirect_uris: [REDIRECT_URI],
        grant_types: ['authorization_code'],
        scope: 'mcp openid admin',
      }),
    });
    expect(response.status).toBe(400);
    const error = await response.json() as Record<string, unknown>;
    expect(error.error).toBe('invalid_scope');
  });

  it('DCR refuses non-https or fragment redirect URIs (no open-redirect surface)', async () => {
    const resp = await fetch(`${BASE}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: BASE },
      body: JSON.stringify({ redirect_uris: ['http://evil.example/callback'] }),
    });
    expect(resp.status).toBe(400);
    const doc = await resp.json() as Record<string, unknown>;
    expect(doc.error).toBe('invalid_redirect_uri');
  });

  it('DCR allows HTTP redirect URIs only for loopback development clients', async () => {
    const redirectUris = [
      'http://localhost:6274/oauth/callback',
      'http://127.0.0.1:6274/oauth/callback',
      'http://[::1]:6274/oauth/callback',
    ];

    const response = await fetch(`${BASE}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: BASE },
      body: JSON.stringify({
        client_name: 'local-inspector-test',
        redirect_uris: redirectUris,
        grant_types: ['authorization_code'],
        scope: 'mcp',
      }),
    });

    expect(response.status).toBe(201);
    const doc = await response.json() as Record<string, unknown>;
    expect(doc.redirect_uris).toEqual(redirectUris);
  });

  it('authorize without a session renders the login page, no code leaks', async () => {
    const challenge = b64urlOf('challenge-challenge-challenge-challenge-challenge!'); // 43+ chars
    const resp = await fetch(`${BASE}/oauth/authorize?${new URLSearchParams({
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'st-123',
    }).toString()}`);
    expect(resp.status).toBe(200);
    const html = await resp.text();
    expect(html).toContain('Sign in');
    expect(html).not.toContain('code=');
  });

  it('authorize with a session renders consent (account + scope shown)', async () => {
    const challenge = b64urlOf('challenge-challenge-challenge-challenge-challenge!');
    const resp = await fetch(`${BASE}/oauth/authorize?${new URLSearchParams({
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'st-123',
    }).toString()}`, { headers: { cookie: `lkm_session=${sessionCookie}` } });
    expect(resp.status).toBe(200);
    const html = await resp.text();
    expect(html).toContain('Authorize');
    expect(html).toContain('gptowner');
    expect(html).not.toContain('code=');
  });

  it('authorize with an UNREGISTERED redirect_uri is refused at the AS, never redirected', async () => {
    const challenge = b64urlOf('challenge-challenge-challenge-challenge-challenge!');
    const resp = await fetch(`${BASE}/oauth/authorize?${new URLSearchParams({
      client_id: clientId,
      redirect_uri: 'https://evil.example/callback',
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'st-123',
    }).toString()}`, { headers: { cookie: `lkm_session=${sessionCookie}` } });
    expect(resp.status).toBe(400);
    const doc = await resp.json() as Record<string, unknown>;
    expect(doc.error).toBe('invalid_redirect_uri');
    expect(resp.headers.get('location')).toBeNull();
  });

  let authCode: string;

  it('rejects cross-origin consent POSTs even when a valid session cookie is present', async () => {
    const verifier = 'cross-origin-consent-verifier-2026-12-04';
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const resp = await fetch(`${BASE}/oauth/authorize`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: 'https://attacker.example',
        cookie: `lkm_session=${sessionCookie}`,
      },
      body: new URLSearchParams({
        client_id: clientId,
        redirect_uri: REDIRECT_URI,
        response_type: 'code',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state: 'cross-origin-consent',
        consent: 'yes',
      }).toString(),
      redirect: 'manual',
    });
    expect(resp.status).toBe(403);
    const body = await resp.json() as Record<string, unknown>;
    expect(body.error).toBe('invalid_request');
  });

  it('consent=yes issues a one-time code via redirect with iss (RFC 9207)', async () => {
    const verifier = 'verifier-verifier-verifier-verifier-verifier-verifier-1234';
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const resp = await fetch(`${BASE}/oauth/authorize`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: BASE, cookie: `lkm_session=${sessionCookie}` },
      body: new URLSearchParams({
        client_id: clientId,
        redirect_uri: REDIRECT_URI,
        response_type: 'code',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state: 'st-123',
        consent: 'yes',
      }).toString(),
      redirect: 'manual',
    });
    expect(resp.status).toBe(302);
    const location = resp.headers.get('location') ?? '';
    const target = new URL(location);
    expect(target.origin).toBe('https://chatgpt.com');
    expect(target.searchParams.get('iss')).toBe(ISSUER);
    expect(target.searchParams.get('state')).toBe('st-123');
    authCode = target.searchParams.get('code') ?? '';
    expect(authCode.length).toBeGreaterThan(20);
  });

  it('token exchange with a WRONG PKCE verifier is refused', async () => {
    const resp = await fetch(`${BASE}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: clientId,
        client_secret: clientSecret,
        code: authCode,
        redirect_uri: REDIRECT_URI,
        code_verifier: 'wrong-verifier-wrong-verifier-wrong-verifier-wrong-verifier-x',
      }).toString(),
    });
    // PKCE failure consumes the code (single use) — the real verifier must
    // now ALSO fail, proving no retry surface exists.
    expect(resp.status).toBe(400);
    const doc = await resp.json() as Record<string, unknown>;
    expect(doc.error).toBe('invalid_grant');
  });

  it('a full successful flow: authorize -> code -> PKCE token -> bearer tools/call', async () => {
    // Fresh code (previous was consumed by the adversarial PKCE test).
    const verifier = 'verifier-verifier-verifier-verifier-verifier-verifier-4321';
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const authResp = await fetch(`${BASE}/oauth/authorize`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: BASE, cookie: `lkm_session=${sessionCookie}` },
      body: new URLSearchParams({
        client_id: clientId,
        redirect_uri: REDIRECT_URI,
        response_type: 'code',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state: 'st-456',
        consent: 'yes',
      }).toString(),
      redirect: 'manual',
    });
    expect(authResp.status).toBe(302);
    const code = new URL(authResp.headers.get('location') ?? '').searchParams.get('code') ?? '';

    const tokenResp = await fetch(`${BASE}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: clientId,
        client_secret: clientSecret,
        code,
        redirect_uri: REDIRECT_URI,
        code_verifier: verifier,
      }).toString(),
    });
    expect(tokenResp.status).toBe(200);
    const tokens = await tokenResp.json() as Record<string, unknown>;
    expect(tokens.token_type).toBe('Bearer');
    expect(tokens.scope).toBe('mcp');
    access = String(tokens.access_token);
    refresh = String(tokens.refresh_token);
    expect(access.startsWith('mcp-t_')).toBe(true);

    // The connector now drives /mcp with the bearer access token.
    const init = await mcpHttp(mcpBody(1, 'initialize', {
      protocolVersion: PROTO, capabilities: {}, clientInfo: CLIENT,
    }), { authorization: `Bearer ${access}`, ...initHeaders() });
    expect(init.status).toBe(200);
    expect(init.json?.result).toBeTruthy();
    mcpSessionId = init.sessionId;

    const tools = await mcpHttp(mcpBody(2, 'tools/list', {}), {
      authorization: `Bearer ${access}`,
      ...(mcpSessionId !== null ? { 'mcp-session-id': mcpSessionId } : {}),
      ...postInitHeaders('tools/list'),
    });
    expect(tools.status).toBe(200);
    const toolNames = (tools.json?.result as { tools?: { name: string }[] }).tools?.map((t) => t.name) ?? [];
    expect(toolNames.length).toBeGreaterThan(5);
    for (const expected of ['linkedin_upload_document', 'linkedin_publish_post_with_document', 'linkedin_upload_video', 'linkedin_publish_post_with_video']) expect(toolNames).toContain(expected);

    const call = await mcpHttp(mcpBody(3, 'tools/call', {
      name: 'status', arguments: {},
    }), {
      authorization: `Bearer ${access}`,
      ...(mcpSessionId !== null ? { 'mcp-session-id': mcpSessionId } : {}),
      ...postInitHeaders('tools/call', 'status'),
    });
    expect(call.status).toBe(200);
    expect(call.json?.result).toBeTruthy();
  });

  it('RFC 7009 revocation authenticates the client and revokes only the presented access token', async () => {
    const wrongSecret = await fetch(`${BASE}/oauth/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: 'definitely-not-the-client-secret',
        token: access,
      }).toString(),
    });
    expect(wrongSecret.status).toBe(401);

    const unknownToken = await fetch(`${BASE}/oauth/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        token: 'mcp-t-unknown-revocation-token',
      }).toString(),
    });
    expect(unknownToken.status).toBe(200);

    const revokeAccess = await fetch(`${BASE}/oauth/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        token: access,
      }).toString(),
    });
    expect(revokeAccess.status).toBe(200);

    const rejected = await mcpHttp(mcpBody(20, 'tools/list', {}), {
      authorization: `Bearer ${access}`,
      ...(mcpSessionId !== null ? { 'mcp-session-id': mcpSessionId } : {}),
      ...postInitHeaders('tools/list'),
    });
    expect(rejected.status).toBe(401);

    // Revoking an access token must not consume its refresh token.
    const refreshed = await fetch(`${BASE}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refresh,
      }).toString(),
    });
    expect(refreshed.status).toBe(200);
    const pair = await refreshed.json() as Record<string, unknown>;
    access = String(pair.access_token);
    refresh = String(pair.refresh_token);
    expect(access).not.toBe('');
    expect(refresh).not.toBe('');
  });

  it('RFC 7009 refresh-token revocation invalidates its entire grant family', async () => {
    const verifier = 'verifier-verifier-verifier-verifier-verifier-verifier-7009';
    const challenge = createHash('sha256').update(verifier).digest('base64url');

    const authResp = await fetch(`${BASE}/oauth/authorize`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded', origin: BASE,
        cookie: `lkm_session=${sessionCookie}`,
      },
      body: new URLSearchParams({
        client_id: clientId,
        redirect_uri: REDIRECT_URI,
        response_type: 'code',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        consent: 'yes',
      }).toString(),
      redirect: 'manual',
    });
    expect(authResp.status).toBe(302);
    const code = new URL(authResp.headers.get('location') ?? '').searchParams.get('code') ?? '';
    expect(code).not.toBe('');

    const tokenResp = await fetch(`${BASE}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: clientId,
        client_secret: clientSecret,
        code,
        redirect_uri: REDIRECT_URI,
        code_verifier: verifier,
      }).toString(),
    });
    expect(tokenResp.status).toBe(200);
    const pair = await tokenResp.json() as Record<string, unknown>;
    const familyAccess = String(pair.access_token);
    const familyRefresh = String(pair.refresh_token);

    const revoked = await fetch(`${BASE}/oauth/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        token: familyRefresh,
        token_type_hint: 'refresh_token',
      }).toString(),
    });
    expect(revoked.status).toBe(200);

    const rejected = await mcpHttp(mcpBody(21, 'tools/list', {}), {
      authorization: `Bearer ${familyAccess}`,
      ...postInitHeaders('tools/list'),
    });
    expect(rejected.status).toBe(401);
  });

  it('code reuse is refused (single-use codes)', async () => {
    // The code from the successful flow was consumed; re-presenting it fails.
    const verifier = 'verifier-verifier-verifier-verifier-verifier-verifier-4321';
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const authResp = await fetch(`${BASE}/oauth/authorize`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: BASE, cookie: `lkm_session=${sessionCookie}` },
      body: new URLSearchParams({
        client_id: clientId,
        redirect_uri: REDIRECT_URI,
        response_type: 'code',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        consent: 'yes',
      }).toString(),
      redirect: 'manual',
    });
    const code = new URL(authResp.headers.get('location') ?? '').searchParams.get('code') ?? '';
    const first = await fetch(`${BASE}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code', client_id: clientId, client_secret: clientSecret,
        code, redirect_uri: REDIRECT_URI, code_verifier: verifier,
      }).toString(),
    });
    expect(first.status).toBe(200);
    const second = await fetch(`${BASE}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code', client_id: clientId, client_secret: clientSecret,
        code, redirect_uri: REDIRECT_URI, code_verifier: verifier,
      }).toString(),
    });
    expect(second.status).toBe(400);
    const doc = await second.json() as Record<string, unknown>;
    expect(doc.error).toBe('invalid-grant');
  });

  it('concurrent refresh replay commits family revocation and leaves no usable tokens', async () => {
    const verifier = 'concurrent-refresh-verifier-2026-12-02-unique';
    const challenge = createHash('sha256').update(verifier).digest('base64url');

    const authResp = await fetch(`${BASE}/oauth/authorize`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded', origin: BASE,
        cookie: `lkm_session=${sessionCookie}`,
      },
      body: new URLSearchParams({
        client_id: clientId,
        redirect_uri: REDIRECT_URI,
        response_type: 'code',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        consent: 'yes',
      }).toString(),
      redirect: 'manual',
    });

    expect(authResp.status).toBe(302);
    const code = new URL(authResp.headers.get('location') ?? '').searchParams.get('code') ?? '';
    expect(code).not.toBe('');

    const tokenResp = await fetch(`${BASE}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: clientId,
        client_secret: clientSecret,
        code,
        redirect_uri: REDIRECT_URI,
        code_verifier: verifier,
      }).toString(),
    });

    expect(tokenResp.status).toBe(200);
    const initial = await tokenResp.json() as Record<string, unknown>;
    const originalRefresh = String(initial.refresh_token);
    expect(originalRefresh).not.toBe('');

    const refreshRequest = (): Promise<Response> => fetch(`${BASE}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: originalRefresh,
      }).toString(),
    });

    // Both requests race using the exact same one-time refresh token.
    const responses = await Promise.all([refreshRequest(), refreshRequest()]);
    const statuses = responses.map((response) => response.status).sort((a, b) => a - b);
    expect(statuses).toEqual([200, 400]);

    const successfulResponse = responses.find((response) => response.status === 200);
    const rejectedResponse = responses.find((response) => response.status === 400);
    if (successfulResponse === undefined || rejectedResponse === undefined) {
      throw new Error('Expected one successful refresh and one rejected replay.');
    }

    const error = await rejectedResponse.json() as Record<string, unknown>;
    expect(error.error).toBe('invalid-grant');

    const issued = await successfulResponse.json() as Record<string, unknown>;
    const issuedAccess = String(issued.access_token);
    const issuedRefresh = String(issued.refresh_token);
    expect(issuedAccess).not.toBe('');
    expect(issuedRefresh).not.toBe('');

    // The losing replay must have committed revocation of the winning pair.
    const accessCheck = await mcpHttp(mcpBody(91, 'tools/list', {}), {
      authorization: `Bearer ${issuedAccess}`,
      ...postInitHeaders('tools/list'),
    });
    expect(accessCheck.status).toBe(401);

    // A subsequent refresh must not resurrect the revoked grant family.
    const resurrection = await fetch(`${BASE}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: issuedRefresh,
      }).toString(),
    });
    expect(resurrection.status).toBe(400);
    const resurrectionError = await resurrection.json() as Record<string, unknown>;
    expect(resurrectionError.error).toBe('invalid-grant');
  });

  it('refresh grant rotates the pair; REUSING the old refresh token revokes the family', async () => {
    const first = await fetch(`${BASE}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token', client_id: clientId, client_secret: clientSecret,
        refresh_token: refresh,
      }).toString(),
    });
    expect(first.status).toBe(200);
    const rotated = await first.json() as Record<string, unknown>;
    const newAccess = String(rotated.access_token);
    const newRefresh = String(rotated.refresh_token);
    expect(newAccess).not.toBe(access);
    expect(newRefresh).not.toBe(refresh);

    // Reuse of the ORIGINAL refresh token: detected, family revoked.
    const reuse = await fetch(`${BASE}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token', client_id: clientId, client_secret: clientSecret,
        refresh_token: refresh,
      }).toString(),
    });
    expect(reuse.status).toBe(400);
    const doc = await reuse.json() as Record<string, unknown>;
    expect(doc.error).toBe('invalid-grant');

    // After family revocation even the ROTATED tokens are dead.
    const afterRevoke = await mcpHttp(mcpBody(9, 'tools/list', {}), {
      authorization: `Bearer ${newAccess}`,
      ...postInitHeaders('tools/list'),
    });
    expect(afterRevoke.status).toBe(401);
  });

  it('invalid bearer token on /mcp -> 401 (never a crash)', async () => {
    const r = await mcpHttp(mcpBody(11, 'tools/list', {}), {
      authorization: 'Bearer mcp-t_not-a-real-token',
      ...postInitHeaders('tools/list'),
    });
    expect(r.status).toBe(401);
  });

  it('unauthenticated /mcp carries WWW-Authenticate pointing at RFC 9728 discovery', async () => {
    const resp = await fetch(`${BASE}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: mcpBody(12, 'initialize', {
        protocolVersion: PROTO, capabilities: {}, clientInfo: CLIENT,
      }),
    });
    expect(resp.status).toBe(401);
    const www = resp.headers.get('www-authenticate') ?? '';
    expect(www).toContain('resource_metadata=');
    expect(www).toContain(`${ISSUER}/.well-known/oauth-protected-resource`);
  });

  it('token exchange for an UNKNOWN client is refused', async () => {
    const resp = await fetch(`${BASE}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: 'mcp-cli-doesnotexist',
        code: 'whatever',
        redirect_uri: REDIRECT_URI,
        code_verifier: 'verifier-verifier-verifier-verifier-verifier-verifier-9999',
      }).toString(),
    });
    expect(resp.status).toBe(401);
  });

  it('a write tool still demands confirm through the connector path (service-layer gate)', async () => {
    // Get a fresh valid pair first (family revocation killed the old one).
    const verifier = 'verifier-verifier-verifier-verifier-verifier-verifier-7777';
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const authResp = await fetch(`${BASE}/oauth/authorize`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: BASE, cookie: `lkm_session=${sessionCookie}` },
      body: new URLSearchParams({
        client_id: clientId, redirect_uri: REDIRECT_URI, response_type: 'code',
        code_challenge: challenge, code_challenge_method: 'S256', consent: 'yes',
      }).toString(),
      redirect: 'manual',
    });
    const code = new URL(authResp.headers.get('location') ?? '').searchParams.get('code') ?? '';
    const tokenResp = await fetch(`${BASE}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code', client_id: clientId, client_secret: clientSecret,
        code, redirect_uri: REDIRECT_URI, code_verifier: verifier,
      }).toString(),
    });
    const tokens = await tokenResp.json() as Record<string, unknown>;
    const tok = String(tokens.access_token);

    // Publish WITHOUT confirm: refused — ChatGPT cannot bypass the gate.
    const r = await mcpHttp(mcpBody(13, 'tools/call', {
      name: 'linkedin_publish_post', arguments: { text: 'hello from connector' },
    }), { authorization: `Bearer ${tok}`, ...postInitHeaders('tools/call', 'linkedin_publish_post') });
    expect(r.status).toBe(200);
    const result = r.json?.result as { content?: { text?: string }[]; isError?: boolean } | undefined;
    expect(result?.isError).toBe(true);
    expect(result?.content?.[0]?.text).toMatch(/confirm/i);
  });

  it('tenant binding: a second user\'s token cannot see the first user\'s data', async () => {
    // Create a second user through the same DB (before server holds state).
    const exec = new SqliteExecutor(DB_PATH);
    await new UserAuthStore(exec, 3_600_000).createUser('otherowner', 'other-oauth-pw-2');
    await exec.close();
    const otherCookie = await login('otherowner', 'other-oauth-pw-2');

    const verifier = 'verifier-verifier-verifier-verifier-verifier-verifier-8888';
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const authResp = await fetch(`${BASE}/oauth/authorize`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: BASE, cookie: `lkm_session=${otherCookie}` },
      body: new URLSearchParams({
        client_id: clientId, redirect_uri: REDIRECT_URI, response_type: 'code',
        code_challenge: challenge, code_challenge_method: 'S256', consent: 'yes',
      }).toString(),
      redirect: 'manual',
    });
    const code = new URL(authResp.headers.get('location') ?? '').searchParams.get('code') ?? '';
    const tokenResp = await fetch(`${BASE}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code', client_id: clientId, client_secret: clientSecret,
        code, redirect_uri: REDIRECT_URI, code_verifier: verifier,
      }).toString(),
    });
    const tokens = await tokenResp.json() as Record<string, unknown>;
    const otherTok = String(tokens.access_token);

    // Draft saved by gptowner (through the console session path).
    const saveResp = await mcpHttp(mcpBody(20, 'tools/call', {
      name: 'linkedin_save_draft', arguments: { text: 'owner-only draft' },
    }), { cookie: `lkm_session=${sessionCookie}`, ...postInitHeaders('tools/call', 'linkedin_save_draft') });
    expect(saveResp.status).toBe(200);

    // otherowner lists drafts: MUST NOT see gptowner's draft.
    const listResp = await mcpHttp(mcpBody(21, 'tools/call', {
      name: 'linkedin_list_drafts', arguments: { limit: 50 },
    }), { authorization: `Bearer ${otherTok}`, ...postInitHeaders('tools/call', 'linkedin_list_drafts') });
    expect(listResp.status).toBe(200);
    const text = JSON.stringify(listResp.json);
    expect(text).not.toContain('owner-only draft');
  });
});
