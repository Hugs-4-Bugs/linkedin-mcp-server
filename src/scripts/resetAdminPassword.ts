import { loadConfig } from '../config/config.js';
import { buildPersistentRuntime } from '../mcp/serverFactory.js';

async function main(): Promise<void> {
  const username = process.argv[2];
  const password = process.env.RESET_ADMIN_PASSWORD;

  if (process.argv[3] !== undefined) {
    throw new Error('Do not pass passwords as command-line arguments; use RESET_ADMIN_PASSWORD.');
  }
  if (!username || !password) {
    throw new Error(
      'Set RESET_ADMIN_PASSWORD securely in the environment, then run node --env-file=.env dist/scripts/resetAdminPassword.js <username>',
    );
  }

  if (password.length < 10 || password.length > 1024) {
    throw new Error('Password must contain between 10 and 1024 characters');
  }

  const config = loadConfig();

  if (config.DATABASE_URL === undefined) {
    throw new Error('DATABASE_URL is required');
  }

  const runtime = await buildPersistentRuntime(config);

  try {
    if (runtime.authStore === undefined) {
      throw new Error('Authentication store unavailable');
    }

    const result = await runtime.authStore.resetPasswordForOperator(
      username,
      password,
    );

    console.log(`Password successfully reset for: ${username}`);
    console.log(`Active sessions revoked: ${String(result.revokedSessions)}`);
    console.log(`API tokens revoked: ${String(result.revokedApiTokens)}`);
    console.log(`MCP OAuth tokens revoked: ${String(result.revokedOAuthTokens)}`);
    console.log(`Pending OAuth authorization codes deleted: ${String(result.deletedOAuthCodes)}`);
    console.log('Existing user, tenant identity and LinkedIn connection preserved.');
  } finally {
    await runtime.close();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Password reset failed');
  process.exitCode = 1;
});
