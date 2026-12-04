// scripts/migrate.mjs
// Applies pending migrations (db/migrations) to a real Postgres database.
// Usage: DATABASE_URL=... node scripts/migrate.mjs
//
// The connection string is read from the environment only, so it never lands
// in shell history as an argument or in this repository. Migrations are
// forward-only; see src/db/migrate.js.

import { Pool } from '@neondatabase/serverless';
import { migrate } from '../src/db/migrate.js';
import { poolDb } from '../src/db/postgres.js';

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is not set.');
  process.exit(1);
}
const db = poolDb(new Pool({ connectionString: url }));
try {
  const applied = await migrate(db);
  console.log(applied.length ? `Applied: ${applied.join(', ')}` : 'Database is already up to date.');
} finally {
  await db.end();
}
