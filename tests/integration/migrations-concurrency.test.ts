import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import { applyMigrations, MIGRATIONS } from '../../src/storage/migrations.js';
import { SqliteExecutor } from '../../src/storage/sqliteExecutor.js';
import { PostgresExecutor } from '../../src/storage/postgresExecutor.js';
import { startPg } from '../helpers/pgFixture.js';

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


  it('serializes two PostgreSQL instances migrating the same empty database', async () => {
    const fixture = await startPg({ prefix: 'lkm-pg-migrations-race-' });
    const databaseName = `lkm_migrations_${randomBytes(6).toString('hex')}`;
    const admin = new Pool({ connectionString: fixture.url('postgres') });
    let first: PostgresExecutor | undefined;
    let second: PostgresExecutor | undefined;
    let created = false;
    try {
      await admin.query(`CREATE DATABASE "${databaseName}"`);
      created = true;
      const databaseUrl = fixture.url(databaseName);
      first = new PostgresExecutor({ url: databaseUrl });
      second = new PostgresExecutor({ url: databaseUrl });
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
    } finally {
      await Promise.all([
        first?.close().catch(() => undefined),
        second?.close().catch(() => undefined),
      ]);
      if (created) {
        await admin.query(`DROP DATABASE "${databaseName}"`).catch((err: unknown) => {
          console.warn(`[migrations-test] DROP DATABASE tolerated: ${String(err)}`);
        });
      }
      await admin.end().catch((err: unknown) => {
        console.warn(`[migrations-test] admin pool close tolerated: ${String(err)}`);
      });
      await fixture.stop();
      fixture.cleanup();
    }
  }, 60_000);
