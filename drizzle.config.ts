import { defineConfig } from 'drizzle-kit';

/**
 * drizzle-kit config for generating SQLite migrations from `src/db/schema.ts`.
 * `dialect: 'sqlite'` covers the local `file:` database; a remote Turso URL
 * would use `dialect: 'turso'` with an auth token. The runtime client and its
 * migrations live in `src/db/client.ts`.
 */
export default defineConfig({
  dialect: 'sqlite',
  schema: './src/db/schema.ts',
  out: './drizzle',
  dbCredentials: { url: process.env.DATABASE_URL ?? 'file:.heb-cache/heb.db' },
});
