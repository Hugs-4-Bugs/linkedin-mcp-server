import { describe, expect, it } from 'vitest';
import { PeriodicSweeper } from '../../src/storage/retention.js';
import type { SqlExecutor, SqlStatement, SqlResult } from '../../src/storage/sqlExecutor.js';

class BlockingExecutor implements SqlExecutor {
  readonly kind = 'sqlite' as const;
  readonly started: Promise<void>;
  private announceStarted!: () => void;
  private releaseFirst!: () => void;
  private first = true;
  private closed = false;

  constructor() {
    this.started = new Promise<void>((resolve) => {
      this.announceStarted = resolve;
    });
    this.blocked = new Promise<void>((resolve) => {
      this.releaseFirst = resolve;
    });
  }

  private readonly blocked: Promise<void>;

  query(_statement: SqlStatement): Promise<SqlResult> {
    return Promise.resolve([]);
  }

  async execute(_statement: SqlStatement): Promise<number> {
    if (this.first) {
      this.first = false;
      this.announceStarted();
      await this.blocked;
    }
    if (this.closed) throw new Error('executor closed during retention sweep');
    return 0;
  }

  with<T>(body: (tx: SqlExecutor) => Promise<T>): Promise<T> {
    return body(this);
  }

  close(): Promise<void> {
    this.closed = true;
    return Promise.resolve();
  }

  release(): void {
    this.releaseFirst();
  }
}

describe('periodic retention shutdown lifecycle', () => {
  it('stop waits for the active sweep before the database executor can close', async () => {
    const exec = new BlockingExecutor();
    const handle = PeriodicSweeper.start(exec, 60_000, {});
    await exec.started;

    let stopped = false;
    const stopping = handle.stop().then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(stopped).toBe(false);

    exec.release();
    await stopping;
    expect(stopped).toBe(true);
    await exec.close();
  });
});
