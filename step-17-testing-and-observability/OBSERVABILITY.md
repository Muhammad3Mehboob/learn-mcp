# Observability (step 17)

How to see what the server did, and where to look when something breaks. The server logs **structured JSON** (one object per line) and never logs secrets, tokens, tool arguments, tool results, SQL/row contents, or full personal data.

## Where to look

| What you need | Where to look |
|---|---|
| Tool calls (who/what/how long/outcome) | **Workers Logs** (live/tail) or your exported log sink. Filter on `event:"mcp_tool"`. |
| A failing request path (DB/queue/workflow) | **Workers Logs** filtered by `event:"span"` and `ok:false`, or by `span` name. |
| End-to-end request timing / traces | **Workers Traces** (observability traces enabled) in the Cloudflare dashboard for the worker; correlate by time + `requestId`/`orgId` in logs. |
| Queue consumer failures / retries | **Workers Logs** for the consumer invocation; spans `queue.send` / DB spans around the same time; queue DLQ in Cloudflare dashboard (`Queues`). |
| Workflow run state | `get_report_status` / `tasks/get` for the run; **Workflows** dashboard for the instance; spans `workflow.create` and `db.tenant_transaction` in logs. |
| D1 / auth / tenant-routing errors | **Workers Logs** (`mcp_request_error`, `pg_client_error`, tenant resolution responses). |
| Deployed worker logs (live) | `npx cf tail learn-mcp-step-17` (or dashboard Workers Logs). |

> Workers Logs are retained for a limited time and are not a long-term audit store. For a durable audit trail, export logs/traces to an external sink (OTLP/logpush) — this step enables logs + traces but does not configure an external exporter.

## Structured tool-call log (`event:"mcp_tool"`)

Emitted once per MCP tool call (in `src/audit.ts`, wrapped around every registered tool in `src/index.ts`).

Fields (no secrets, no arguments, no results, no personal data):
- `event`: `"mcp_tool"`
- `orgId`: verified tenant org id (from token/D1 resolution)
- `userId`: verified user id
- `tool`: tool name
- `time`: ISO timestamp
- `duration_ms`: handler duration (ms)
- `result`: `"ok"` | `"rejected"` | `"error"` (rejected = safe/user-facing refusal, e.g. rate limit/validation; error = internal failure)
- `error_type`: present only on thrown/internal errors (a safe error name/code, never a message/body)

Example:
```json
{"event":"mcp_tool","orgId":"org_123","userId":"user_456","tool":"list_orders","time":"2026-12-30T12:00:00.000Z","duration_ms":42,"result":"ok"}
```

## Custom spans (`event:"span"`)

Emitted by `src/observability.ts` `withSpan(...)` around external work (duration + ok/error). Fields: `event:"span"`, `span`, `duration_ms`, `ok`, `time`, plus safe attrs (e.g. `orgId`, `queue`, `kind`, `event`, `workflow`, `runId`) and `error_type` on failure. Never includes secrets/SQL/rows/arguments.

Current spans:
- `db.tenant_transaction` — a Neon tenant-scoped transaction (`src/tenant.ts`, wraps `forTenant`/`runTenantTransaction`; includes `orgId`).
- `queue.send` — publishing to the events queue (`src/event-outbox.ts`; includes `queue`, `kind`, `event`).
- `workflow.create` — starting the sales-report workflow (`src/reports.ts`; includes `workflow`, `runId`).

## When something breaks (playbook)

1. **Tool call failed for a user** — filter logs `event:"mcp_tool"`, `tool:<name>`, `orgId:<org>`. Check `result` and `error_type`; confirm `duration_ms` (slow vs fast failure). Do not look for arguments (they are not logged).
2. **Database/tenant error** — look for a `span` `db.tenant_transaction` with `ok:false` and its `error_type`; check `pg_client_error` lines (code only). Verify the tenant mapping (D1 `tenants`) and that the request used the right binding (shared vs enterprise) — routing is per-request, never cached into the wrong tenant.
3. **Queue/import/event stuck** — confirm `queue.send` span succeeded; then inspect the consumer invocation logs around the same time and the DLQ. For imports/events, check status rows (`get_import_status` / `list_recent_events`) and outbox/delivery rows (per-tenant DB).
4. **Workflow/report stuck** — check `workflow.create` span, then `get_report_status` for the run and the Workflows dashboard instance; look for a failing `db.tenant_transaction` span in the workflow step.
5. **Auth/403/401** — 401 = missing/invalid token (no tool handler ran); 403 = no org claim or not a member (tenant resolution). These are returned as safe JSON-RPC/HTTP errors; no secrets logged.

## Config

`cloudflare.config.ts` enables Workers observability (logs + traces, invocation logs). Audit lines are emitted with `console.error(JSON.stringify(...))` so Workers Logs captures them as structured records.
