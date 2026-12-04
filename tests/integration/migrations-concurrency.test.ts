import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { applyMigrations, MIGRATIONS } from '../../src/storage/migrations.js';
import { SqliteExecutor } from '../../src/storage/sqliteExecutor.js';

describe('concurrent startup migrations', () => {
  it('serializes two SQLite instances migrating the same empty database', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lkm-migrations-race-'));
    const databasePath = join(dir, 'shared.sqlite');
    const first = new SqliteExecutor(databasePath);
    const second = new SqliteExecutor(databasePath);
    try {
      const [firstRan, secondRan] = await Promise.all([
        applyMigrations(first),
        applyMigrations(second),
      ]);
      expect(firstRan.length + secondRan.length).toBe(MIGRATIONS.length);
      expect(await applyMigrations(first)).toEqual([]);
      const rows = await first.query({
        sql: 'SELECT id FROM schema_migrations WHERE id > 0 ORDER BY id',
      });
      expect(rows).toHaveLength(MIGRATIONS.length);
      expect(rows.every((row) => Number(row.id) > 0)).toBe(true);
    } finally {
      await Promise.all([first.close(), second.close()]);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
