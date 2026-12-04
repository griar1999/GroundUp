// src/db/postgres.js
// Adapts a Postgres connection pool to the small `db` shape the rest of the
// app expects (see src/db/tenant.js): query(sql, params), exec(sql) and
// transaction(fn). Used by the worker entry (src/worker.js) and by
// scripts/migrate.mjs with Neon's pool; tests use PGlite, which already has
// this shape.
//
// Why transactions matter here: company separation depends on
// `SET LOCAL ROLE` and transaction-scoped settings (src/db/tenant.js). Both are
// undone by COMMIT or ROLLBACK, so a pooled connection can never carry one
// company's context into the next request. That only holds if every
// transaction is closed before its connection is released, which is what this
// file guarantees.

/**
 * @param {{ query: Function, connect: Function, end?: Function }} pool
 *   a pg-compatible pool, e.g. Pool from @neondatabase/serverless
 */
export function poolDb(pool) {
  const wrap = (client) => ({
    query: (sql, params) => client.query(sql, params),
    exec: (sql) => client.query(sql),
  });
  return {
    query: (sql, params) => pool.query(sql, params),
    exec: (sql) => pool.query(sql),
    async transaction(fn) {
      const client = await pool.connect();
      let broken = false;
      try {
        await client.query('BEGIN');
        const result = await fn(wrap(client));
        await client.query('COMMIT');
        return result;
      } catch (err) {
        try {
          await client.query('ROLLBACK');
        } catch {
          // The connection could not be rolled back, so its role and settings
          // are in an unknown state. Destroy it rather than return it to the
          // pool.
          broken = true;
        }
        throw err;
      } finally {
        client.release(broken ? true : undefined);
      }
    },
    end: () => pool.end?.(),
  };
}
