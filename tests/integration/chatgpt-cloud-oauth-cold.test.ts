/**
 * Issue #52/#10 — ChatGPT Cloud connector: the COLD-BROWSER path.
 *
 * Execution 1's suite proved the OAuth flow for a user who already has a
 * console session cookie. A real ChatGPT connector popup is a FRESH
 * browser context: no cookie, and the login form must complete INSIDE the
 * /oauth/authorize round-trip (posting to /auth/login — a JSON API —
 * would strand the user; fixed by inline-credential handling).
 *
 * This suite drives exactly what the connector + user do:
 *   1. unauthenticated /mcp -> 401 + WWW-Authenticate (RFC 9728 discovery)
 *   2. GET the protected-resource document -> find the AS
 *   3. GET AS metadata -> endpoints
 *   4. POST /oauth/register (DCR)
 *   5. open /oauth/authorize in the cold browser -> login page
 *   6. submit credentials INLINE (no cookie in play at any point)
 *   7. consent -> 302 code + iss
 *   8. PKCE token exchange
 *   9. bearer initialize/tools/list/tools/call on /mcp
 *  10. adversarial: wrong inline credentials re-render the login page
 *      with a generic error and NEVER issue a code.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteExecutor } from '../../src/storage/sqliteExecutor.js';
import { applyMigrations } from '../../src/storage/migrations.js';
import { UserAuthStore } from '../../src/auth/users/userAuthStore.js';

const PORT = 3543;
const BASE = `http://127.0.0.1:${String(PORT)}`;
const ISSUER = BASE;
const DB_PATH = join(mkdtempSync(join(tmpdir(), 'lkm-gptcold-')), 'cold.db');
const REDIRECT_URI = 'https://chatgpt.com/connector_platform_oauth_redirect';
const PROTO = '2026-07-28';
const CLIENT = { name: 'chatgpt-connector-cold', version: '1.0.0' };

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
  const h: Record<string, string> = { 'mcp-protocol-version': PROTO, 'Mcp-Method': method };
  if (toolName !== undefined) h['Mcp-Name'] = toolName;
  return h;
}

describe('ChatGPT Cloud connector — cold browser (no console cookie anywhere)', () => {
  let child: ChildProcess | undefined;
  let clientId: string;
  let clientSecret: string;

  beforeAll(async () => {
    const exec = new SqliteExecutor(DB_PATH);
    await applyMigrations(exec);
    // The user exists in the credential store but NEVER logs into the
    // console: no session cookie exists for the whole suite.
    await new UserAuthStore(exec, 3_600_000).createUser('colduser', 'cold-password-1');
    await exec.close();
    child = await startServer();
  });

  afterAll(() => {
    child?.kill('SIGTERM');
    rmSync(join(DB_PATH, '..'), { recursive: true, force: true });
  });

  it('step 1-3: 401 discovery chain -> protected resource -> AS metadata', async () => {
    const probe = await fetch(`${BASE}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: mcpBody(1, 'initialize', {
        protocolVersion: PROTO, capabilities: {}, clientInfo: CLIENT,
      }),
    });
    expect(probe.status).toBe(401);
    const www = probe.headers.get('www-authenticate') ?? '';
    const metaUrl = /resource_metadata="([^"]+)"/.exec(www)?.[1] ?? '';
    expect(metaUrl).toBe(`${ISSUER}/.well-known/oauth-protected-resource`);

    const pr = await (await fetch(metaUrl)).json() as Record<string, unknown>;
    expect(pr.resource).toBe(`${ISSUER}/mcp`);
    const as = (pr.authorization_servers as string[])[0] ?? '';
    expect(as).toBe(ISSUER);

    const asDoc = await (await fetch(`${as}/.well-known/oauth-authorization-server`)).json() as Record<string, unknown>;
    expect(asDoc.issuer).toBe(as);
    expect(asDoc.registration_endpoint).toBe(`${as}/oauth/register`);
    expect(asDoc.authorization_endpoint).toBe(`${as}/oauth/authorize`);
    expect(asDoc.token_endpoint).toBe(`${as}/oauth/token`);
  });

  it('step 4: DCR registers the connector client', async () => {
    const resp = await fetch(`${BASE}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'ChatGPT connector (cold)',
        redirect_uris: [REDIRECT_URI],
        grant_types: ['authorization_code', 'refresh_token'],
      }),
    });
    expect(resp.status).toBe(201);
    const doc = await resp.json() as Record<string, unknown>;
    clientId = String(doc.client_id);
    clientSecret = String(doc.client_secret);
    expect(clientId.length).toBeGreaterThan(10);
  });

  it('step 5-6: cold authorize GET renders login; INLINE credentials lead to consent', async () => {
    const verifier = 'coldverifier-coldverifier-coldverifier-coldverifier-01';
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const authParams = {
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'cold-1',
    };

    // The popup arrives with NO cookie: the login page renders.
    const loginPage = await fetch(`${BASE}/oauth/authorize?${new URLSearchParams(authParams).toString()}`);
    expect(loginPage.status).toBe(200);
    const html = await loginPage.text();
    expect(html).toContain('Sign in');
    expect(html).toContain('action="/oauth/authorize"'); // posts back to the flow, not the JSON API
    expect(html).not.toContain('code=');

    // Submit credentials inline — still no cookie.
    const afterLogin = await fetch(`${BASE}/oauth/authorize`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: BASE },
      body: new URLSearchParams({ ...authParams, username: 'colduser', password: 'cold-password-1' }).toString(),
    });
    expect(afterLogin.status).toBe(200);
    const setCookie = afterLogin.headers.get('set-cookie');
    expect(setCookie).toContain('lkm_session=');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');
    const consentHtml = await afterLogin.text();
    expect(consentHtml).toContain('Authorize');
    expect(consentHtml).toContain('colduser');
    expect(consentHtml).not.toContain('code=');
  });

  it('step 7-9: consent -> code -> PKCE token -> bearer tools/call on /mcp', async () => {
    const verifier = 'coldverifier-coldverifier-coldverifier-coldverifier-02';
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const authParams = {
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'cold-2',
    };

    // Cold sign-in creates a session cookie; the browser sends it on consent.

    const afterLogin = await fetch(`${BASE}/oauth/authorize`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: BASE },
      body: new URLSearchParams({ ...authParams, username: 'colduser', password: 'cold-password-1' }).toString(),
    });
    const consentHtml = await afterLogin.text();
    expect(afterLogin.status).toBe(200);
    expect(consentHtml).toContain('Authorize');

    const setCookie = afterLogin.headers.get('set-cookie');
    expect(setCookie).toContain('lkm_session=');
    const cookie = setCookie?.split(';', 1)[0];
    if (cookie === undefined || cookie.length === 0) {
      throw new Error('OAuth login did not issue a session cookie');
    }

    const consent = await fetch(`${BASE}/oauth/authorize`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded', origin: BASE,
        cookie,
      },
      body: new URLSearchParams({
        ...authParams,
        consent: 'yes',
      }).toString(),
      redirect: 'manual',
    });
    expect(consent.status).toBe(302);
    const target = new URL(consent.headers.get('location') ?? '');
    expect(target.origin).toBe('https://chatgpt.com');
    expect(target.searchParams.get('iss')).toBe(ISSUER);
    expect(target.searchParams.get('state')).toBe('cold-2');
    const code = target.searchParams.get('code') ?? '';
    expect(code.length).toBeGreaterThan(20);

    const tokenResp = await fetch(`${BASE}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: BASE },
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
    const access = String(tokens.access_token);
    expect(access.startsWith('mcp-t_')).toBe(true);

    // The connector drives /mcp purely with the bearer token — the cold
    // user never touched the console and has no session anywhere.
    const init = await mcpHttp(mcpBody(10, 'initialize', {
      protocolVersion: PROTO, capabilities: {}, clientInfo: CLIENT,
    }), { authorization: `Bearer ${access}` });
    expect(init.status).toBe(200);
    expect(init.json?.result).toBeTruthy();
    const sid = init.sessionId;

    const tools = await mcpHttp(mcpBody(11, 'tools/list', {}), {
      authorization: `Bearer ${access}`,
      ...(sid !== null ? { 'mcp-session-id': sid } : {}),
      ...postInitHeaders('tools/list'),
    });
    expect(tools.status).toBe(200);
    const names = (tools.json?.result as { tools?: { name: string }[] }).tools?.map((t) => t.name) ?? [];
    expect(names.length).toBeGreaterThan(5);

    const call = await mcpHttp(mcpBody(12, 'tools/call', {
      name: 'status', arguments: {},
    }), {
      authorization: `Bearer ${access}`,
      ...(sid !== null ? { 'mcp-session-id': sid } : {}),
      ...postInitHeaders('tools/call', 'status'),
    });
    expect(call.status).toBe(200);
    const result = call.json?.result as { content?: { text?: string }[] } | undefined;
    const text = result?.content?.[0]?.text ?? '';
    expect(text).toContain('linkedin-mcp-server');

    // Exercise the official MCP client transport with the actual OAuth 2.1
    // access token minted above (not a console cookie or API token).
    const sdkClient = new Client({ name: 'chatgpt-oauth-sdk-e2e', version: '1.0.0' });
    const sdkTransport = new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
      authProvider: { token: () => Promise.resolve(access) },
    });
    try {
      await sdkClient.connect(sdkTransport);
      const discovered = await sdkClient.listTools();
      expect(discovered.tools.map((tool) => tool.name)).toContain('linkedin_status');
      const sdkCall = await sdkClient.callTool({ name: 'status', arguments: {} });
      expect(sdkCall.isError).not.toBe(true);
      expect(JSON.stringify(sdkCall)).toContain('linkedin-mcp-server');
    } finally {
      await sdkClient.close();
    }
  });

  it('adversarial: consent without a session or credentials returns login page, not 500', async () => {
    const verifier = 'coldverifier-coldverifier-coldverifier-coldverifier-04';
    const challenge = createHash('sha256').update(verifier).digest('base64url');

    const resp = await fetch(`${BASE}/oauth/authorize`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: BASE },
      body: new URLSearchParams({
        client_id: clientId,
        redirect_uri: REDIRECT_URI,
        response_type: 'code',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state: 'cold-4',
        consent: 'yes',
      }).toString(),
      redirect: 'manual',
    });

    expect(resp.status).toBe(200);
    const html = await resp.text();
    expect(html).toContain('Sign in');
    expect(html).not.toContain('code=');
    expect(resp.headers.get('location')).toBeNull();
  });

  it('adversarial: wrong inline credentials re-render login with generic error, no code', async () => {
    const verifier = 'coldverifier-coldverifier-coldverifier-coldverifier-03';
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const resp = await fetch(`${BASE}/oauth/authorize`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: BASE },
      body: new URLSearchParams({
        client_id: clientId,
        redirect_uri: REDIRECT_URI,
        response_type: 'code',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state: 'cold-3',
        username: 'colduser',
        password: 'WRONG-password',
      }).toString(),
      redirect: 'manual',
    });
    // Re-rendered login page — NOT a redirect carrying a code, NOT a 500.
    expect(resp.status).toBe(200);
    const html = await resp.text();
    expect(html).toContain('Sign in');
    expect(html).toContain('Invalid username or password.');
    expect(resp.headers.get('location')).toBeNull();
    expect(html).not.toContain('code=');
  });
});
