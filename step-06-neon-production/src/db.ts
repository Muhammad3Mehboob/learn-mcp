import { Pool, type PoolClient } from "pg";

// Module-level pool reused across requests. Created once when the module
// loads (per Worker instance) and kept for the lifetime of the Worker.
// This avoids the create/end-per-request pattern which causes hanging when
// Neon connections are dropped (the pool.end() wait blocks the finally block
// and the Worker gets killed by Cloudflare).
let pool: Pool | null = null;

/**
 * Gets the module-level pg Pool, creating it if needed.
 * The pool is created once per Worker instance and reused for all requests.
 * Connections are returned to the pool after each query, so no explicit
 .end() call is needed per request.
 */
export function getPool(databaseUrl: string): Pool {
  if (!pool) {
    pool = new Pool({
      connectionString: databaseUrl,
      connectionTimeoutMillis: 5000, // 5s timeout vs indefinite hang
    });

    // Never log the raw driver error: it can contain SQL, rows or connection
    // details. Keep the pool error log to a safe event, code and time.
    pool.on("error", (err: Error & { code?: string }) => {
      console.error(
        JSON.stringify({
          event: "pg_pool_error",
          code: typeof err?.code === "string" ? err.code : "unknown",
          time: new Date().toISOString(),
        })
      );
    });
  }
  return pool;
}
