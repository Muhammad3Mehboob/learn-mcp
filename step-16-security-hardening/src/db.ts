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

/**
 * Close the request's pg.Client only once the response body has finished
 * streaming or been cancelled.
 *
 * The MCP handler's legacy streamable-HTTP path returns an SSE Response before
 * the tool handler finishes. Closing the client as soon as the handler returns
 * would cut off the in-flight query, so cleanup rides the response stream.
 */
export async function closeClientWithResponse(
  response: Response,
  close: () => Promise<void>
): Promise<Response> {
  if (response.body === null) {
    await close();
    return response;
  }

  const reader = response.body.getReader();
  let closed = false;
  const closeOnce = () => {
    if (closed) return Promise.resolve();
    closed = true;
    return close();
  };

  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          await closeOnce();
          controller.close();
        } else {
          controller.enqueue(value);
        }
      } catch (err) {
        await closeOnce();
        controller.error(err);
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } catch {
        // The response stream is already closed or cancelled.
      }
      await closeOnce();
    },
  });

  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}
