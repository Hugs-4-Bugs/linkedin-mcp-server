/**
 * Explicitly rewrap all LinkedIn token rows with the configured active vault key.
 * Configure TOKEN_VAULT_KEY as the new key and TOKEN_VAULT_PREVIOUS_KEYS as
 * a JSON map of old key ids to old base64 keys before invoking this command.
 */
import { loadConfig } from '../config/config.js';
import { PostgresExecutor } from '../storage/postgresExecutor.js';
import { SqliteExecutor } from '../storage/sqliteExecutor.js';
import type { SqlExecutor } from '../storage/sqlExecutor.js';
import { applyMigrations } from '../storage/migrations.js';
import { SqlTokenVault } from '../auth/linkedin/sqlTokenVault.js';

async function main(): Promise<void> {
  const config = loadConfig();
  if (config.DATABASE_URL === undefined) throw new Error('DATABASE_URL is required for vault key rotation');
  if (config.TOKEN_VAULT_KEY === undefined) throw new Error('TOKEN_VAULT_KEY must be the new active key');
  const exec: SqlExecutor = config.DATABASE_URL.startsWith('sqlite:')
    ? new SqliteExecutor(config.DATABASE_URL.slice('sqlite:'.length) || ':memory:')
    : new PostgresExecutor({
      url: config.DATABASE_URL,
      max: Math.min(config.DATABASE_POOL_MAX, 2),
      connectionTimeoutMs: config.DATABASE_CONNECTION_TIMEOUT_MS,
      idleTimeoutMs: config.DATABASE_IDLE_TIMEOUT_MS,
      statementTimeoutMs: config.DATABASE_STATEMENT_TIMEOUT_MS,
      ...(config.DATABASE_SSL ? { ssl: { rejectUnauthorized: true } } : {}),
    });
  try {
    await applyMigrations(exec);
    const vault = new SqlTokenVault(exec, config.TOKEN_VAULT_KEY, config.TOKEN_VAULT_PREVIOUS_KEYS);
    const result = await vault.rotateAll();
    process.stdout.write(`Vault key rotation result: scanned=${String(result.scanned)}, rotated=${String(result.rotated)}, remaining=${String(result.remaining)}\n`);
    if (result.remaining > 0) throw new Error('vault rotation incomplete; keep previous keys configured and rerun after draining old writers');
  } finally {
    await exec.close();
  }
}

void main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : 'unknown failure';
  process.stderr.write(`Vault key rotation failed: ${message}\n`);
  process.exitCode = 1;
});
