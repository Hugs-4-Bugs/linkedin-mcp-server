/**
 * Shared fixture for the real-PostgreSQL integration suites.
 *
 * Replaces the old fixed-port scheme (5433/5441/5443/5463 + pool id),
 * which had a latent collision failure: when the computed port was
 * already taken (a second concurrent vitest run, a stale server from a
 * crashed earlier run, or anything else on the host), embedded-postgres
 * rejected start() with NO error value — the library's
 * `this.process.on('close', () => reject())` passes no argument — so
 * vitest rendered the hook failure as "Unknown Error: undefined",
 * beforeAll aborted before `exec` was assigned, and the teardown's
 * `exec.close()` then threw a TypeError that MASKED the real failure.
 *
 * This helper fixes the failure at the source:
 *  - pick a port that is verifiably free at setup time (listen(0) grab,
 *    close, immediately handed to postgres; measured 200/200 reliable
 *    re-bind on Linux in our race probe);
 *  - capture postgres stderr via the library's own `onLog` option so a
 *    start failure throws a REAL Error carrying the port + stderr tail
 *    instead of the message-less `undefined` the library emits;
 *  - track what started so stop() is only attempted on a cluster that
 *    actually started, and the temp data dir is removed even when
 *    setup fails partway (previously leaked on every failure path);
 *  - never mask a setup error with a teardown error: teardown problems
 *    are logged and swallowed; the ORIGINAL error stays the failure.
 */
import EmbeddedPostgres from 'embedded-postgres';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';

/** Grab a verifiably-free TCP port on 127.0.0.1 (kernel-chosen). */
async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => { resolve(); });
  });
  const addr = probe.address();
  const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
  await new Promise<void>((resolve) => { probe.close(() => { resolve(); }); });
  return port;
}

/** Keep the last lines of postgres stderr for failure diagnostics. */
function stderrRing(): { push: (s: string) => void; tail: () => string } {
  const lines: string[] = [];
  return {
    push: (s: string): void => {
      lines.push(s);
      if (lines.length > 30) lines.shift();
    },
    tail: (): string => lines.join(''),
  };
}

export interface PgFixture {
  port: number;
  /** The live server handle (startPg only resolves after a successful start). */
  pg: InstanceType<typeof EmbeddedPostgres>;
  /** Connection URL for a database on this cluster. */
  url(dbName: string): string;
  /** Stop the cluster — only valid after start() succeeded. */
  stop(): Promise<void>;
  /**
   * Stop and start a NEW cluster process on the SAME data dir and port
   * (restart/crash simulation). The returned handle is also tracked by
   * the fixture, so teardown stays coherent after a restart.
   */
  restart(): Promise<InstanceType<typeof EmbeddedPostgres>>;
  /** Remove the temp data dir. Safe to call more than once. */
  cleanup(): void;
}

/**
 * Convert ANY library rejection (including the message-less `undefined`
 * embedded-postgres emits when postgres exits early) into a real Error
 * carrying the phase, port and postgres stderr tail, preserving the
 * original as `cause` when it is an actual Error instance.
 */
function describeFailure(
  phase: string,
  err: unknown,
  prefix: string,
  port: number,
  ring: { tail: () => string },
): Error {
  const detail = err instanceof Error ? err.message : String(err);
  const tail = ring.tail() !== '' ? ring.tail() : '(empty)';
  const wrapped = new Error(
    `embedded-postgres ${phase} failed for ${prefix} on port ${String(port)} (rejected with: ${detail}). Postgres stderr tail: ${tail}. Most common cause: port already in use or the postgres binary failed to boot.`,
  );
  if (err instanceof Error) wrapped.cause = err;
  return wrapped;
}

/**
 * Start a fresh embedded PostgreSQL cluster in its own temp dir on a
 * verifiably-free port. Throws a descriptive Error (never `undefined`)
 * when initdb/start fails, including the postgres stderr tail.
 */
export async function startPg(opts: {
  user?: string;
  password?: string;
  prefix: string; // temp-dir prefix, e.g. 'lkm-pg-drafts-'
}): Promise<PgFixture> {
  const user = opts.user ?? 'lkm';
  const password = opts.password ?? 'pg-test-fixture-pw';
  const dataDir = mkdtempSync(join(tmpdir(), opts.prefix));
  const port = await freePort();
  const ring = stderrRing();
  const pg = new EmbeddedPostgres({
    databaseDir: join(dataDir, 'db'),
    user,
    password,
    port,
    persistent: true,
    // Capture stderr chunks (postgres logs its startup failure there);
    // swallow the noise so test output stays clean.
    onLog: (msg: string): void => {
      if (msg.startsWith('[STDERR]')) ring.push(msg);
    },
  });

  try {
    await pg.initialise();
  } catch (err) {
    rmSync(dataDir, { recursive: true, force: true });
    throw describeFailure('initdb', err, opts.prefix, port, ring);
  }
  try {
    await pg.start();
  } catch (err) {
    // The library rejects with `undefined` when postgres exits early
    // (port taken / bad data dir). Convert to a real, descriptive error
    // so vitest reports the actual cause instead of "Unknown Error".
    await pg.stop().catch(() => undefined); // no-op if never started
    rmSync(dataDir, { recursive: true, force: true });
    throw describeFailure('start()', err, opts.prefix, port, ring);
  }
  // Current server handle — start()/restart() update it so stop() always
  // tears down whatever instance is actually running.
  let current: InstanceType<typeof EmbeddedPostgres> = pg;
  return {
    port,
    get pg(): InstanceType<typeof EmbeddedPostgres> { return current; },
    url: (dbName: string): string =>
      `postgres://${user}:${password}@127.0.0.1:${String(port)}/${dbName}`,
    stop: async (): Promise<void> => {
      try {
        await current.stop();
      } catch (err) {
        // Teardown must never mask a setup/test failure: log-and-continue.
        console.warn(`[pg-fixture] stop() failed for ${opts.prefix}: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    restart: async (): Promise<InstanceType<typeof EmbeddedPostgres>> => {
      try {
        await current.stop();
      } catch (err) {
        // stop() can reject with non-Error values — tolerate and press on:
        // what matters is that a fresh server on the same cluster sees data.
        console.warn(`[pg-fixture] stop() before restart tolerated: ${String(err)}`);
      }
      const pg2 = new EmbeddedPostgres({
        databaseDir: join(dataDir, 'db'),
        user,
        password,
        port,
        persistent: true,
        onLog: (msg: string): void => {
          if (msg.startsWith('[STDERR]')) ring.push(msg);
        },
      });
      try {
        await pg2.start();
      } catch (err) {
        throw describeFailure('restart()', err, opts.prefix, port, ring);
      }
      current = pg2;
      return pg2;
    },
    cleanup: (): void => { rmSync(dataDir, { recursive: true, force: true }); },
  };
}
