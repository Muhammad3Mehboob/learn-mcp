import { Client } from "pg";

// Workers must not keep a database client or pool in module scope: a reused
// client becomes stale across request contexts. Create one pg.Client inside
// the /mcp request handler from the Hyperdrive binding the tenant router chose,
// and close it when the request is done.
export function createPgClient(connectionString: string): Client {
  const client = new Client({
    connectionString,
    connectionTimeoutMillis: 5000,
  });

  // Never log the raw driver error: it can contain SQL, rows or connection
  // details. Keep the log to a safe event, code and time.
  client.on("error", (err: Error & { code?: string }) => {
    console.error(
      JSON.stringify({
        event: "pg_client_error",
        code: typeof err?.code === "string" ? err.code : "unknown",
        time: new Date().toISOString(),
      })
    );
  });

  return client;
}
