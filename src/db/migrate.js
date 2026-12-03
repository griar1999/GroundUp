// src/db/migrate.js
// Applies the SQL files in db/migrations in filename order, once each, and
// records them in schema_migrations. Used by the test suite and by
// scripts/migrate.mjs for real databases.
//
// Migrations are forward-only. To undo a change, write a new migration; never
// edit one that has already run against a real database.

import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const MIGRATIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../db/migrations');

/**
 * @param {object} db object with exec(sql), query(sql, params) and transaction(fn)
 * @returns {Promise<string[]>} names of the migrations applied by this call
 */
export async function migrate(db, dir = MIGRATIONS_DIR) {
  await db.exec(
    'CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
  );
  const done = new Set((await db.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
  const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  const applied = [];
  for (const name of files) {
    if (done.has(name)) continue;
    const sql = await readFile(path.join(dir, name), 'utf8');
    // One transaction per file: a failing migration leaves no half-built schema.
    await db.transaction(async (tx) => {
      await tx.exec(sql);
      await tx.query('INSERT INTO schema_migrations (name) VALUES ($1)', [name]);
    });
    applied.push(name);
  }
  return applied;
}
