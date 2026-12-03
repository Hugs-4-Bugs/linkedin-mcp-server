/**
 * M2 unit tests: LinkedInConnectionService lifecycle with the mock provider
 * (owner directive: mock OAuth, no credentials needed), plus real-provider
 * URL/token behaviors against an injected fake fetch (no network).
 */
import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../src/config/config.js';
import { LinkedInConnectionService, CallbackError, RateLimitError } from '../../src/auth/linkedin/connectionService.js';
import { LinkedInMockProvider } from '../../src/auth/linkedin/mockProvider.js';
import { LinkedInRealProvider } from '../../src/auth/linkedin/realProvider.js';
import { ProviderError } from '../../src/auth/linkedin/provider.js';
import { InMemoryTokenVault, generateVaultKey } from '../../src/auth/linkedin/tokenVault.js';
import { LOCAL_DEV_TENANT } from '../../src/identity/tenant.js';
import { LINKEDIN_SCOPES } from '../../src/config/config.js';
import { SqliteExecutor } from '../../src/storage/sqliteExecutor.js';
import { applyMigrations } from '../../src/storage/migrations.js';
import { SqlOAuthStateStore } from '../../src/auth/linkedin/sqlStateStore.js';

const config = parseConfig({ ENVIRONMENT: 'local', OAUTH_PROVIDER: 'mock' });

function makeService(): { service: LinkedInConnectionService; provider: LinkedInMockProvider } {
  const provider = new LinkedInMockProvider();
  const vault = new InMemoryTokenVault(generateVaultKey());
  const service = new LinkedInConnectionService(config, provider, vault);
  return { service, provider };
}

describe('connection service (mock provider)', () => {
  it('connect() returns a LinkedIn-shaped authorization URL with state+scopes', async () => {
    const { service } = makeService();
    const start = await service.connect(LOCAL_DEV_TENANT);
    const url = new URL(start.authorizationUrl);
    expect(url.origin + url.pathname).toBe('https://www.linkedin.com/oauth/v2/authorization');
    expect(url.searchParams.get('state')).toBe(start.state);
    expect(url.searchParams.get('scope')).toBe(LINKEDIN_SCOPES.join(' '));
    expect(url.searchParams.get('response_type')).toBe('code');
  });

  it('full happy path: callback seals tokens; status shows connected', async () => {
    const { service, provider } = makeService();
    const start = await service.connect(LOCAL_DEV_TENANT);
    const code = provider.issueCode(LINKEDIN_SCOPES);
    const status = await service.handleCallback(LOCAL_DEV_TENANT, start.state, code);
    expect(status.connected).toBe(true);
    expect(status.scopes).toEqual([...LINKEDIN_SCOPES]);
    expect(status.expiresAt).toBeGreaterThan(Date.now());

    const after = await service.status(LOCAL_DEV_TENANT);
    expect(after.connected).toBe(true);
    expect(after.scopes).toEqual([...LINKEDIN_SCOPES]);
    expect(after.expiresAt).toBe(status.expiresAt);
  });

  it('callback with wrong state is rejected and leaves no tokens', async () => {
    const { service, provider } = makeService();
    await service.connect(LOCAL_DEV_TENANT);
    const code = provider.issueCode(LINKEDIN_SCOPES);
    await expect(
      service.handleCallback(LOCAL_DEV_TENANT, 'forged-state', code),
    ).rejects.toThrow(CallbackError);
    expect((await service.status(LOCAL_DEV_TENANT)).connected).toBe(false);
  });

  it('callback state is single-use: replay fails even with a fresh code', async () => {
    const { service, provider } = makeService();
    const start = await service.connect(LOCAL_DEV_TENANT);
    const code = provider.issueCode(LINKEDIN_SCOPES);
    await service.handleCallback(LOCAL_DEV_TENANT, start.state, code);
    const code2 = provider.issueCode(LINKEDIN_SCOPES);
    await expect(
      service.handleCallback(LOCAL_DEV_TENANT, start.state, code2),
    ).rejects.toThrow(/unknown state/);
  });

  it('mock codes are single-use: exchanging twice fails', async () => {
    const { service, provider } = makeService();
    const start = await service.connect(LOCAL_DEV_TENANT);
    const code = provider.issueCode(LINKEDIN_SCOPES);
    await service.handleCallback(LOCAL_DEV_TENANT, start.state, code);
    const start2 = await service.connect(LOCAL_DEV_TENANT);
    await expect(
      service.handleCallback(LOCAL_DEV_TENANT, start2.state, code),
    ).rejects.toThrow(/invalid-grant|unknown or already-used/);
  });

  it('disconnect deletes tokens; status then disconnected', async () => {
    const { service, provider } = makeService();
    const start = await service.connect(LOCAL_DEV_TENANT);
    const code = provider.issueCode(LINKEDIN_SCOPES);
    await service.handleCallback(LOCAL_DEV_TENANT, start.state, code);
    expect(await service.disconnect(LOCAL_DEV_TENANT)).toBe(true);
    expect((await service.status(LOCAL_DEV_TENANT)).connected).toBe(false);
  });

  it('expired tokens report disconnected', async () => {
    const provider = new LinkedInMockProvider();
    const vault = new InMemoryTokenVault(generateVaultKey());
    let clock = Date.now();
    const service = new LinkedInConnectionService(
      config,
      provider,
      vault,
      () => clock,
    );
    const start = await service.connect(LOCAL_DEV_TENANT);
    const code = provider.issueCode(LINKEDIN_SCOPES);
    await service.handleCallback(LOCAL_DEV_TENANT, start.state, code);
    clock = Date.now() + 61 * 24 * 3600 * 1000; // 61 days later
    expect((await service.status(LOCAL_DEV_TENANT)).connected).toBe(false);
    expect((await service.status(LOCAL_DEV_TENANT)).expiresAt).toBeNull();
  });

  it('connect is rate-limited (6 per 10 minutes per tenant)', async () => {
    const { service } = makeService();
    for (let i = 0; i < 6; i++) await service.connect(LOCAL_DEV_TENANT);
    await expect(service.connect(LOCAL_DEV_TENANT)).rejects.toThrow(RateLimitError);
  });

  it('rate limit is per tenant, not global', async () => {
    const { service } = makeService();
    const other = { tenantId: 'other', userId: 'u' };
    for (let i = 0; i < 6; i++) await service.connect(LOCAL_DEV_TENANT);
    await expect(service.connect(other)).resolves.toBeTruthy();
  });
});

describe('real provider (injected fetch, no network)', () => {
  const creds = {
    clientId: 'cli',
    clientSecret: 'sec',
    redirectUri: 'https://app.example.com/cb',
  };

  it('builds the official authorization URL', () => {
    const p = new LinkedInRealProvider();
    const url = new URL(p.buildAuthorizeUrl({ ...creds, state: 's', scopes: ['openid'] }));
    expect(url.toString().startsWith('https://www.linkedin.com/oauth/v2/authorization?')).toBe(true);
    expect(url.searchParams.get('client_id')).toBe('cli');
    expect(url.searchParams.get('state')).toBe('s');
  });

  it('exchanges a code for tokens on a 200 response', async () => {
    const fetchImpl = (): Promise<Response> =>
      new Response(
        JSON.stringify({ access_token: 'AQV-real', expires_in: 5184000, scope: 'openid profile' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    const p = new LinkedInRealProvider(fetchImpl);
    const res = await p.exchangeCode({ ...creds, code: 'c' });
    expect(res.accessToken).toBe('AQV-real');
    expect(res.scopes).toEqual(['openid', 'profile']);
    expect(res.expiresAt).toBeGreaterThan(Date.now());
  });

  it('normalizes comma-separated scopes from token responses', async () => {
    const fetchImpl = (): Promise<Response> =>
      new Response(
        JSON.stringify({ access_token: 'AQV-real', expires_in: 5184000, scope: 'email,openid,profile,w_member_social' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    const p = new LinkedInRealProvider(fetchImpl);
    const res = await p.exchangeCode({ ...creds, code: 'c' });
    expect(res.scopes).toEqual(['email', 'openid', 'profile', 'w_member_social']);
  });

  it('maps non-200 to ProviderError http-status without leaking body', async () => {
    const fetchImpl = (): Promise<Response> =>
      new Response('{"error":"invalid_grant","error_description":"SECRETS"}', { status: 400 });
    const p = new LinkedInRealProvider(fetchImpl);
    const err = await p.exchangeCode({ ...creds, code: 'bad' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).code).toBe('http-status');
    expect((err as Error).message).not.toContain('SECRETS');
  });

  it('maps network failure to ProviderError network', async () => {
    const fetchImpl = (): Promise<Response> => {
      throw new Error('boom');
    };
    const p = new LinkedInRealProvider(fetchImpl);
    await expect(p.exchangeCode({ ...creds, code: 'c' })).rejects.toMatchObject({
      code: 'network',
    });
  });

  it('rejects malformed token responses', async () => {
    const fetchImpl = (): Promise<Response> =>
      new Response('not-json', { status: 200, headers: { 'content-type': 'application/json' } });
    const p = new LinkedInRealProvider(fetchImpl);
    await expect(p.exchangeCode({ ...creds, code: 'c' })).rejects.toMatchObject({
      code: 'invalid-response',
    });
    const noToken = (): Promise<Response> =>
      new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } });
    const p2 = new LinkedInRealProvider(noToken);
    await expect(p2.exchangeCode({ ...creds, code: 'c' })).rejects.toMatchObject({
      code: 'invalid-response',
    });
  });
});


describe('persistent LinkedIn OAuth state (standard 3LO)', () => {
  it('persists single-use state and exchanges a confidential-client code without LinkedIn-side PKCE', async () => {
    const persistentConfig = parseConfig({
      ENVIRONMENT: 'local',
      OAUTH_PROVIDER: 'linkedin',
      LINKEDIN_CLIENT_ID: 'test-client',
      LINKEDIN_CLIENT_SECRET: 'test-secret',
      LINKEDIN_REDIRECT_URI: 'https://app.example.test/linkedin/callback',
    });
    const exec = new SqliteExecutor(':memory:');
    await applyMigrations(exec);
    const stateStore = new SqlOAuthStateStore(exec, 600_000);
    let requestBody: URLSearchParams | undefined;
    const fetchImpl: typeof fetch = (_input, init) => {
      requestBody = new URLSearchParams(typeof init?.body === 'string' ? init.body : '');
      return Promise.resolve(new Response(JSON.stringify({
        access_token: 'AQV-standard-3lo-test',
        expires_in: 3600,
        scope: 'openid profile email w_member_social',
      }), { status: 200, headers: { 'content-type': 'application/json' } }));
    };
    const provider = new LinkedInRealProvider(fetchImpl);
    const service = new LinkedInConnectionService(
      persistentConfig,
      provider,
      new InMemoryTokenVault(generateVaultKey()),
      () => Date.now(),
      stateStore,
    );

    const start = await service.connect(LOCAL_DEV_TENANT);
    const authorizeUrl = new URL(start.authorizationUrl);
    expect(authorizeUrl.origin + authorizeUrl.pathname).toBe('https://www.linkedin.com/oauth/v2/authorization');
    expect(authorizeUrl.searchParams.get('state')).toBe(start.state);
    expect(authorizeUrl.searchParams.get('code_challenge')).toBeNull();
    expect(authorizeUrl.searchParams.get('code_challenge_method')).toBeNull();

    await service.handleCallback(LOCAL_DEV_TENANT, start.state, 'authorization-code');
    expect(requestBody?.get('grant_type')).toBe('authorization_code');
    expect(requestBody?.get('client_id')).toBe('test-client');
    expect(requestBody?.get('client_secret')).toBe('test-secret');
    expect(requestBody?.has('code_verifier')).toBe(false);

    const rows = await exec.query({
      sql: 'SELECT consumed_at FROM oauth_states WHERE state = $1',
      params: [start.state],
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.consumed_at).not.toBeNull();
    await exec.close();
  });
});


describe('LinkedIn token exchange timeout', () => {
  it('aborts a stalled token endpoint and reports a typed timeout', async () => {
    const fetchImpl: typeof fetch = (_input, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        reject(new DOMException('Aborted', 'AbortError'));
      }, { once: true });
    });
    const provider = new LinkedInRealProvider(fetchImpl, 10_000, 30_000, 5);
    await expect(provider.exchangeCode({
      clientId: 'client',
      clientSecret: 'secret',
      redirectUri: 'https://example.test/callback',
      code: 'authorization-code',
    })).rejects.toMatchObject({ code: 'timeout' });
  });
});
