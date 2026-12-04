// src/worker.js
// Cloudflare Worker entry: the production wiring of GroundUp. Connects the
// HTTP API (src/app.js) to the real database (Neon Postgres, through
// src/db/postgres.js) and the real login provider (WorkOS, through
// src/auth/routes.js).
//
// Configuration, set on the Worker (never committed):
//   DATABASE_URL       secret  Neon connection string for the table-owning role
//   WORKOS_API_KEY     secret  WorkOS API key
//   WORKOS_CLIENT_ID   var     WorkOS client id (not secret; set in wrangler.jsonc)
//
// A database pool is opened per request and closed after the response,
// because a Worker cannot keep a connection alive between requests.

import { Pool } from '@neondatabase/serverless';
import { createApp } from './app.js';
import { createAuth } from './auth/routes.js';
import { createWorkos } from './auth/workos.js';
import { poolDb } from './db/postgres.js';

export default {
  async fetch(request, env, ctx) {
    if (!env.DATABASE_URL) return new Response('GroundUp is not configured.', { status: 503 });
    const db = poolDb(new Pool({ connectionString: env.DATABASE_URL }));
    try {
      const workos = createWorkos({ apiKey: env.WORKOS_API_KEY, clientId: env.WORKOS_CLIENT_ID });
      const auth = createAuth({ db, workos });
      const app = createApp({ db, resolveSession: auth.resolveSession, auth });
      return await app.fetch(request, env, ctx);
    } finally {
      ctx.waitUntil(db.end());
    }
  },
};
