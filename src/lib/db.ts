import { readdir, readFile } from 'node:fs/promises';
import pg from 'pg';
import type { Config } from '../config.js';

export type Db = pg.Pool;
export type Tx = pg.PoolClient;
export type Queryable = Pick<pg.Pool | pg.PoolClient, 'query'>;

export function createDb(config: Config): Db {
  return new pg.Pool({
    connectionString: config.DATABASE_URL,
    max: config.DATABASE_POOL_MAX,
    connectionTimeoutMillis: 15_000,
    // Hosted Postgres commonly presents a certificate from a private CA: encrypt, but do not verify it.
    ssl: config.DATABASE_SSL ? { rejectUnauthorized: false } : undefined,
  });
}

export async function withTx<T>(db: Db, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const tx = await db.connect();
  let broken: Error | undefined;
  try {
    await tx.query('BEGIN');
    const result = await fn(tx);
    await tx.query('COMMIT');
    return result;
  } catch (err) {
    await tx.query('ROLLBACK').catch((e: Error) => (broken = e));
    throw err;
  } finally {
    tx.release(broken);
  }
}

const MIGRATIONS = new URL('../../migrations/', import.meta.url);

export async function migrate(db: Db): Promise<void> {
  await withTx(db, async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(727001)');
    await tx.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz DEFAULT now())');
    const applied = new Set((await tx.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
    const files = (await readdir(MIGRATIONS)).filter((f) => f.endsWith('.sql')).sort();
    for (const file of files) {
      if (applied.has(file)) continue;
      await tx.query(await readFile(new URL(file, MIGRATIONS), 'utf8'));
      await tx.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
    }
  });
}
