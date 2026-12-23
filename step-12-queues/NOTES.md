# Live URL
   https://learn-mcp-step-12.mehboobmuhammad125.workers.dev/mcp

## File uploads (this step)

This step's CSV travels as text inside the tool call, so it passes through the model's context and has to stay small (2,000 rows and 256 KB per call). MCP's File Uploads extension is an experimental draft (November 2026) in which the server gives the client an upload target, typically a pre-signed URL, and the client sends the file there directly over HTTPS, so the bytes never pass through the model. Anthropic has said Claude will support it soon, first with a few launch partners. Once clients support uploads, bulk_import_orders would accept a file reference instead of CSV text: the file would be uploaded to Cloudflare R2 under an org:<orgId>: key, and the tool would read the rows from the uploaded file instead of from the tool call.

## Reflection

- What I learned: Bulk imports can answer immediately: `bulk_import_orders` records the import and sends 50-row batches to the queue wrapped in the tenant envelope, while the queue and dead-letter consumers settle every row in Neon idempotently so retries never create duplicate orders.
- What was hard, and how I got past it: The Cloudflare account hit its 10-Hyperdrive limit and the remote Neon tests timed out at first; after freeing the old step 07–10 configs and giving step 12 its own Hyperdrive configs for both databases, longer test timeouts with fewer workers let all 343 tests pass before deployment.
- What I will learn next on my own: How MCP File Uploads can move large CSV files out of the model's context, and how Cloudflare Workflows compare with Queue consumers for ordered, multi-step jobs.
