import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteExecutor } from '../../src/storage/sqliteExecutor.js';
import { applyMigrations } from '../../src/storage/migrations.js';
import { UserAuthStore } from '../../src/auth/users/userAuthStore.js';

const PORT = 3532;
const BASE = `http://127.0.0.1:${String(PORT)}`;
const DB_DIR = mkdtempSync(join(tmpdir(), 'lkm-dcr-disabled-'));
const DB_PATH = join(DB_DIR, 'disabled.db');

describe('MCP OAuth dynamic client registration configuration', () => {
  let child: ChildProcess | undefined;

  beforeAll(async () => {
    const exec = new SqliteExecutor(DB_PATH);
    await applyMigrations(exec);
    await new UserAuthStore(exec).createUser('dcr-owner', 'dcr-disabled-password');
    await exec.close();

    child = spawn('node', ['dist/mcp/transport/http-entry.js'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        ENVIRONMENT: 'local',
        OAUTH_PROVIDER: 'mock',
        HTTP_PORT: String(PORT),
        DATABASE_URL: `sqlite:${DB_PATH}`,
        TOKEN_VAULT_KEY: '7XrXNyNpMoOKYhhm11whIqdcbahq+Ruky/wym2tYp6k=',
        MCP_OAUTH_ISSUER: BASE,
        MCP_OAUTH_DCR_ENABLED: 'false',
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    await once(child, 'spawn');
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error('HTTP server did not become ready'));
      }, 5000);
      const onData = (data: Buffer): void => {
        if (String(data).includes('http MCP server started')) {
          clearTimeout(timeout);
          child?.stderr.off('data', onData);
          resolve();
        }
      };
      child?.stderr.on('data', onData);
      child?.once('exit', (code) => {
        clearTimeout(timeout);
        reject(new Error(`HTTP server exited before readiness (code ${String(code)})`));
      });
    });
  }, 10_000);

  afterAll(() => {
    child?.kill('SIGTERM');
    rmSync(DB_DIR, { recursive: true, force: true });
  });

  it('omits the registration endpoint from authorization-server metadata', async () => {
    const response = await fetch(`${BASE}/.well-known/oauth-authorization-server`);
    expect(response.status).toBe(200);
    const metadata = await response.json() as Record<string, unknown>;
    expect(metadata.authorization_endpoint).toBe(`${BASE}/oauth/authorize`);
    expect(metadata.token_endpoint).toBe(`${BASE}/oauth/token`);
    expect(Object.hasOwn(metadata, 'registration_endpoint')).toBe(false);
  });

  it('rejects RFC 7591 registration without persisting a client', async () => {
    const response = await fetch(`${BASE}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'disabled registration probe',
        redirect_uris: ['https://client.example/callback'],
        grant_types: ['authorization_code', 'refresh_token'],
      }),
    });
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({
      error: 'registration_not_supported',
    });
  });
});
