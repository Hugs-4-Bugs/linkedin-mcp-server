import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteExecutor } from '../../src/storage/sqliteExecutor.js';
import { applyMigrations } from '../../src/storage/migrations.js';
import { UserAuthStore } from '../../src/auth/users/userAuthStore.js';

const PORT = 3533;
const HOST = '127.0.0.1';
const BASE = `http://${HOST}:${String(PORT)}`;
const ISSUER = `https://${HOST}:${String(PORT)}`;
const DB_DIR = mkdtempSync(join(tmpdir(), 'lkm-secure-cookie-'));
const DB_PATH = join(DB_DIR, 'secure-cookie.db');

describe('remote session cookie security attributes', () => {
  let child: ChildProcess | undefined;

  beforeAll(async () => {
    const exec = new SqliteExecutor(DB_PATH);
    await applyMigrations(exec);
    await new UserAuthStore(exec).createUser('cookie-owner', 'cookie-owner-password');
    await exec.close();

    child = spawn('node', ['dist/mcp/transport/http-entry.js'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        ENVIRONMENT: 'staging',
        HTTP_HOST: HOST,
        HTTP_PORT: String(PORT),
        OAUTH_PROVIDER: 'mock',
        DATABASE_URL: `sqlite:${DB_PATH}`,
        TOKEN_VAULT_KEY: '7XrXNyNpMoOKYhhm11whIqdcbahq+Ruky/wym2tYp6k=',
        MCP_OAUTH_ISSUER: ISSUER,
        SESSION_TTL_SECONDS: '3600',
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    await once(child, 'spawn');
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error('staging HTTP server did not become ready'));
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
        reject(new Error(`staging HTTP server exited before readiness (code ${String(code)})`));
      });
    });
  }, 10_000);

  afterAll(() => {
    child?.kill('SIGTERM');
    rmSync(DB_DIR, { recursive: true, force: true });
  });

  it('sets Secure, HttpOnly, SameSite, Path and bounded expiry on staging login', async () => {
    const response = await fetch(`${BASE}/auth/login`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: ISSUER,
      },
      body: JSON.stringify({ username: 'cookie-owner', password: 'cookie-owner-password' }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const cookie = response.headers.get('set-cookie') ?? '';
    expect(cookie).toMatch(/^lkm_session=[A-Za-z0-9_-]{43};/);
    expect(cookie).toContain('; Path=/; HttpOnly; SameSite=Lax;');
    expect(cookie).toContain('; Secure');
    expect(cookie).toMatch(/; Max-Age=3600; Secure$/);
  });
});
