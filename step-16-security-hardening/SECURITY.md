# Security Threat Model: Stockroom MCP Server (Step 16)

**Reviewed:** 2026-12-28
**Scope:** the `step-16-security-hardening` Worker source, configuration, migrations, tests and the installed dependency code that implements OAuth and MCP authorization.
**Status:** Threat model of the pre-hardening snapshot (all `path:line` citations in sections 2–10 refer to that snapshot), followed by section 1.1 recording the hardening applied afterwards.

## 1. Scope, method and evidence rules

This document reviews the deployed surface the Worker will expose when it is released: the `/mcp` endpoint, the OAuth authorization server mounted under `/api/auth`, the custom HTML pages, the custom dynamic client registration endpoint, the queue consumers and the scheduled handler. It does not review Cloudflare account security, Neon account security, the human operating the deployment, or the clients (Claude, ChatGPT) that connect to the server, except where their behaviour changes a risk.

How the review was done:

- Static review of every file in `src/`, `migrations/`, `cloudflare.config.ts` and `scripts/`.
- Static review of the installed implementations of Better Auth, `@better-auth/mcp` and `@better-auth/oauth-provider`, because several security properties (PKCE enforcement, redirect URI matching, refresh rotation, origin checking, rate limits) live in library code rather than in this repository.
- Review of the test suite for the properties it claims to prove.
- The step-16 test suite was run in this work session: 35 files and 419 tests passed, and the widget build and `npx cf build` passed. These are code-level tests only; they do not exercise a deployed endpoint or a real browser OAuth flow.

Evidence conventions in this document:

- `path:line` or `path:start-end` refers to a file in `step-16-security-hardening/` for application code, or to the installed package path under `node_modules/` for dependency behaviour.
- **Verified** means the statement is supported by reading current source or installed dependency code, and for test claims by the test suite.
- **unverified** means the statement describes expected or library behaviour that this review did not confirm with a live request, browser run or deployed Worker. Every such statement is marked explicitly.
- No deployed URL was tested because step 16 has not been deployed as part of this review.

## 1.1 Hardening applied after the review (current code)

The following changes were made to address R-4 (coarse scope), part of R-1 (unvalidated DCR scope) and the token-verification findings. Line numbers in this section refer to the **current** code; sections 2–10 keep their original snapshot line numbers as evidence of what the review found.

- **Issuer, audience and expiry on every `/mcp` request.** `requireMcpAuth` is now called with explicit `issuer: baseURL + "/api/auth"`, `resource: baseURL + "/mcp"` (the audience is this server only), and baseline `requiredScopes: ["mcp.read"]`, `challengeScopes: ["mcp.read"]` (`src/index.ts:5484-5590`). `createProtectedRequestHandler` passes `issuer` and `audience` to jose `jwtVerify`, whose default checks include `exp`, `iss` and `aud` (`node_modules/@better-auth/mcp/dist/index.mjs:63-80`; `node_modules/@better-auth/core/dist/oauth2/verify.mjs`). A handler-side backstop rejects a token with no numeric `exp` or an `exp` in the past with a 401 `invalid_token` challenge (`src/index.ts:5490-5496`; `src/scopes.ts:189-196`). The authorization server metadata issuer was reconciled with Better Auth's issuer and the PRM `authorization_servers` array (`src/index.ts:5020`; PRM at `src/index.ts:4994-5003`).
- **Zero token passthrough.** `buildAuthInfo` (`src/scopes.ts:116-142`) puts the verified bearer token in the SDK `AuthInfo` so scope challenges can be built, and passes that `AuthInfo` into `mcpHandler.fetch(req, { authInfo })` (`src/index.ts:5500,5564`). The token is used only on this server for scope and challenge decisions. Outbound DNS-over-HTTPS, webhook and Workers AI calls do not read or forward the request's `Authorization` header (`src/event-outbox.ts:493-525,685-697,740-755`; `src/embeddings.ts:278-288`). **Verified** by static review and by zero token-passthrough assertions in `tests/scope-taxonomy.test.ts`.
- **Per-tool scopes using SDK v2 `requireScopes`.** `src/scopes.ts:19-59` defines three scopes (`mcp.read`, `mcp.write`, `mcp.admin`) and maps all 30 tools; `src/auth.ts:188` and both metadata documents advertise the same list (`src/index.ts:5002,5028`). Every one of the 30 tool configs carries `scopeChallenge: requireScopes(...)` (`src/index.ts`, 30 occurrences). `requireScopes` is exact-match on `AuthInfo.scopes` and returns `{ scopes: [...] }` when a scope is missing; the SDK turns that into a 403 `insufficient_scope` challenge with `WWW-Authenticate: Bearer error="insufficient_scope", scope="...", resource_metadata="..."` (`node_modules/@modelcontextprotocol/server/dist/mcp-oHn3ureC.mjs:322-329,551-613,1550-1581`).
- **Raw protocol extensions.** The SDK's `resolveScopeChallenge` covers only `tools/call`, `resources/read` and `prompts/get`, so the raw `tasks/*`, `events/*` and `skills/*` handlers and `skill://` / `ui://` resource reads are checked explicitly by `enforceRawMethodScopes` at the `/mcp` gate (`src/scopes.ts:63-94,145-186`; `src/index.ts:5503-5508`), returning the same 403 `insufficient_scope` challenge from `bearerAuthChallengeResponse`.
- **DCR scope validation.** The custom registration endpoint now validates requested scopes against `MCP_SCOPES` and returns 400 `invalid_scope` for unknown scopes before writing to `oauthClient` (`src/index.ts:5081-5107`; test `tests/oauth-metadata.test.ts`).
- **Clear 401/403 responses.** Missing, invalid, wrong-issuer, wrong-audience or expired tokens receive 401 `invalid_token` (or 401 with RFC 9728 `WWW-Authenticate` from `requireMcpAuth`); missing required scopes receive 403 `insufficient_scope` naming the missing scope(s). Both carry `resource_metadata` pointing at `/.well-known/oauth-protected-resource/mcp`.
- **What `requireScopes` does not do.** It checks only the OAuth token's `scopes` claim for exact scope membership; it does not know the user, their company, their role, their current D1 membership, or whether a tool's write rate limit allows the call. Those remain with the app: `resolveTenantContext` (`src/tenant.ts:68-136`) re-reads membership and role from D1 on every request and returns 403 for a missing company or membership; each admin tool checks `tenant.role === "admin"` against D1; Neon row-level security enforces `org_id` per transaction (`src/tenant.ts:358-385`). A token with `mcp.admin` still cannot call an admin tool if the user's current D1 role is `member`, and a token with `mcp.write` still cannot call an admin tool.
- **Destructive-tool confirmations (MRTR + Elicitation).** All seven destructive or irreversible tools (`add_policy_document`, `approve_report`, `bulk_import_orders`, `clear_draft`, `remove_member`, `update_company_playbook`, `update_company_settings`; `src/confirmations.ts`) now return `input_required` with a form-mode `elicitation/create` request whose message states exactly what will happen and asks the user to type the named identifier or word (`documentId`, `run_id`, `target_user_id`, `IMPORT`, `CLEAR`, `UPDATE`, `PUBLISH`). The form asks only for `phrase` — never passwords, tokens or payment details. `requestState` is sealed by MCP SDK v2's `createRequestStateCodec` under the Worker secret `CONFIRMATION_HMAC_KEY` (`>= 32` bytes; `src/index.ts`, `src/env.d.ts`, `.dev.vars.example`), with a 120-second TTL, and `McpServerOptions.requestState.verify` checks MAC, expiry and bind before dispatch. Our `bind` callback (`bindValues` in `src/confirmations.ts`) puts exactly `"confirm" \0 orgId \0 userId \0 role \0 tier \0 databaseBinding \0 method \0 clientId \0 mode` in the bind tag, reading the current request's verified tenant from `AuthInfo.extra` (`src/scopes.ts`); the HMAC-protected payload carries the tool name, a canonical digest of the arguments and the expected phrase, checked on every retry. Clients without form elicitation get the two-call fallback: a summary plus sealed `confirmation_token`, sent back with `confirmation_phrase` on the second call. `tests/confirmations.test.ts` covers 19 cases including missing, tampered, expired, wrong-tool, changed-argument, wrong-phrase, declined/cancelled, cross-user and cross-company replays, plus end-to-end MCP `tools/call` flows.
- **Unverified / still open.** No live deployed OAuth flow or real client step-up was run; Better Auth's native `/oauth2/register` path was not probed; the consent page still does not display client name, scopes or redirect URI (R-2); custom DCR still does not validate redirect URIs or rate-limit registrations (R-1). Raw extension methods (`tasks/cancel`, `events/unsubscribe`) cannot return `input_required` under the 2026-07-28 spec (MRTR is only for `tools/call`, `prompts/get` and `resources/read`), so they still rely on scope, role and D1 checks; `create_order` is confirmed by the OrderForm widget UI itself. Unit and metadata tests (`tests/scope-taxonomy.test.ts`, `tests/oauth-metadata.test.ts`, `tests/confirmations.test.ts`) do not exercise a full signed-JWT verification against a live JWKS.

### 1.2 Secret handling, rotation, audit logging and rate limits (current code)

**No-leak check (verified).** A review of `src/`, `migrations/`, `scripts/`, `cloudflare.config.ts`, `.dev.vars.example` and `.env.example` found no hardcoded production secret; the example files hold placeholders only, and `.dev.vars` and `.env` are git-ignored. Runtime logs and tool/HTTP error paths were checked: the wrapper around `server.registerTool` in `src/index.ts` covers all 30 tools (including the widget tools registered through `registerAppTool`) and emits one `mcp_tool` JSON line from `src/audit.ts` for every call that reaches a tool handler, with only `event`, `orgId`, `userId`, `tool`, `time`, `duration_ms` and `result` (`ok`, `rejected` or `error`). Calls refused before the handler by the SDK (missing OAuth scope, unknown tool or input-schema validation) are handled by the SDK and do not produce this line; raw extension methods (`tasks/*`, `events/*`, `skills/*`) are not wrapped as tools. Tokens, tool arguments, tool results, session data and personal data are never included; `tests/safety.test.ts` asserts the exact field set and that raw database errors, cursor values and tool arguments do not appear in the audit log or response. The other structured logs (`pg_client_error`, `settings_cache_error`, `order_import_*`, `sales_report_*`, `event_message_*`, `event_sweep_tenant_error`, `event_publish_failed`, `mcp_request_error`) keep only safe event, tenant, count and step fields, with no raw error message or SQL. The webhook verification and delivery helpers return fixed messages instead of raw network error text, and tool failures return either a `SafeToolError` message or a generic retry message (`src/safety.ts`). Connection strings and provider tokens stay in git-ignored local files and Cloudflare bindings, never in logs or tool results. Secret values are set by the learner in their own terminal with `cf workers secrets update <NAME>` and are never pasted into chat or committed.

**Logging and retention.** Workers Logs is enabled in `cloudflare.config.ts` (`observability.enabled` and `observability.logs.enabled`, including invocation logs). Cloudflare keeps Workers Logs only for a limited time, and they are not easy to query (there is no long-term searchable audit store in this step). Treat them as a short-term operational and audit signal; if a longer or queryable audit trail is needed, export the logs to an external destination (for example a Logpush job or an OpenTelemetry destination) and protect that destination separately. Do not rely on Workers Logs alone to reconstruct old activity.

**Rate limits.** Read-only tools share a separate per-user budget of 60 calls per 60-second sliding window (`READ_RATE_LIMIT` / `READ_RATE_WINDOW_MS` in `src/user-state.ts`, enforced for every read-only tool by the action wrapper in `src/index.ts`). Write tools keep their separate budget of 20 calls per 60 seconds. Both counters live in the user's `UserState` Durable Object, named from the verified tenant as `org:<orgId>:user:<userId>`, so one user's budget never affects another user. Both fail closed with a clear error when the `UserState` binding is missing, and the 61st read call in a window is refused with a retry-after message. `tests/user-state.test.ts` covers the sliding window, simultaneous calls, refusal of call 61, separation from the write budget and another user remaining unaffected.

**Rotating each secret.** Rotate immediately if a value is exposed in a log, chat, commit or bug report; rotate before removing the old value from the provider when possible so there is no outage.

- **`BETTER_AUTH_SECRET`** (Better Auth session/token signing; deployed Worker secret and local `.dev.vars`). Generate a new random value (for example `openssl rand -hex 32`) in your own terminal, run `cf workers secrets update BETTER_AUTH_SECRET`, update `.dev.vars` locally, and redeploy (`cf deploy`). Existing sessions and signed auth tokens become invalid, so users sign in and reconnect their MCP client again. Never reuse the old value.
- **`CONFIRMATION_HMAC_KEY`** (HMAC key, at least 32 bytes, that seals destructive-tool confirmation `requestState` tokens). Generate a new random value, run `cf workers secrets update CONFIRMATION_HMAC_KEY`, update `.dev.vars`, and redeploy. In-flight confirmation challenges (120-second TTL) fail closed and must be restarted by the user; there is no stored data encrypted under this key to migrate.
- **Neon database credentials: `DATABASE_URL` (local migration/seed scripts) and the Hyperdrive connection strings (`HYPERDRIVE`, `HYPERDRIVE_ENTERPRISE`, plus any dedicated tenant Hyperdrive config).** The Worker never reads a connection string as a secret: it reaches Neon through Hyperdrive (`src/tenant-router.ts`). To rotate, reset the password of the `learn_mcp_connector` Neon role (or create a replacement least-privilege role with the same grants and drop the old one) in the Neon console, update the connection string on every Hyperdrive configuration (dashboard or `cf hyperdrive update`), update the git-ignored local `.env` values `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` and `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE`, and update any git-ignored local script connection file. Redeploy and check `npm run check:tenants` and a read tool; old connections drain, and the old password stops working. Keep the role `NOBYPASSRLS` and never commit the strings.
- **`EVENTS_WEBHOOK_SECRET`** (optional Worker secret used as a fallback webhook signing secret). Rotate with `cf workers secrets update EVENTS_WEBHOOK_SECRET`, update `.dev.vars` if used locally, and redeploy. Update any receiver that verifies the fallback secret; per-subscription `whsec_` secrets below are unaffected.
- **Per-subscription webhook `whsec_` secrets** (stored only in the user's `UserState` Durable Object, never in the Neon fan-out index). A subscription cannot be edited in place: create a new subscription with the new `whsec_` secret (`subscribe_company_event` or `events/subscribe`), update the receiver to verify the new secret (accepting both briefly if needed), then remove the old subscription (`events/unsubscribe`). The old secret stops signing deliveries once its old subscription is removed.
- **OAuth client secrets generated by DCR and SSO provider client secrets.** A DCR client gets its generated `client_secret` once at registration; to revoke or rotate it, delete/re-register the client (or rotate the stored client secret) and have the client authorize again. For SSO, rotate the client secret at the identity provider and re-link the provider with `/link-sso-provider` using the new secret. These are per-client credentials, not Worker-wide secrets.
- **Local `WORKERS_AI_API_TOKEN`** (only for `npm run embed`; not deployed). Rotate the token in the Cloudflare dashboard and update the git-ignored `.env` or shell environment used on the build machine.
- **Local test database credentials (`TEST_DATABASE_URL`, `TEST_CONNECTOR_DATABASE_URL` in the git-ignored `.dev.vars.test`).** These belong to the separate test branch and use the least-privilege connector role. Rotate them together with the Neon role password above, update `.dev.vars.test`, and delete the old branch or role if you replace it.
- **Local Cloudflare CLI credential (`CLOUDFLARE_API_TOKEN`, and `CLOUDFLARE_ACCOUNT_ID` with it).** Used only by the `cf` CLI on the build machine, never by the Worker. Roll or revoke the token in the Cloudflare dashboard (API Tokens), update the git-ignored `.env` or shell environment, and never paste it into chat or commit it.

## 2. What is being protected

| Asset | Where it lives | Why it matters |
| --- | --- | --- |
| Company business data (orders, order items, customers, products, categories, policies and embeddings, reports, imports, settings, playbooks, events) | Neon, shared or dedicated database depending on tenant tier | Cross-company disclosure or modification is the primary business harm and the bootcamp's hard fail condition |
| Company membership, role and tenant routing (`member`, `organization`, `tenants`) | Cloudflare D1 (`learn-mcp-step-16-auth`) | Determines who is allowed to act in which company and with which role |
| User accounts, sessions, OAuth clients, consents, access and refresh tokens, JWT signing keys | D1 and Better Auth runtime | Account takeover or token theft gives access to the user's company tools |
| Webhook subscriptions and `whsec_` signing secrets | Per-user `UserState` Durable Object plus `event_subscriber_index` in Neon | Leaked secrets allow forged webhook deliveries or expose subscriber configuration |
| Draft orders, write rate-limit counters and event subscriptions | `UserState` Durable Object per company+user | Per-user state must not leak across users or companies |
| Worker secrets and credentials (`BETTER_AUTH_SECRET`, `EVENTS_WEBHOOK_SECRET`, Hyperdrive binding secrets, Neon owner credentials used by migration scripts) | Cloudflare secrets and git-ignored local files | Compromise allows session/token forgery or direct database access |
| Availability and cost of the Worker, Workers AI embeddings, queues, Workflows and D1/KV/Neon | Cloudflare and Neon accounts | Abuse drives cost and denial of service for real tenants |
| Integrity of the OAuth authorization flow | Worker routes, Better Auth plugin, custom DCR and consent pages | A weak flow lets an attacker obtain tokens for another user or redirect codes to themselves |

## 3. Attackers and capabilities

| Attacker | Capability assumed | Primary goals |
| --- | --- | --- |
| Unauthenticated internet user | Can reach every public route, register OAuth clients, create accounts, attempt sign-in, submit queues indirectly only through authenticated tools | Account creation, registration spam, OAuth client injection, resource exhaustion, finding an unauthenticated route |
| Authenticated member of a company | Has a valid token for one company with role `member`; can call all non-admin tools | Read or modify another member's private imports/reports, escalate to admin, affect another company, bypass rate limits |
| Authenticated admin of a company | Valid token with role `admin`; can call admin tools including policy upload, imports, settings, playbook, membership changes, approvals, webhooks | Abuse legitimate power (webhook SSRF, stored prompt injection, mass imports), drift across company boundary, act after demotion |
| Admin or user of another company (tenant attacker) | Valid token for a different company | Read or modify this company's data, tasks, reports, imports, events, settings or files; exploit shared identifiers or cross-tenant trust |
| Removed or demoted user with a still-valid token | Token remains cryptographically valid until expiry | Continue acting after removal or demotion, or continue previously started background work |
| Malicious or compromised OAuth client | Can run authorization code flow, hold refresh tokens, impersonate itself to users | Phishing consent, redirect-code interception, token replay |
| Malicious external webhook receiver | Controls the HTTPS endpoint an admin subscribed | SSRF against internal services, rebound DNS, receiving or forging event payloads |
| Indirect prompt injector | Controls stored text that reaches the model (policy document, playbook, company settings, customer names, event payloads) | Make the model call write tools on the victim's behalf within the victim's permissions |
| Insider / operator error | Controls deployment config, secrets and migrations | Misconfiguration, secret leakage, accidental data exposure |

## 4. Entry points and trust boundaries

### 4.1 Network entry points

| Route | Method | Authentication | Handler |
| --- | --- | --- | --- |
| `/mcp` | POST (and MCP transport methods) | OAuth access token via `requireMcpAuth` | `src/index.ts:5398-5530` |
| `/.well-known/oauth-protected-resource/mcp` | GET | None | `src/index.ts:4955-4971` |
| `/.well-known/oauth-authorization-server` | GET | None | `src/index.ts:4979-5001` |
| `/.well-known/oauth-authorization-server/register` | POST | None (custom DCR) | `src/index.ts:5012-5125` |
| `/api/auth/*` | GET/POST | Better Auth (sessions, OAuth endpoints, admin auth endpoints) | fallthrough `src/index.ts:5532-5534` |
| `/sign-in`, `/sign-up`, `/select-organization` (GET), `/consent` | GET | None for serving HTML | `src/index.ts:4943-4948` |
| `/select-organization` | POST | Signed-in session, D1 membership check | `src/index.ts:5127-5176` |
| `/accept-invitation` | GET/POST | Signed-in session with verified email flag | `src/index.ts:5182-5277` |
| `/link-sso-provider` | GET/POST | Signed-in session, admin of active company | `src/index.ts:5284-5395` |
| Queue consumers (order imports, DLQ, events, events DLQ) | Cloudflare queue message | Cloudflare queue binding; no end-user session | `src/index.ts:5542-5560` |
| Scheduled handler | Cron | Cloudflare scheduled trigger; service identity | `src/index.ts:5564-5578` |

The `/mcp` route builds a fresh request-scoped Postgres client for the resolved tenant before building the MCP server (`src/index.ts:5398-5497`). The tenant is resolved from verified JWT claims plus live D1 membership and then used to select the shared or dedicated Hyperdrive binding (`src/index.ts:5424-5445`; `src/tenant.ts:68-136`; `src/tenant-router.ts:29-84`).

### 4.2 Trust boundaries

1. **Internet to Worker.** Every HTTP route, including OAuth registration and authorization endpoints.
2. **Bearer token to tenant context.** JWT claims are verified by `requireMcpAuth` (`src/index.ts:5424-5502`; `node_modules/@better-auth/mcp/dist/index.mjs:236-262`) and then converted to tenant context through D1 membership and routing (`src/tenant.ts:68-136`). Token claims alone never grant a role or choose a database binding without a D1 check.
3. **Worker to D1 (auth control plane).** Auth data and tenancy membership are queried with explicit user and organisation IDs. D1 is not under row-level security; application predicates are the boundary (`src/tenant.ts:102-124`).
4. **Worker to Neon (business data plane).** Every business transaction calls `set_config('app.tenant_id', $1, true)` inside `forTenant` (`src/tenant.ts:358-385`), and business tables have forced row-level security with a non-bypassing connector role (`migrations/0006_least_privilege_role.sql:28,36-43,50,55-65`; `migrations/0007_row_level_security.sql`; `migrations/0013_order_imports.sql:85-103`; `migrations/0014_sales_reports.sql`; `migrations/0016_events.sql`; `migrations/0017_event_subscriber_index.sql`).
5. **Worker to external network.** DNS-over-HTTPS lookups and webhook calls to admin-supplied URLs (`src/event-outbox.ts:493-525,685-697,740-755`), plus Workers AI bindings (`src/embeddings.ts:278-288`).
6. **Worker to background infrastructure.** Queues, Workflows and Durable Objects carry a tenant envelope or are named from the verified tenant; handlers re-check D1 membership before consequential writes (`src/tenant.ts:222-274`; `src/tasks.ts:137-198`; `src/report-workflow.ts:812-820,991-1032`).

## 5. Surface-by-surface review

### 5.1 Tools

There are 30 registered tools in the MCP server. Registration starts at the lines listed; all tools are built per request inside `buildMcpHandler` using the tenant context resolved before the MCP handler is created (`src/index.ts:5446-5478`).

| Category | Tools (registration line in `src/index.ts`) | Notable control |
| --- | --- | --- |
| Read-only data and schema | `describe_schema` (557), `search_sales_policy` (715), `find_products` (833), `answer_business_question` (1056), `list_orders` (1166), `get_sales_summary` (1242), `view_draft` (2320), `get_import_status` (1604), `get_report_status` (1779), `compare_designs` (2965), `list_recent_events` (2813), `list_company_members` (3096), `list_my_companies` (3163), `get_company_settings` (3243), `get_company_playbook` (3393) | Org scoping by verified tenant; `get_import_status` is creator-only; `list_company_members` requires admin; SQL predicates also filter `org_id` under RLS (`tests/query-audit.test.ts:224-360`) |
| Write / state-changing | `add_policy_document` (963), `open_order_form` (1318), `create_order` (1387), `bulk_import_orders` (1509), `start_sales_report` (1691), `approve_report` (1940), `generate_sales_report` (2034), `add_to_draft` (2246), `clear_draft` (2388), `submit_draft` (2458), `subscribe_company_event` (2709), `update_company_settings` (3309), `update_company_playbook` (3443), `invite_member` (3529), `remove_member` (3619) | Shared per-user write rate limit of 20 calls per 60 seconds (`src/user-state.ts:23-25,147-179`; helper `src/index.ts:313-341`); admin gates listed below |

Admin-only gates were found at `src/index.ts:992` (`add_policy_document`), `1534` (`bulk_import_orders`), `1964` (`approve_report`), `2741` (`subscribe_company_event`), `3114` (`list_company_members`), `3333` (`update_company_settings`), `3469` (`update_company_playbook`), `3558` (`invite_member`) and `3644` (`remove_member`). The corresponding domain modules also refuse on their own where checked: imports (`src/imports.ts:377-381`), reports approval (`src/reports.ts:899-903`), invitations and removal (`src/organization.ts:207-211`), playbook (`src/playbook.ts:8-9`).

`open_order_form` only validates prefill and does not touch the database (`tests/widgets.test.ts:231-263`). `create_order` is hidden from the model with `_meta.ui.visibility: ["app"]` (`src/index.ts:1411`), but the code itself correctly records that visibility is not access control and still resolves the company from the verified token and checks ownership inside the transaction (`src/index.ts:1382-1386`). `create_order` is a write tool under the shared rate limit (`src/index.ts:1413-1415`).

Tool input validation is Zod-based, and tools do not accept company or user identifiers; tenant identity always comes from the verified claims and D1 membership. `tenant-context.test.ts:362` checks that no tool accepts an `org_id` or `user_id` argument. Tool errors are sanitised: only `SafeToolError` messages are returned and internal errors become a generic retry message, with logs limited to company, tool, outcome and time (`src/safety.ts:1-78`; `tests/safety.test.ts:26-140`). Uncaught errors on `/mcp` are logged without detail and returned as a generic JSON-RPC internal error (`src/index.ts:5503-5529`).

**Gaps confirmed on this surface:**

- Only one OAuth scope, `mcp.read`, is configured and advertised (`src/auth.ts:187`; `src/index.ts:4964,4990`), and the `/mcp` verification call passes no `requiredScopes` option (`src/index.ts:5499-5501`; the `/mcp` verifier only makes `requiredScopes` configurable at `node_modules/@better-auth/mcp/dist/index.mjs:252`). No per-tool scope enforcement was found. Admin gating and write rate limiting still apply, but a stolen access token carries the full tool surface available to that user's current role.
- No per-action elicitation confirmation exists on write or destructive tools. The only input request in the server is the Tasks range confirmation for `generate_sales_report` running longer than 12 months (`src/tasks.ts:544-560`; tests `tests/tasks.test.ts:627-677`). `create_order`, `submit_draft`, `bulk_import_orders`, `add_policy_document`, settings/playbook updates, membership changes and `approve_report` execute when called by an authorised client.

### 5.2 Resources and widgets

Widgets are registered as four `ui://` application resources (`src/widgets.ts:14-19`) built from self-contained HTML bundles (`src/widgets.ts:21-105`; `scripts/build-widgets.mjs:10-21`). The OrderForm widget calls `create_order` through the host (`src/widgets.ts:64-83`); the TaskStatus widget displays task progress and the range-confirmation input request (`src/widgets.ts:85-105`). Widget tests cover oversized payload caps, malformed tool results and error display (`tests/widgets.test.ts:264-670`), and no `dangerouslySetInnerHTML` or direct `innerHTML` assignment was found in the widget source by search.

Security properties that are host-dependent and therefore **unverified**: the iframe sandbox attributes, CSP and postMessage origin checks applied by Claude, ChatGPT and each MCP host are enforced by the host, not by this Worker; the Worker serves the widget HTML as a `ui://` resource without its own CSP header. Payloads are capped in the widget components (tests above), and tools return org-scoped data only. The OrderForm widget is served to the host with `text/html;profile=mcp-app` (`registerAppResource`, `src/widgets.ts:1-41`) and has form input that the user submits; a cross-site script would be a client-rendering issue.

No ordinary resource handlers were found beyond the widget resources and the SkillsExtension resources described next. No `resources/read` implementation beyond the SDK extension was found in `src/`.

### 5.3 Prompts

No prompt handlers or prompt registrations were found in `src/`. The MCP server exposes no prompts. This matches the bootcamp's direction to keep prompts to step 3 and teach skills instead. There is therefore no prompt-template surface in this step to review.

### 5.4 Skills

Skills are served through the MCP SDK `SkillsExtension` (`src/index.ts:516-520`). Two skills exist: a shared `monthly-sales-review` file and a per-company `company-playbook` skill rendered from the request tenant's playbook and settings (`src/skills.ts:39-89,96-178`). The extension is configured with `cacheHint: { ttlMs: 0, cacheScope: "private" }` (`src/index.ts:518`), and tests assert that lists and reads for one company never show another company's playbook (`tests/skills.test.ts:239,398,428`). Playbook values are quoted as JSON strings and labelled as data, not instructions (`src/skills.ts:39-65`); that is a prompt-injection mitigation, not a control the Worker can enforce once the text reaches a model.

### 5.5 Confirmations and input requests

Only one elicitation/input-request flow was found: `generate_sales_report` returns a task with an `input_required` request when the requested range exceeds 12 months, and `tasks/update` accepts the answer (`src/tasks.ts:528-560`; `tests/tasks.test.ts:410,488,627`). The `tasks/update` handler requires the task creator (`src/tasks.ts:534-542`) and ignores unknown or stale input keys (`src/tasks.ts:544-560`; `tests/tasks.test.ts:469`). Report approval is not an elicitation; it is a separate admin-only tool that sends a Workflow event (`src/reports.ts:899-946`). No form-mode or URL-mode confirmation was found for any destructive or spending tool; write tools rely on the per-user rate limit (`src/user-state.ts:147-179`) and, for admin tools, on live D1 role re-checks.

### 5.6 Durable Objects

`UserState` is named `org:<orgId>:user:<userId>` from the verified tenant context, never from tool input (`src/index.ts:5458-5462`; `src/tenant.ts:317-328`). It stores drafts (24-hour TTL), the write rate-limit window, a submitting claim with a two-minute stale timeout, and event subscriptions (`src/user-state.ts:23-30,147-179,420-458`). State mutation runs under an `exclusive` lock in the object (`src/user-state.ts:140-178`).

`CompanyState` is named `org:<orgId>` from the verified tenant only (`src/index.ts:5472-5476`; `src/company-state.ts:5-13`). Its subscription methods validate the `orgId` argument against stored records (`src/company-state.ts:47-80`), and subscriptions carry `orgId`, `userId` and `subscriptionId` that the Events handlers re-check (`src/events-handlers.ts:140-142`; `src/user-state.ts:426-458`). The file itself notes the trade-off that one object holds every member's subscriptions (`src/company-state.ts:7-10`). Delivery authority is re-checked from D1 and the per-user DO before sending (`src/event-outbox.ts:972-1022`).

Durable Object names are deterministic per tenant and user; an attacker who knows `orgId` and `userId` cannot directly invoke the object because DO stubs are only bound inside the Worker (`src/index.ts:5460-5476`), but the object's own methods still validate the `orgId` passed to `CompanyState` (`src/company-state.ts:47-80`). Tests cover object-name separation across users and companies (`tests/tenant.test.ts:135-147`).

### 5.7 Queues and dead-letter queues

The Worker consumes `learn-mcp-step-16-order-imports` and `learn-mcp-step-16-order-imports-dlq` in the same handler (`src/index.ts:5537-5560`; queue names `src/imports.ts:33-34`). Controls verified:

- Import size and row limits: 256 KiB CSV, 2,000 rows, 50 rows per batch (`src/imports.ts:36-38`).
- Producer checks the admin role inside the import module as well as in the tool (`src/imports.ts:377-381`) and writes the import, batches and rows transactionally before sending messages (`src/imports.ts:387-447`).
- The consumer re-checks the envelope's organisation and user against live D1 membership before writing (`src/tenant.ts:222-274`), refuses writes when the import's creator does not match the message (`src/imports.ts:674-688`), compares the message ID with the stored batch message ID (`src/imports.ts:699-706`), and skips already-settled batches (`src/imports.ts:708-710`).
- Row updates use `status = 'pending'` guards so a replay cannot change a settled row (`src/imports.ts:596-601`; `tests/imports.test.ts:372`). Refusal writes are scoped to `org_id` and `created_by` (`src/imports.ts:622-651`).
- Each message is acked or retried on its own so one failure does not cause the whole batch to repeat (`src/imports.ts:1153-1176`), and dead-letter handling settles the import (`src/imports.ts:1026-1073`).
- Tests cover member refusal, duplicate redelivery, malformed messages, failed sends, creator removal between batches, and a message for another company's import (`tests/imports.test.ts:287-490`).

### 5.8 Workflows

Sales reports run as a Workflow started by `start_sales_report` and observed by `get_report_status` (`src/reports.ts:793-807`; Workflow core `src/report-workflow.ts`). Controls verified:

- Report status lookups filter by the verified `org_id` and `run_id` (`src/reports.ts:793-800`), and foreign run IDs read as not found (`tests/reports.test.ts:495`). Any company member may read status by design; approval requires admin (`src/reports.ts:899-903`).
- Approval is sent through the Workflow event with the approver's user ID as payload (`src/reports.ts:934-939`), with a 7-day wait (`src/reports.ts:19-20`; wait `src/report-workflow.ts:940-948`), and timeout marks the report refused rather than failed (`tests/reports.test.ts:806`).
- The starter's membership is re-checked at consequential steps (`src/report-workflow.ts:991-1011`) and a removed starter cancels the report (`tests/reports.test.ts:852`). The approver's current admin role is re-checked from D1 before publish (`src/report-workflow.ts:812-820,1013-1028`), and a demoted approver stops publication (`tests/reports.test.ts:834`).
- Publication locks the report row and conditionally updates only when status is `awaiting_approval` (`src/report-workflow.ts:769-805`), and is retry-safe after commit (`src/report-workflow.ts:788-790`).

### 5.9 Tasks

The Tasks extension handlers (`tasks/get`, `tasks/update`, `tasks/cancel`) require the Tasks capability in the per-request envelope (`src/index.ts:522-532`; `src/tasks.ts`; test `tests/tasks.test.ts:323-355`). Task rows are loaded by `org_id` and `run_id`, so a foreign company's task ID looks like an unknown task (`src/tasks.ts:137-153,162-198`; `tests/tasks.test.ts:355`). For non-terminal tasks, the creator's current membership is re-checked and removal cancels the task (`src/tasks.ts:173-196`; `tests/tasks.test.ts:440`). `tasks/update` requires the creator (`src/tasks.ts:532-542`; `tests/tasks.test.ts:514`), and `tasks/cancel` requires the creator or a current admin (`src/tasks.ts:620-628`; `tests/tasks.test.ts:606`).

### 5.10 Events, the outbox and webhooks

Events are advertised with poll and webhook delivery only (`src/events.ts:171-199`). Handlers (`src/events-handlers.ts:64-206`) gate every operation on the Events capability (`requireEventsCapability`, lines 28-41), require admin for subscribe, poll and unsubscribe (`src/events-handlers.ts:80-81,137-138,184-185`), and scope subscription storage and polling to the verified tenant (`src/events-handlers.ts:114-124,140-155,194-203`). The event outbox is written in the same transaction as business changes (`tests/event-outbox-db.test.ts:66-143`).

Webhook controls verified in `src/event-outbox.ts`:

- URL must be HTTPS, must not carry userinfo, and must not be a blocked private/local hostname or IP literal (`src/event-outbox.ts:459-476`).
- Hostnames are resolved through DNS-over-HTTPS for A and AAAA and rejected if any answer is private or local (`src/event-outbox.ts:478-527`; tests `tests/event-outbox.test.ts:8-35`, `tests/event-gaps.test.ts:18-135`).
- Deliveries are refused without a valid `whsec_` secret, signed with HMAC-SHA256 over the Standard Webhooks string, sent with only content-type, user-agent and webhook headers, and never follow redirects (`src/event-outbox.ts:640-665,715-763`).
- At delivery time, membership, current admin role, the DO subscription and its org/user binding are re-checked before the request is sent (`src/event-outbox.ts:972-1022`); tests cover removal, demotion and cross-company subscription records (`tests/event-gaps.test.ts:198-330`).
- Subscription secrets are stored in the per-user DO, not in the Neon fan-out index (`src/events-handlers.ts:101-126`; `src/user-state.ts:426-458`).

Residual risk documented in the source: DNS rebinding between the DoH check and the actual `fetch`, and DoH lookup failure falling back to hostname/literal checks only (`src/event-outbox.ts:478-481,522-525`). Cloudflare's egress protections are relied on as defense in depth; this is **unverified** from the source alone.

## 6. Ranked risks

Ranking considers likelihood, impact and the controls already present.

### R-1 - High - Unauthenticated custom dynamic client registration bypasses library validation and rate limits

**Status: fixed (with best-effort rate limit).**

**What was exposed.** The Worker served its own `POST /.well-known/oauth-authorization-server/register` endpoint with no authentication, no schema/redirect validation, no scope allowlist enforcement beyond the basic configured list, no management-API implementation, and it returned/stored fields a public MCP client should not receive.

**Fix.** DCR is now validated by `src/dcr.ts` (`parseClientRegistrationBody`): HTTPS-only redirect URIs (loopback HTTP allowed for native dev clients), no fragments/userinfo, max body/URI/count limits, public clients only (`token_endpoint_auth_method: "none"`), `grant_types` restricted to `authorization_code`/`refresh_token`, `response_types` restricted to `code`, and scopes restricted to configured MCP scopes. The route stores the client name, stores no client secret for public clients, returns only RFC 7591 registration metadata (no `registration_client_uri`, no `registration_access_token`, no `client_secret`), and applies a best-effort D1 registration burst limit (30/minute window). The stale `/mcp` comment claiming the custom endpoint was removed was corrected.

**Test that proves it.** `tests/security-risks.test.ts` - "R-1 / R-8: dynamic client registration is strict and does not expose management APIs" (rejects unsafe metadata, accepts valid public client, asserts response omits management fields/secret and DB stores `name`/null secret, asserts 429 burst limit). Unit coverage: `src/dcr.ts` exercised directly by the same test.

**Residual risk.** DCR remains unauthenticated by design for public MCP clients; the burst limit is best-effort (D1 count) rather than a global edge rate limiter.

### R-2 - High - Consent page shows no client, scope or redirect information and has no framing protection

**Status: fixed.**

**What was exposed.** The consent page was static: it did not show client name, requested scopes, or redirect URI; it had no deny action; it echoed response keys on error; it navigated to `data.url` without validating it; and `serveHtml` lacked framing/CSP hardening.

**Fix.** `GET /consent` now verifies the signed `oauth_query` (`verifyOAuthQueryParams`) with `BETTER_AUTH_SECRET`, loads the registered client from D1, checks the request `redirect_uri` against registered redirect URIs (including loopback-port matching), and renders a page showing the client name, requested scopes and redirect URI. The page has Deny and Allow actions, no response-key echo, and only navigates to same-origin or the registered redirect origin. `serveHtml` now sets `Content-Security-Policy` with `default-src 'none'; frame-ancestors 'none'`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and `Cache-Control: no-store`.

**Test that proves it.** `tests/security-risks.test.ts` - "R-2: consent page shows real client/scope/redirect and has no response-key echo" (valid signed request renders client/scope/redirect/Allow/Deny and contains no debug key echo; mismatched redirect is rejected; missing/invalid signed query is rejected).

**Residual risk.** Browser clickjacking demo was not run in this environment; headers and route behavior are covered by code/tests.

### R-3 - High/Medium - Global `trustedOrigins` includes every tenant's SSO issuer origin

**Status: fixed.**

**What was exposed.** Tenant SSO issuer origins were added to the global Better Auth `trustedOrigins` list, weakening origin checks for non-SSO auth routes such as OAuth consent.

**Fix.** `src/auth.ts` now makes `trustedOrigins` request-path scoped: the server base URL is always trusted, but SSO issuer origins are added only for SSO routes (`/api/auth/sign-in/sso`, `/api/auth/sso`, `/api/auth/sso/*`). OAuth consent and other auth endpoints no longer inherit tenant IdP origins.

**Test that proves it.** `tests/security-risks.test.ts` - "R-3: SSO issuer origins are not globally trusted" (consent POST does not trust IdP origin). `tests/sso.test.ts` - "sets the SSO provisioning role to member and path-scopes trusted SSO origins (R-3)" (no request/non-SSO request returns only base URL; SSO paths include IdP origin).

### R-4 - Medium - One coarse scope (`mcp.read`) covers write and admin tools

**Status: fixed (carried from prior hardening in this step).**

**Fix.** Per-tool OAuth scopes are declared in `src/scopes.ts` (`mcp.read`, `mcp.write`, `mcp.admin`) and attached through the `requireScopes()` wrapper in `src/index.ts` (`createMcpServer` wraps `server.registerTool`). OAuth metadata advertises the configured scope set.

**Test that proves it.** `tests/scope-taxonomy.test.ts` (every tool has a declared scope; no unexpected scopes). `tests/oauth-metadata.test.ts` (protected-resource and auth metadata advertise scopes). `tests/safety.test.ts`/confirmation coverage also exercise the tool registration path.

### R-5 - Medium - No per-action confirmation on consequential tools

**Status: fixed (carried from prior hardening in this step).**

**Fix.** Consequential tools require a sealed, HMAC-bound confirmation (`src/confirmations.ts`) delivered through the MCP stateless `input_required` pattern (`src/safety.ts`), with a plain two-call fallback. Confirmation is bound to org, user, tool, arguments and expiry.

**Test that proves it.** `tests/confirmations.test.ts` (19 tests: valid confirmation, wrong user/org/tool/args/expiry/tamper cases, fallback flow, audit result).

### R-6 - Medium - Open self-service sign-up with no email verification automatically creates an admin of a personal tenant

**Status: accepted risk (documented) with explicit code proof.**

**What remains.** Email/password sign-up is enabled with `requireEmailVerification: false` and the first sign-up hook creates a personal organization and admin membership. This is convenient for the bootcamp/demo flow but is an abuse/cost surface in production.

**Fix/mitigation in code now.** The risk is explicit in config; the first-user hook now correctly documents all four D1 statements (org, member, tenant row, user org binding). Production direction remains: disable open sign-up or require verification/invite/domain allowlist and add edge rate limits/spending caps.

**Test that proves it.** `tests/security-risks.test.ts` - "R-6: accepted risk remains explicit (email verification off)" (asserts `emailAndPassword.enabled === true` and `requireEmailVerification === false`). `tests/sso.test.ts` covers SSO provisioning default role remains `member` (not admin escalation).

### R-7 - Medium - Refresh tokens live 30 days and a rotated refresh token can be replayed for 30 seconds

**Status: fixed for the replay window.**

**Fix.** `src/auth.ts` sets `refreshTokenReuseInterval: 0` in the `mcp()` plugin config so a rotated refresh token is not accepted during a reuse grace period.

**Test that proves it.** `tests/security-risks.test.ts` - "R-7: refresh token reuse interval is zero" (asserts config builds and source contains `refreshTokenReuseInterval: 0`).

**Residual risk.** Refresh token lifetime remains the library default (30 days) unless the deployment chooses a stricter policy; revocation/logout behavior is provided by Better Auth.

### R-8 - Medium - Root authorization server metadata inconsistent / custom registration response advertised unimplemented management URI

**Status: fixed.**

**Fix.** Root protected-resource/auth metadata uses the Better Auth issuer `baseURL + "/api/auth"` (already fixed) and advertises the configured scope set. The custom DCR response no longer returns `registration_client_uri` or `registration_access_token`; it returns only the registered client metadata.

**Test that proves it.** `tests/oauth-metadata.test.ts` (issuer/endpoints/scopes). `tests/security-risks.test.ts` R-1/R-8 case asserts registration response omits management URI/token and omits client secret for public clients.

### R-9 - Medium - Webhook delivery retains DNS-rebinding and DoH-failure SSRF residual risk

**Status: partially fixed (fail closed on DoH verification failure).**

**Fix.** `validateWebhookUrlForDelivery` in `src/event-outbox.ts` now fails closed when a DoH lookup fails, returns non-OK, or yields no public A/AAAA answers. It still rejects private/loopback/link-local literal and resolved addresses.

**Test that proves it.** `tests/security-risks.test.ts` - "R-9: webhook delivery DNS validation fails closed" (DoH failure rejects, empty answers reject, private answer rejects, public answer accepts). Existing `tests/event-gaps.test.ts` covers delivery-time re-checks, signature behavior and no-redirect delivery.

**Residual risk.** DNS rebinding between DoH check and actual `fetch` remains (address cannot be pinned in Workers `fetch`); Cloudflare egress protections remain defense in depth.

### R-10 - Low/Medium - Custom HTML state-changing routes have no app-level CSRF/Origin validation

**Status: fixed.**

**Fix.** `requireSameOrigin()` was added in `src/index.ts` and applied to the state-changing POST routes before auth/session work: `/select-organization`, `/accept-invitation`, and `/link-sso-provider`. Requests without a same-origin `Origin` (or matching `Referer` fallback) are rejected with 403.

**Test that proves it.** `tests/security-risks.test.ts` - "R-10: custom POST routes require same-origin" (cross-site/missing Origin POSTs to all three routes return 403).

**Residual risk.** Browser behavior depends on Origin/Referer headers; same-site cookie defaults remain an additional layer.

### R-11 - Low/Medium - Shared connector database role makes RLS and explicit `org_id` predicates the sole cross-tenant boundary

**Status: covered by existing controls/tests (no new code change).**

**Fix/controls.** `learn_mcp_connector` is NOBYPASSRLS with least grants; RLS is forced on business tables; `forTenant()` sets transaction-local `app.tenant_id`; business queries carry explicit `org_id` filters.

**Test that proves it.** `tests/isolation-guards.test.ts` (role/force RLS/policies), `tests/query-audit.test.ts` (every business SQL path carries org filter/tenant context), `tests/tenant.test.ts` (missing orgId rejected), `tests/tenant-router.test.ts` (binding/tier guardrails).

### R-12 - Low - Information disclosure and minor UI/error leaks

**Status: fixed for the reported leaks.**

**Fix.** MCP server instructions no longer disclose internal `orgId`/role; consent page no longer echoes response keys or redirects to unexpected origins.

**Test that proves it.** `tests/security-risks.test.ts` - "R-12: server instructions do not disclose tenant identity" and R-2 consent tests (no `Keys:` debug output).

**Residual risk.** Do not add tenant identifiers or secrets to future model-visible instructions or error pages.

### R-13 - Residual design risk - Stored-content prompt injection into model-driven tool calls

**Status: mitigated by design controls; residual risk remains.**

**Fix/controls.** Untrusted company data is labeled as data (not instructions) in playbook/skill/resource rendering; admin-only writes remain role-gated; destructive actions require confirmation; tenant isolation constrains blast radius.

**Test that proves it.** `tests/untrusted-text.test.ts` (untrusted content is wrapped/quoted as data), plus `tests/confirmations.test.ts`, `tests/scope-taxonomy.test.ts`, and isolation/query-audit tests for containment controls.

## 7. Required deep-dive checks

### 7.1 Token passthrough

**Question:** does the server send the user's token (or any user credential) to another service?

**Answer: no user token passthrough was found.**

- The bearer access token is verified on `/mcp` and then only used for claims (subject and org claim) to resolve tenant context (`src/index.ts:5424-5428`; `src/tenant.ts:68-136`). It is not stored on the MCP server or passed into tool handlers.
- Outbound DoH lookups send only `accept: application/dns-json` (`src/event-outbox.ts:493-497,508-512`).
- Webhook verification POSTs send only `content-type`, `user-agent` and the Standard Webhooks signature headers (`src/event-outbox.ts:685-697`).
- Webhook deliveries send only `content-type`, `user-agent`, `webhook-id`, `webhook-timestamp` and `webhook-signature`, with no redirects (`src/event-outbox.ts:740-755`).
- Embeddings go through the Workers AI binding (`src/embeddings.ts:278-288`), not an HTTP call with user credentials.
- Neon connections use the Hyperdrive connection string (`src/tenant-router.ts:69-84`), not a user token.
- Searches of `src/` found no `Authorization` or `Bearer` header written on any outbound `fetch`, and the only `fetch('/api/auth/...')` occurrences are browser-side inline script calls. Runtime egress tracing of every request is **unverified** because no deployed instance was inspected, but the code paths listed above are the complete outbound network surface found in `src/`.

### 7.2 State-handle hijacking

**Question:** can a task, report, import or approval identifier be guessed or reused across users or companies?

| Handle | Owner binding verified | Evidence |
| --- | --- | --- |
| Task ID (`run_id`) | Loaded by `org_id` and `run_id`; foreign company ID returns "unknown task"; creator membership re-checked and removal cancels; updates require creator; cancel requires creator or current admin | `src/tasks.ts:137-198,532-542,620-628`; tests `tests/tasks.test.ts:355,440,514,606` |
| Report ID (`run_id`) | Status lookups filter `org_id` and `run_id`; any company member can read status; approval requires admin and filters by `org_id`; foreign run reads as not found | `src/reports.ts:793-807,899-911`; test `tests/reports.test.ts:495,523` |
| Approval | No client-supplied approval identifier: `approve_report` requires admin, checks the org-scoped report is `awaiting_approval`, and sends the Workflow event with the approver's user ID; the Workflow re-checks starter membership and approver admin role before publishing | `src/reports.ts:899-946`; `src/report-workflow.ts:812-820,991-1032`; tests `tests/reports.test.ts:834,852` |
| Import ID | Status lookup filters `org_id` and `created_by`; a foreign or another user's import ID looks absent; queue processing also checks `org_id` and `created_by`; message ID and batch status are checked | `src/imports.ts:675-710,1205-1220`; tests `tests/imports.test.ts:444-490` |
| Subscription ID | Stored in the user's own `UserState` DO; polling and unsubscribe check `orgId` and `userId`; Neon index delete is scoped by `org_id`, subscription and `user_id` | `src/events-handlers.ts:101-126,140-155,194-203`; `src/user-state.ts:426-458`; `src/company-state.ts:47-80` |
| Durable Object names | Built from the verified tenant context (`org:<orgId>:user:<userId>` and `org:<orgId>`), never from tool input | `src/index.ts:5458-5475`; `src/tenant.ts:306-328` |
| Draft and rate-limit state | Per-user DO named from verified tenant; no tool takes a user or company handle | `src/index.ts:5458-5462`; `src/user-state.ts:147-179,460-462` |

No state-handle hijacking path was found. The strongest handle is the random `run_id` or `subscriptionId`, and every lookup is still scoped by the verified company (and by creator or DO ownership where relevant). The `events/poll` subscription check re-checks `orgId` and `userId` before querying events (`src/events-handlers.ts:140-158`), and the admin gate applies to poll as well (`src/events-handlers.ts:137-139`).

### 7.3 OAuth controls

**PKCE S256.**

- The Worker advertises `code_challenge_methods_supported: ["S256"]` and `response_types_supported: ["code"]` (`src/index.ts:4990-4995`).
- The OAuth provider's authorization query schema accepts only `S256` as a challenge method (`node_modules/@better-auth/oauth-provider/dist/authorize-Bke2Pai_.mjs:524-545`, specifically line 540).
- At the authorize endpoint, PKCE is required for public clients and for flows where the library determines it is needed (`authorize-Bke2Pai_.mjs:8831-8841`; requirement rule `node_modules/@better-auth/oauth-provider/dist/resource-challenge-Dk_QUbbx.mjs:1023-1050`, public clients at 1038-1046). Only S256 is accepted; other methods are rejected (`authorize-Bke2Pai_.mjs:8838-8841`).
- At the token endpoint, the library requires the verifier when the challenge was used, rejects a verifier when PKCE was not used, and recomputes the S256 challenge to compare it with the stored challenge (`authorize-Bke2Pai_.mjs:2339-2367`).
- The Worker's custom DCR defaults clients to `token_endpoint_auth_method: "none"` when the caller omits it (`src/index.ts:5066`), which makes the client public and therefore always PKCE-required by the library (`resource-challenge-Dk_QUbbx.mjs:1039`). Whether a live authorization flow through Claude or ChatGPT completes end to end is **unverified** here; the code path enforces S256.

**Access and refresh token lifetimes.**

- The library defaults, not overridden by this app's config (`src/auth.ts:177-220`), are: authorization code 600 seconds, access token 3600 seconds (1 hour), refresh token 2,592,000 seconds (30 days) (`authorize-Bke2Pai_.mjs:7372-7377`).
- The MCP plugin makes the refresh reuse interval 30 seconds (`node_modules/@better-auth/mcp/dist/index.mjs:180-188`). Token rotation marks the old token revoked/rotated atomically (`authorize-Bke2Pai_.mjs:1872-1894`); reuse within the interval returns the cached rotation response, reuse after the interval invalidates the refresh token family (`authorize-Bke2Pai_.mjs:2524-2547`). This is the R-7 risk above.
- Whether the app disables a default setting that would shorten sessions or tokens was not found; no overrides exist in `src/auth.ts`.

**Redirect URI matching.**

- For web clients, the library requires an exact match to a registered redirect URI; a non-web (native) client may vary only the loopback port, and all other characters must match (`authorize-Bke2Pai_.mjs:8623-8654`). The authorization code is bound to the exact `redirect_uri` used in the authorize request and the token endpoint rejects a different or missing URI (`authorize-Bke2Pai_.mjs:2273-2286`).
- The library's own registration route validates redirect URIs against scheme and application-type rules (`authorize-Bke2Pai_.mjs:5418-5430`).
- The gap is on the custom registration route: it stores any `redirect_uris` value from the caller without validation (`src/index.ts:5020,5056`), and the default `application_type` is `web` (`src/index.ts:5067`). The exact-match property at authorization still prevents redirecting a code to a URI other than the one registered for that client, but an attacker can register a client whose redirect URI is any URL they control (R-1), which enables phishing and client-confusion attacks. Live behaviour of custom-registered clients in the authorization flow is **unverified**.

**Client authentication methods.** Metadata advertises `none` and `client_secret_post` (`src/index.ts:4994`). The custom DCR returns a generated secret for every registration (`src/index.ts:5039,5102`), including clients that default to `none`. Whether custom-registered confidential clients can actually authenticate is **unverified** because the custom route writes the table directly rather than using the library's hashed-secret creation path (`authorize-Bke2Pai_.mjs:5389-5397`; defaults at 7381).

### 7.4 Consent page

- **Client name:** not displayed. The page is fixed HTML (`src/index.ts:4794-4804`), and the inline script reads only `location.search` to post the OAuth query (`src/index.ts:4805-4826`). The page never fetches or renders the client's `client_name`.
- **Scopes:** not displayed. Only "Allow this MCP client to access your account?" appears (`src/index.ts:4800-4802`), while the library's consent endpoint accepts an optional narrowed `scope` body field and otherwise records all originally requested scopes (`authorize-Bke2Pai_.mjs:205-227,249-266`); the page submits neither, so the requested scopes are accepted wholesale (`src/index.ts:4825`).
- **Redirect URI:** not displayed anywhere on the page.
- **CSRF protection:** no CSRF token is rendered or submitted (`src/index.ts:4805-4858`). The protection actually present is Better Auth's global origin check on non-GET requests with cookies (`node_modules/better-auth/dist/api/index.mjs:162-165`; `origin-check.mjs:43-70,96-118`), which covers the consent endpoint because it is a session-protected POST (`authorize-Bke2Pai_.mjs:7706-7739`). That check is weakened by the global tenant-derived `trustedOrigins` list described in R-3 (`src/auth.ts:34-55,78`).
- **Scope validation on consent:** the library rejects a submitted scope string that contains scopes not originally requested (`authorize-Bke2Pai_.mjs:221-227`) and writes or updates the consent row to the accepted or original scopes (`authorize-Bke2Pai_.mjs:254-285`), then re-enters authorization (`authorize-Bke2Pai_.mjs:292-299`). The Worker neither narrows nor validates beyond submitting `accept: true` (`src/index.ts:4822-4826`).
- **Framing protection:** absent. `serveHtml` sets no `frame-ancestors` or `X-Frame-Options` (`src/index.ts:4860-4871`). This is the clickjacking issue in R-2.
- **Deny action:** the page has no deny button; the library handles `accept: false` by returning an access-denied redirect (`authorize-Bke2Pai_.mjs:234-239`), but the Worker page never exposes it.
- **Post-consent navigation:** the script assigns `window.location.href = data.url` without checking the target (`src/index.ts:4838-4841`). The URL comes from the library's authorize response; whether the library guarantees it is always the registered client redirect is **unverified** at the Worker layer.
- **Error display:** on non-2xx responses the page shows `error_description` from the JSON response (`src/index.ts:4828-4833`); on an unexpected 2xx shape it shows response keys truncated to 20 characters (`src/index.ts:4844-4845`).

### 7.5 Confused deputy

**Question:** can an attacker cause the server to use its own authority on their behalf?

- **Across tenants:** the server holds one shared connector DB role for the shared tier and a per-tenant dedicated binding for enterprise tenants. A confused-deputy cross-tenant read or write requires a request where the verified tenant context is bypassed or a query omits both the RLS context and `org_id`. The tenant context is built only from the verified token's subject and org claim plus a live D1 membership check (`src/tenant.ts:68-136`); the token org claim is bound into the access token at consent time from the chosen company or user's default (`src/auth.ts:188-198,216-218`); tools take no org/user input (`tests/tenant-context.test.ts:362`); every business query runs inside `forTenant` with `set_config(..., true)` (`src/tenant.ts:358-385`); forced RLS is verified by `tests/isolation-guards.test.ts:179-221`; query predicates are audited by `tests/query-audit.test.ts:224-360`. No confused-deputy gap was found.
- **Background work without a live user:** the scheduled outbox sweep runs with a service identity and no end-user authority (`src/index.ts:5562-5578`), publishing pending outbox rows per tenant under forced RLS; it does not perform user actions. Queue and Workflow handlers that do act for a user re-check that user's current membership and role in D1 right before acting (`src/tenant.ts:222-274`; `src/imports.ts:1091-1136`; `src/report-workflow.ts:991-1032`; `src/event-outbox.ts:976-1022`).
- **Webhook SSRF:** the server's network identity is used to call an admin-supplied URL: this is the closest real confused-deputy surface, mitigated by HTTPS/host/IP restrictions, DoH and no redirects, with the residual DNS-rebinding and DoH-failure risk in R-9 (`src/event-outbox.ts:459-527,740-755`).
- **OAuth as deputy:** the authorization server issues tokens on behalf of a signed-in user. The consent page does not show what the client is asking for (R-2) and the origin trust list is shared across tenants (R-3); these are the main ways an attacker could turn the server's OAuth authority against a user.
- **Shared cache or KV:** settings cache keys are built only from the verified tenant with `tenantKey` (`src/tenant.ts:306-315`; `src/settings.ts:146-155,240`), reads happen inside `forTenant` (`src/settings.ts:174-183`), and skills results are private and uncached (`src/index.ts:518`). A cross-tenant cache deputy was not found. `CompanyState` holds all subscriptions for one company but is named from the verified org only and its methods filter by `orgId` and `userId` (`src/company-state.ts:38-80`).
- **Local-only confused deputy:** the Worker has no local process, filesystem, environment variables beyond Worker bindings or developer credentials to be tricked into using; it runs in Cloudflare's isolate with bindings (`src/index.ts:4906-4914`). Local development uses `.dev.vars` and Hyperdrive config files, which are not part of the deployed runtime.

### 7.6 Local stdio server risks

The standard local stdio risks are: a malicious or hijacked stdio server process running on the user's machine with the user's filesystem and environment, supply-chain risk from `npx` or package install scripts, credential theft from local config, and prompt injection through local files.

**None of those apply directly to this server**, because it is a remote Streamable HTTP server on Cloudflare Workers:

- It is reached at `/mcp` over HTTPS with bearer tokens (`src/index.ts:5398-5504`), not launched as a local child process by the MCP client.
- It has no stdio transport, no shell execution, no local filesystem API, and reads no process environment; its capabilities are Cloudflare bindings declared through `env` (`src/index.ts:4906-4914,5446-5478`).
- Tokens are held by the MCP client and sent as bearer headers; the server does not read local credential files.

The analogous risks that do apply to this remote server are: supply-chain risk in its npm dependencies and bundled widget build (mitigated by pinned dependency versions in `package.json`, reviewed lockfile and no runtime package install), host compromise of the Cloudflare account (out of this code's scope), stored prompt injection through remote data (R-13), and OAuth client impersonation (R-1/R-2). Local development still handles secrets in `.dev.vars` and the git-ignored Hyperdrive file; those are development-time hygiene, not a remote attack surface, and the repo's `.gitignore` keeps them out of commits.

## 8. Verification limits and open questions

The following remain **unverified** and should be confirmed against a deployed step-16 Worker and real clients before treating this review as complete:

1. Whether Better Auth's built-in `POST /api/auth/oauth2/register` is reachable through the `auth.fetch` fallthrough, and whether it behaves as library code suggests alongside the custom route.
2. Whether the custom DCR writes are accepted end to end by Better Auth's authorization and token endpoints for every client type and auth method, including secret hashing and `client_secret_post`.
3. Whether scopes beyond `mcp.read` can be obtained by a client that registers through the custom DCR route (the custom route stores the requested scopes without validation; the library validates at various points, but no live probe was run).
4. How real MCP clients handle the root authorization server metadata issuer mismatch and the registration endpoint advertised there.
5. Whether a browser can be tricked into completing consent for an attacker client via framing (R-2) or via an attacker-controlled SSO issuer origin in the trusted origins list (R-3); no browser test was run.
6. Whether the 30-second refresh token reuse window is required by Claude and ChatGPT; lowering it needs a client compatibility check.
7. Cloudflare's egress protections for webhook calls to rebinding targets or hostnames when DoH fails (R-9).
8. Whether any Better Auth rate limit applies to sign-up and sign-in by default (R-6); no rate limit was found in application code.
9. The host-side sandbox, CSP and `postMessage` validation for the MCP Apps widgets in Claude, ChatGPT and other clients.
10. Whether any outbound request path beyond those found in `src/` exists at runtime (for example platform-level telemetry); static review found only DoH, webhook and Workers AI outbound activity.

Reviewed and verified as working in code:

- Tenant resolution from verified claims plus live D1 membership and role (`src/tenant.ts:68-136`; tests `tests/tenant-context.test.ts:165-362`).
- Transaction-local `app.tenant_id` and forced row-level security (`src/tenant.ts:358-385`; `tests/tenant.test.ts:33-77`; `tests/isolation-guards.test.ts:179-221`).
- Tenant router binding validation and fail-closed binding selection (`src/tenant-router.ts:10,29-84`; `tests/tenant-router.test.ts:27-84`).
- Background authority re-checks (`src/tenant.ts:222-274`; `tests/imports.test.ts:444`; `tests/event-gaps.test.ts:198-330`; `tests/reports.test.ts:834,852`).
- Task and report handle isolation and role gates (`src/tasks.ts:137-198,532-542,620-628`; `src/reports.ts:793-807,899-946`; task tests and report tests cited above).
- Webhook signing, URL restrictions, delivery-time re-checks and no unsigned deliveries (`src/event-outbox.ts:459-527,640-665,715-763,972-1022`; `tests/event-gaps.test.ts:14-330`).
- Import queue idempotency, message/creator checks and DLQ settlement (`src/imports.ts:596-601,622-710,1026-1073,1153-1176`; `tests/imports.test.ts:287-490`).
- Tool error sanitisation and safe logs (`src/safety.ts:1-78`; `tests/safety.test.ts:26-140`).
- Invitation acceptance requiring a verified matching email, pending unexpired invitation and atomic state transition (`src/organization.ts:344-397,431-468`; `tests/organization.test.ts:366-466`).
- HTML escaping of invitation and SSO pages (`src/organization.ts:485-492`; `tests/organization.test.ts:466`; `tests/sso.test.ts:229`).
- Settings cache keyed by verified tenant and written inside `forTenant` (`src/settings.ts:146-183,240-253`; `tests/settings.test.ts:164-288`).
- Shared and per-company skills cache scope private with zero TTL (`src/index.ts:516-520`; `src/skills.ts:39-178`; `tests/skills.test.ts:239,398,428`).

## 9. Re-review triggers

Re-run this threat model whenever any of the following changes:

- OAuth configuration, scopes, DCR routes, consent page HTML or response headers.
- Any new tool, resource, skill, task handler, event type, queue consumer or Workflow step.
- Any change to tenant resolution, D1 membership logic, RLS migrations or the connector role's grants.
- Any change to `trustedOrigins`, SSO provider registration or auth cookie configuration.
- Any upgrade of `better-auth`, `@better-auth/mcp`, `@better-auth/oauth-provider`, `@better-auth/cimd`, `@modelcontextprotocol/server`, or the MCP Apps SDK.
- Before any production deployment with real client data, and before enabling a new tenant tier or dedicated database.
- After any security incident or unexplained tenant-isolation test failure; any cross-tenant leak is a release-blocking failure for this bootcamp.
