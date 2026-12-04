import { describe, expect, it } from 'vitest';
import { parseConfig, ConfigError, LINKEDIN_SCOPES } from '../../src/config/config.js';
import { generateVaultKey } from '../../src/auth/linkedin/tokenVault.js';

describe('config validation', () => {
  it('accepts a minimal local env with defaults', () => {
    const cfg = parseConfig({ ENVIRONMENT: 'local' });
    expect(cfg.SERVER_NAME).toBe('linkedin-mcp-server');
    expect(cfg.SERVER_VERSION).toBe('0.8.0'); // bumped at M8 release engineering (issue #15)
    expect(cfg.HTTP_HOST).toBe('127.0.0.1');
    expect(cfg.HTTP_PORT).toBe(3333);
    expect(cfg.DATABASE_POOL_MAX).toBe(8);
    expect(cfg.DATABASE_SSL).toBe(false);
  });

  it('rejects an unknown environment', () => {
    expect(() => parseConfig({ ENVIRONMENT: 'staging-prod' })).toThrow(ConfigError);
    expect(() => parseConfig({ ENVIRONMENT: 'staging-prod' })).toThrow(/ENVIRONMENT/);
  });

  it('M5: production environment now valid but fails fast on unsafe composition', () => {
    // production without persistence, vault key, mock auth or mock OAuth is rejected
    expect(() => parseConfig({ ENVIRONMENT: 'production', OAUTH_PROVIDER: 'mock' })).toThrow(/mock OAuth provider/);
    expect(() =>
      parseConfig({ ENVIRONMENT: 'production', OAUTH_PROVIDER: 'linkedin', LINKEDIN_CLIENT_ID: 'c', LINKEDIN_CLIENT_SECRET: 's', LINKEDIN_REDIRECT_URI: 'https://example.com/cb', AUTH_MODE: 'mock' }),
    ).toThrow(/mock authentication/);
    expect(() =>
      parseConfig({ ENVIRONMENT: 'production', OAUTH_PROVIDER: 'linkedin', LINKEDIN_CLIENT_ID: 'c', LINKEDIN_CLIENT_SECRET: 's', LINKEDIN_REDIRECT_URI: 'https://example.com/cb' }),
    ).toThrow(/DATABASE_URL/);
    expect(() =>
      parseConfig({ ENVIRONMENT: 'production', OAUTH_PROVIDER: 'linkedin', LINKEDIN_CLIENT_ID: 'c', LINKEDIN_CLIENT_SECRET: 's', LINKEDIN_REDIRECT_URI: 'https://example.com/cb', DATABASE_URL: 'postgres://x' }),
    ).toThrow(/TOKEN_VAULT_KEY/);
  });

  it('requires certificate-verified PostgreSQL TLS in production', () => {
    const base = {
      ENVIRONMENT: 'production',
      OAUTH_PROVIDER: 'linkedin',
      LINKEDIN_CLIENT_ID: 'client-id',
      LINKEDIN_CLIENT_SECRET: 'client-secret',
      LINKEDIN_REDIRECT_URI: 'https://example.com/linkedin/callback',
      DATABASE_URL: 'postgresql://app@db.example.com:5432/linkedin_mcp',
      TOKEN_VAULT_KEY: generateVaultKey(),
      AUTH_MODE: 'session',
    };
    expect(() => parseConfig({ ...base, DATABASE_SSL: 'false' })).toThrow(/DATABASE_SSL=true/);
    expect(() => parseConfig({ ...base, DATABASE_URL: 'sqlite:./prod.db', DATABASE_SSL: 'true' })).toThrow(/PostgreSQL persistence/);
    expect(parseConfig({ ...base, DATABASE_SSL: 'true' }).DATABASE_SSL).toBe(true);
  });

  it('rejects non-loopback bind in local environment', () => {
    expect(() => parseConfig({ ENVIRONMENT: 'local', HTTP_HOST: '0.0.0.0' })).toThrow(ConfigError);
  });

  it('allows non-loopback bind only in staging', () => {
    const cfg = parseConfig({ ENVIRONMENT: 'staging', HTTP_HOST: '0.0.0.0' });
    expect(cfg.HTTP_HOST).toBe('0.0.0.0');
  });

  it('parses strict database TLS and bounded pool settings', () => {
    const cfg = parseConfig({ ENVIRONMENT: 'local', DATABASE_SSL: 'true', DATABASE_POOL_MAX: '16', DATABASE_STATEMENT_TIMEOUT_MS: '15000' });
    expect(cfg.DATABASE_SSL).toBe(true);
    expect(cfg.DATABASE_POOL_MAX).toBe(16);
    expect(cfg.DATABASE_STATEMENT_TIMEOUT_MS).toBe(15000);
    expect(() => parseConfig({ ENVIRONMENT: 'local', DATABASE_POOL_MAX: '0' })).toThrow(ConfigError);
    expect(() => parseConfig({ ENVIRONMENT: 'local', DATABASE_SSL: 'yes' })).toThrow(ConfigError);
  });

  it('rejects malformed semver and bad ports', () => {
    expect(() => parseConfig({ ENVIRONMENT: 'local', SERVER_VERSION: 'x.y' })).toThrow(ConfigError);
    expect(() => parseConfig({ ENVIRONMENT: 'local', HTTP_PORT: '99999' })).toThrow(ConfigError);
  });

  it('rejects a bad redirect URI when present', () => {
    expect(() =>
      parseConfig({ ENVIRONMENT: 'local', LINKEDIN_REDIRECT_URI: 'not-a-url' }),
    ).toThrow(ConfigError);
  });

  it('pins the self-serve LinkedIn scope set (ADR-012)', () => {
    expect([...LINKEDIN_SCOPES]).toEqual(['openid', 'profile', 'email', 'w_member_social']);
  });
});
