import { describe, expect, it } from 'vitest';
import { SqliteExecutor } from '../../src/storage/sqliteExecutor.js';

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

describe('SqliteExecutor connection isolation', () => {
  it('does not allow an unrelated operation to join an open transaction', async () => {
    const db = new SqliteExecutor(':memory:');
    await db.execute({
      sql: 'CREATE TABLE isolation_probe (value TEXT NOT NULL)',
    });

    const entered = deferred();
    const release = deferred();
    const transaction = db.with(async (tx) => {
      await tx.execute({
        sql: 'INSERT INTO isolation_probe (value) VALUES ($1)',
        params: ['transaction'],
      });
      entered.resolve();
      await release.promise;
      throw new Error('force rollback');
    });

    await entered.promise;
    const outsideWrite = db.execute({
      sql: 'INSERT INTO isolation_probe (value) VALUES ($1)',
      params: ['outside'],
    });
    release.resolve();

    await expect(transaction).rejects.toThrow('force rollback');
    await expect(outsideWrite).resolves.toBe(1);
    await expect(db.query({ sql: 'SELECT value FROM isolation_probe' })).resolves.toEqual([
      { value: 'outside' },
    ]);
    await db.close();
  });

  it('keeps nested transactions inside the outer transaction', async () => {
    const db = new SqliteExecutor(':memory:');
    await db.execute({ sql: 'CREATE TABLE nested_probe (value TEXT NOT NULL)' });

    await expect(db.with(async (tx) => {
      await tx.execute({
        sql: 'INSERT INTO nested_probe (value) VALUES ($1)',
        params: ['outer'],
      });
      await tx.with(async (nested) => {
        await nested.execute({
          sql: 'INSERT INTO nested_probe (value) VALUES ($1)',
          params: ['inner'],
        });
      });
      throw new Error('rollback outer');
    })).rejects.toThrow('rollback outer');

    await expect(db.query({ sql: 'SELECT value FROM nested_probe' })).resolves.toEqual([]);
    await db.close();
  });
});
