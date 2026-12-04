/**
 * First-run admin bootstrap (M5): creates the initial console user so an
 * operator can sign in to /admin and drive the OAuth + publishing flows.
 * Run against the SAME DATABASE_URL the server uses:
 *
 *   Set BOOTSTRAP_ADMIN_PASSWORD securely in the environment, then run:
 *   node --env-file=.env dist/scripts/bootstrapAdmin.js <username>
 *
 *   For Docker, enter the password at a hidden prompt inside the app container.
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
    console.error('set BOOTSTRAP_ADMIN_PASSWORD in the environment, then run node --env-file=.env dist/scripts/bootstrapAdmin.js <username>');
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
    process.exitCode = 1;
  } finally {
    await runtime.close();
  }
}

void main();
