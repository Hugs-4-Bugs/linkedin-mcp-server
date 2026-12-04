/**
 * First-run admin bootstrap (M5): creates the initial console user so an
 * operator can sign in to /admin and drive the OAuth + publishing flows.
 * Run against the SAME DATABASE_URL the server uses:
 *
 *   BOOTSTRAP_ADMIN_PASSWORD=<password> node --env-file=.env dist/scripts/bootstrapAdmin.js <username>
 *
 *   docker compose exec -e BOOTSTRAP_ADMIN_PASSWORD=<password> app node dist/scripts/bootstrapAdmin.js admin
 *
 * Passwords are read from the environment, never command-line arguments.
 * Password hashes are scrypt with a per-user salt (same store the login route verifies against).
 */
import { loadConfig } from '../config/config.js';
import { buildPersistentRuntime } from '../mcp/serverFactory.js';

async function main(): Promise<void> {
  const username = process.argv[2];
  const password = process.env.BOOTSTRAP_ADMIN_PASSWORD;
  if (process.argv[3] !== undefined) {
    console.error('do not pass passwords as command-line arguments; use BOOTSTRAP_ADMIN_PASSWORD');
    process.exit(2);
  }
  if (username === undefined || password === undefined) {
    console.error('usage: BOOTSTRAP_ADMIN_PASSWORD=<password> node --env-file=.env dist/scripts/bootstrapAdmin.js <username>');
    process.exit(2);
  }
  if (password.length < 10 || password.length > 1024) {
    console.error('password must contain between 10 and 1024 characters');
    process.exit(2);
  }
  const config = loadConfig();
  if (config.DATABASE_URL === undefined) {
    console.error('DATABASE_URL is required (persistent storage mode)');
    process.exit(2);
  }
  const runtime = await buildPersistentRuntime(config);
  if (runtime.authStore === undefined) {
    console.error('auth store unavailable (no persistence)');
    await runtime.close();
    process.exit(2);
  }
  try {
    const user = await runtime.authStore.createUser(username, password, 'admin');
    console.log(`user created: ${user.username} (tenant ${user.tenantId})`);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  } finally {
    await runtime.close();
  }
}

void main();
