/**
 * SQLite executor (M5, ADR-018): local development + deterministic
 * database integration tests. Uses Node's built-in `node:sqlite`
 * (DatabaseSync) — zero new dependencies, one file per environment.
 *
 * The same schema and SQL as Postgres (placeholders are translated from
 * `$1..n` to `?N`). Every operation is serialized on the single
 * connection. Transaction callbacks receive a transaction-scoped executor
 * so unrelated requests cannot accidentally execute inside another
 * request's open transaction.
 */
import { DatabaseSync } from 'node:sqlite';
import { createLogger } from '../observability/logger.js';
import type { SqlExecutor, SqlResult, SqlStatement } from './sqlExecutor.js';

const log = createLogger('storage:sqlite');

/** Convert $1/$2/... placeholders to SQLite numbered placeholders. */
function translate(st: SqlStatement): { sql: string; params: unknown[] } {
  return {
    sql: st.sql.replace(/\$(\d+)/g, '?$1'),
    params: st.params ? [...st.params] : [],
  };
}

function queryOn(db: DatabaseSync, st: SqlStatement): SqlResult {
  const { sql, params } = translate(st);
  return db.prepare(sql).all(...(params as never[])) as unknown as SqlResult;
}

function executeOn(db: DatabaseSync, st: SqlStatement): number {
  const { sql, params } = translate(st);
  const info = db.prepare(sql).run(...(params as never[]));
  return Number(info.changes);
}

/** Executor bound to the connection while the parent transaction owns it. */
class SqliteTransaction implements SqlExecutor {
  readonly kind = 'sqlite' as const;
  private savepointId = 0;

  constructor(private readonly db: DatabaseSync) {}

  query(st: SqlStatement): Promise<SqlResult> {
    return Promise.resolve(queryOn(this.db, st));
  }

  execute(st: SqlStatement): Promise<number> {
    return Promise.resolve(executeOn(this.db, st));
  }

  async with<T>(body: (tx: SqlExecutor) => Promise<T>): Promise<T> {
    const savepoint = `nested_${++this.savepointId}`;
    this.db.exec(`SAVEPOINT ${savepoint}`);
    try {
      const result = await body(this);
      this.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      return result;
    } catch (err) {
      try {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        this.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      } catch (rollbackErr) {
        log.error('nested rollback failed', {
          error: rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr),
        });
      }
      throw err;
    }
  }

  close(): Promise<void> {
    // The outer executor owns the shared DatabaseSync connection.
    return Promise.resolve();
  }
}

export class SqliteExecutor implements SqlExecutor {
  readonly kind = 'sqlite' as const;
  private readonly db: DatabaseSync;
  private queue: Promise<void> = Promise.resolve();

  constructor(filePath: ':memory:' | (string & {})) {
    this.db = new DatabaseSync(filePath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
  }

  /**
   * Serialize ALL connection access, not just transaction starts. This is
   * essential because DatabaseSync has one connection and transaction
   * callbacks may await; an unrelated query must not join that transaction.
   */
  private async exclusive<T>(body: () => T | Promise<T>): Promise<T> {
    const previous = this.queue;
    let release!: () => void;
    this.queue = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      return await body();
    } finally {
      release();
    }
  }

  query(st: SqlStatement): Promise<SqlResult> {
    return this.exclusive(() => queryOn(this.db, st));
  }

  execute(st: SqlStatement): Promise<number> {
    return this.exclusive(() => executeOn(this.db, st));
  }

  async with<T>(body: (tx: SqlExecutor) => Promise<T>): Promise<T> {
    return this.exclusive(async () => {
      this.db.exec('BEGIN');
      try {
        const result = await body(new SqliteTransaction(this.db));
        this.db.exec('COMMIT');
        return result;
      } catch (err) {
        try {
          this.db.exec('ROLLBACK');
        } catch (rollbackErr) {
          log.error('rollback failed', {
            error: rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr),
          });
        }
        throw err;
      }
    });
  }

  close(): Promise<void> {
    return this.exclusive(() => { this.db.close(); });
  }
}
