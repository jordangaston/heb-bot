/**
 * libSQL client for the order-history database, with migrations applied on open.
 *
 * `DATABASE_URL` / `DATABASE_AUTH_TOKEN` select the target: a local `file:` URL
 * by default (a sibling of the product cache), or a remote Turso URL + token
 * with no code change. `openDb()` opens the configured database; `createTestDb()`
 * opens a fresh isolated one for tests. Both run the committed migrations so the
 * schema is always current.
 */
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import { migrate } from 'drizzle-orm/libsql/migrator';
import * as schema from './schema.js';

const DEFAULT_URL = 'file:.heb-cache/heb.db';
const MIGRATIONS_FOLDER = './drizzle';

/** A migrated Drizzle handle bound to the order-history schema. */
export type Db = ReturnType<typeof build>;

/**
 * Build a Drizzle client for a libSQL URL, creating the parent directory first
 * for a local `file:` database (libSQL creates the file, not the folder).
 */
function build(url: string, authToken: string | undefined): ReturnType<typeof drizzle<typeof schema>> {
  if (url.startsWith('file:')) {
    mkdirSync(dirname(url.slice('file:'.length)), { recursive: true });
  }
  const client = createClient({ url, authToken });
  return drizzle({ client, schema });
}

/**
 * Open the configured database and apply pending migrations.
 *
 * @returns The migrated Drizzle handle
 */
export async function openDb(): Promise<Db> {
  const db = build(process.env.DATABASE_URL ?? DEFAULT_URL, process.env.DATABASE_AUTH_TOKEN);
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  return db;
}

/** Distinguishes temp databases within a single test process. */
let testDbCounter = 0;

/**
 * Open a fresh, isolated database with migrations applied, for tests. Uses a
 * unique temp file rather than `:memory:` — a libSQL in-memory database is
 * connection-scoped, so a transaction's connection would not see the migrated
 * schema, whereas a file is shared across the client's connections.
 *
 * @returns The migrated Drizzle handle for an isolated temp database
 */
export async function createTestDb(): Promise<Db> {
  const path = join(tmpdir(), `heb-test-${process.pid}-${testDbCounter++}.db`);
  const db = build(`file:${path}`, undefined);
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  return db;
}
