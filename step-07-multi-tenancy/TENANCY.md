# Step 07: Multi-tenancy decision record

**Status:** Accepted for the Stockroom sales assistant
**Date:** 2026-12-18
**Scope:** tenant isolation, data routing, tenant context, company lifecycle and per-company settings for `learn-mcp-step-07`

## Sources

- Neon, [Multitenancy](https://neon.com/docs/guides/multitenancy)
- Book lessons:
  - [18.9 How does one connector serve many companies?](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/what-a-tenant-is/)
  - [18.10 Which company is this request for?](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/where-the-tenant-comes-from/)
  - [18.12 What can still leak after the token is checked?](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/what-else-carries-the-company/)
  - [18.14 How does a company come in, change and leave?](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/a-companys-life/)
  - [19.7 Shared tables, or a database per company?](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/three-ways-to-keep-data-apart/)
  - [19.9 What if the last call's company is still set?](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/one-company-per-transaction/)
  - [19.11 How does each company keep its own rules and data?](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/each-companys-own-rules-and-data/)
  - [19.12 How do you prove the data stays apart?](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/proving-the-data-stays-apart/)
- Cloudflare Hyperdrive:
  - [Connection lifecycle](https://developers.cloudflare.com/hyperdrive/concepts/connection-lifecycle/)
  - [Connection pooling](https://developers.cloudflare.com/hyperdrive/concepts/connection-pooling/)
  - [Connect to Neon](https://developers.cloudflare.com/hyperdrive/examples/connect-to-postgres/postgres-database-providers/neon/)
- Current implementation:
  `migrations/0006_least_privilege_role.sql`,
  `migrations/0007_row_level_security.sql`,
  `migrations/0008_company_settings.sql`,
  `migrations/d1/0002_tenants.sql`,
  `src/tenant.ts`, `src/tenant-router.ts`, `src/db.ts`,
  `src/settings.ts`, `src/organization.ts`,
  `src/index.ts`, `src/safety.ts`, `src/auth.ts`,
  `cloudflare.config.ts`, `scripts/migrate-tenants.ts` and `tests/`.

## Decision

- **Most companies (shared tier):** shared schema in the shared Neon database
  with **forced row-level security (RLS)**.
- **Enterprise tier:** a dedicated Neon database/project (`stockroom_enterprise`),
  its own least-privilege connector role, its own Hyperdrive config with query
  caching disabled, and the same numbered migrations.
  - `src/tenant-router.ts` chooses the right database behind one data layer.
    Tools never branch on tier.
- **Schema per tenant:** not chosen for Stockroom. It adds catalog and migration
  overhead without the isolation or backup benefits of a dedicated database.

Book lesson 19.7 says to start companies on shared tables with RLS and move a
company out only for a reason that can be written down. Neon's guide generally
recommends project-per-tenant when a customer needs complete isolation, regional
compliance, or independent point-in-time recovery. Those are enterprise-tier
requirements, not needs of most small distributors.

## Comparison

| Dimension | Shared schema + RLS | Schema per tenant | Database / Neon project per tenant |
|---|---|---|---|
| **Isolation** | Every row carries `org_id`; forced RLS compares it with the transaction-local `app.tenant_id`. A missing `WHERE` still sees only the current company. Protection depends on forced RLS, a non-bypass role, and the correct transaction setting. | Separate named table sets. Isolation depends on the connection's `search_path` or schema-qualified names. A wrong `search_path`, cross-schema query, or grant reaches another company's tables. | Separate database, credentials and Neon project. Strongest boundary; the app must still route the correct connection. Neon projects also have dedicated compute and limits. |
| **Cost per extra company** | Lowest: shared compute, storage and one schema; a company adds rows. | Shared compute/database, but every tenant adds a full set of tables and catalog entries. Thousands of schemas strain the catalog. Neon generally does not recommend it for SaaS. | Highest: dedicated compute/storage and more operations per tenant; plans limit project counts. Scale-to-zero keeps idle projects cheap. Needs automation at scale. |
| **Migrations** | One migration run applies to all companies. RLS policies and grants change in the same migration. Least drift risk. | Same migration repeated for every schema, with per-schema tracking and easy drift. Search-path mistakes are another failure mode. | Same migration across every tenant database. Needs orchestration/CI and per-tenant schema version tracking. |
| **Noisy neighbours** | Shared compute, connections and locks: one heavy query or import can slow everyone. RLS separates rows, not performance. Mitigate with per-company limits, indexes, timeouts, and moving heavy tenants to the dedicated tier. | Same compute/database as shared schema, so heavy tenants still affect everyone; catalog growth makes it worse. | Independent compute per project scales independently, so a spike or failure stays contained. Account-level quotas still apply. |
| **Backups / PITR** | One project/branch backup covers all tenants. Restore rewinds all companies together; single-tenant restore requires filtered export or branch extraction. | Same database backup covers every schema; no independent per-tenant restore without custom dump/restore. | Independent per-project PITR/branch restore, per-customer retention, and scheduled `pg_dump` per tenant if needed. More backup jobs to manage. |
| **Compliance / lifecycle** | Same physical database for all. Can satisfy most SaaS needs with RLS, least privilege, audit, encryption and export/deletion by `org_id`, but harder to prove contractual "separate database" or residency. Deletion must reach every store and backup. | Separate schema names help organization, but still share database, backups and region. Not strong enough for contracts requiring a database boundary; dropping a schema is simpler deletion. | Easiest fit for dedicated-database contracts, regional residency (choose project region), per-customer retention/deletion, and independent backups. Still shares provider account and Worker, so not automatically compliant. |
| **Fit for Stockroom** | Default for standard/most companies: lowest cost, one migration, RLS defense-in-depth. | Rejected: operational/catalog cost without the isolation or backup benefits of a dedicated database. | Enterprise tier only, on a documented trigger such as contract, residency, independent PITR, or noisy-neighbour risk. |

## Operating rules

- The company comes only from the verified access-token claim (`ORG_CLAIM`),
  never from tool, resource or prompt input.
- Membership and role are re-checked against D1 on every request. Removal or
  demotion takes effect on the next call.
- Every Neon tool call runs in `forTenant(...)`: begin a transaction,
  `set_config('app.tenant_id', $1, true)`, run the queries, commit/rollback, and
  let the request-scoped client clean up.
- Every business query also filters by `org_id = $1` as defense in depth.
- Business tables have RLS enabled **and forced** (`USING` and `WITH CHECK`).
- The Worker connects as `learn_mcp_connector`: `NOBYPASSRLS`, least privileges,
  no `TRUNCATE`. Owner connections are only for migrations and seed work.
- Hyperdrive query caching stays disabled for company data because the cache
  cannot see the transaction-local tenant setting.
- Enterprise routing belongs in one tenant router. Tool code must not know
  whether the company is shared or dedicated.
- The same numbered migrations run on the shared database and every dedicated
  database through one migration script.
- Company closure/export must cover every store the company used: Neon rows,
  D1 membership, KV keys, and later Durable Objects, queues, workflows, tasks
  and events.
- **No email is sent by the server.** An invitation is accepted only on a
  signed-in page of this server, by a user whose verified email matches the
  invitation exactly (case-insensitive). A forwarded link alone is not enough.
- A company's OIDC provider is linked to its organization by an admin on a
  signed-in page. The SSO plugin's `organizationProvisioning.defaultRole` is
  `member`, so a first successful sign-in creates that membership. SSO proves
  identity; it never chooses the company for the MCP access token.
- Tenant-dependent tool results include `cacheScope: "private"` in their
  `structuredContent`, so a shared cache cannot hand one company's answer to
  another.

## Hyperdrive connection lifecycle

Cloudflare's current Hyperdrive connection-lifecycle guidance says:

- Do **not** create database clients or connection pools in module/global scope.
  Workers do not allow I/O across request contexts, so a pool or client reused
  from a previous request becomes stale and produces hard errors such as
  `Cannot perform I/O on behalf of a different request` or
  `Connection terminated unexpectedly`.
- Hyperdrive maintains the origin connection pool in transaction mode. Creating
  a new client inside each request handler is fast and recommended.
- A `pg.Pool` in module scope is explicitly discouraged; create the client
  inside the request handler.

Current implementation:

- `src/tenant-router.ts` resolves the tenant context and tier, validates the
  `tier`/`database_binding` pair, selects the matching Hyperdrive binding from
  the Worker `env` (`HYPERDRIVE` for shared, `HYPERDRIVE_ENTERPRISE` for
  dedicated), and opens one `pg.Client` using that binding's `connectionString`.
- The `/mcp` handler creates that client per request, wraps it with
  `createTenantDbFromClient(client)`, and passes it to `forTenant(...)` and the
  tool handlers. Nothing is kept in module scope.
- `set_config('app.tenant_id', $1, true)` is set inside each transaction so the
  setting ends with the transaction and never leaks through a pooled origin
  connection.
- The client is released when the request ends. Hyperdrive caching is disabled
  on every binding.
- `src/db.ts` still exposes the pool helper for CLI migration/test scripts,
  which run in plain Node; it is not used by the deployed Worker's request path.

A single request acts for one company, so it uses one request-scoped client for
that company's selected database binding.

## Where the tenants table lives

The `tenants` table lives in **D1**, in the auth/control-plane database
(`learn-mcp-step-07-auth`).

Reasons:

- The router must read the tenant mapping before it can choose a Neon database.
  Putting the mapping in the shared Neon database would force a shared-database
  query before every enterprise request and create a circular dependency.
- D1 already holds `organization` and `member`, so tenant tier and binding
  metadata sit beside the company identity and membership data.
- D1 is reachable from every request before any Neon connection is opened.
- This is auth/control-plane metadata, not business data. No orders, customers,
  products or sales rows go into D1.

Shape (D1 migration `migrations/d1/0002_tenants.sql`, applied to the auth database):

- `org_id` — primary key; matches the Better Auth organization ID.
- `tier` — `shared` or `enterprise`, enforced by a CHECK constraint.
- `database_binding` — the Worker binding name for the tenant's Hyperdrive
  config, such as `HYPERDRIVE` or `HYPERDRIVE_ENTERPRISE`. CHECK constraints
  require shared tenants to use `HYPERDRIVE` and enterprise tenants to use a
  different binding.
- `created_at`, `updated_at` — timestamps.

Rules for the table:

- Store only the binding **name**, never a connection string, database password
  or secret. Credentials stay in Cloudflare bindings/secrets.
- Create the row when a company is created; existing companies were backfilled
  as `shared`.
- Reads use only the verified `orgId`. No tool accepts `orgId` or tier as input,
  and no ordinary tool can change a company's tier.
- A missing `tenants` row fails closed with a clear server error rather than
  silently falling back to the shared database.

## Tenant context flow

1. Verified OAuth access token has `ORG_CLAIM`, set when the user connects or
   reconnects and chooses a company.
2. `resolveTenantContext` resolves
   `TenantContext { orgId, userId, role, tier, databaseBinding }` once:
   - `orgId` from the verified token claim only;
   - `userId` from the verified token subject;
   - current `role` from the D1 `member` row for that user and company;
   - `tier` and binding from the D1 `tenants` row for that company.
3. No claim, membership row or tenants row means 403 or a clear server error;
   there is no default company and no fallback.
4. The same context is passed explicitly to every tool, resource and prompt
   handler.
5. For business data, the tenant router uses the binding to obtain a
   request-scoped client, and `forTenant` sets `app.tenant_id` for each
   transaction.
6. There is no `switch_company` tool. A user who belongs to multiple companies
   reconnects and selects the company at sign-in; `list_my_companies` tells them
   this.

## Current data touchpoints

### Authentication and request context

| Place | Company data touched | Current scoping |
|---|---|---|
| `src/auth.ts` — OAuth claims and organization plugin | Issues the org claim from `referenceId ?? user.orgId`; D1 stores users, sessions, organizations, members and OAuth records. | Org is bound into the access token at connect time; no default fallback if missing. |
| `POST /select-organization` in `src/index.ts` | Accepts a browser `organizationId`. | Verifies the signed-in user has a `member` row for that org before setting the active organization. The only place a user-supplied org ID is accepted, and only during sign-in. No `switch_company` tool. |
| `resolveAuthContext` and `/mcp` in `src/index.ts` | Reads `member` and `tenants` from D1 and builds the full `TenantContext`. | `orgId` comes only from `ORG_CLAIM`; role and tier come from D1 every request; 403 or a server error without a claim, membership or tenant row. MCP server is created per request. |
| MCP server instructions in `src/index.ts` | Includes the caller's company and role in model-facing instructions. | Built per request from verified context only; never from model or tool input. |
| `src/db.ts` — database client | Pool helper used only by CLI migration/test scripts in plain Node. | The deployed `/mcp` path uses a request-scoped `pg.Client` from `src/tenant-router.ts`, never a module-level pool. |

### MCP tools currently registered

| Tool | Company data touched | Tenant scoping |
|---|---|---|
| `describe_schema` | Reads `information_schema` metadata for public tables; no business rows. | Runs inside `forTenant({ orgId })`; takes no tenant input; `cacheScope: "private"` in its result. |
| `answer_business_question` | Runs one of 10 fixed queries over customers, products, categories, orders and order_items. | `orgId` from auth context bound as `$1`; every query has `WHERE org_id = $1`; runs in `forTenant`; `order_id` is scoped by that filter and RLS. Result is private. |
| `list_orders` | Reads orders, customers and order_items. | Same `orgId` filter and `forTenant`; cursor carries only date and order ID and cannot select another tenant's rows. Result is private. |
| `get_sales_summary` | Aggregates orders and customers by month, product or customer. | Same fixed queries, `orgId` filter and `forTenant`. Result is private. |
| `create_order` | Reads customers/products and inserts into orders and order_items. | Strict input rejects prices, totals, org ID and order ID; lookups filter `org_id = $1`; inserts use `orgId` from auth context; one transaction; RLS `WITH CHECK` backs the write. Result is private. |
| `compare_designs` | Reads `staging.flat_sales` and the normalized tables. | Both queries bind `orgId` as `$1` and run in one `forTenant` transaction; anomaly text contains only aggregates. Result is private. |
| `list_company_members` | Reads D1 `member` rows for the company; returns user IDs and roles. | Admin-only (`tenant.role === "admin"`), then `WHERE organizationId = ?` bound from `tenant.orgId`. D1 has no RLS, so this application check is the boundary. Result is private. |
| `list_my_companies` | Reads D1 `member` joined to `organization` for the signed-in user. | Uses `tenant.userId` from the verified token; never a tool argument. Marks result private. |
| `get_company_settings` | Reads `public.company_settings` through the router and RLS, with KV cache. | Key `tenantKey(ctx, "settings")` from verified `orgId`; result private. |
| `update_company_settings` | Upserts `public.company_settings` through the router and RLS, then clears KV. | Admin-only; input schema rejects tenant IDs; result private. |
| `invite_member` | Writes a Better Auth organization invitation through the organization adapter. | Admin-only; org from verified context; result private. |
| `remove_member` | Deletes a membership through the organization adapter. | Admin-only; target scoped to `tenant.orgId`; result private. |

### MCP resources and prompts

| Surface | Current state |
|---|---|
| **MCP resources** | None registered in this server currently. Any future resource handler gets tenant context from request auth, resolves data by `ctx.orgId` and returns not found/forbidden for guessed cross-company URIs. |
| **MCP prompts** | None registered currently. Prompt arguments never choose the tenant; handlers get context from request auth. |

### Stores, logs and runtime

| Place | Company data touched | Current scoping |
|---|---|---|
| Neon business tables (`migrations/0002`–`0007`) | `categories`, `customers`, `products`, `orders`, `order_items`, `staging.flat_sales`; every row has `org_id`. | RLS enabled and forced on all six tables; policy compares `org_id` with `current_setting('app.tenant_id', true)` for `USING` and `WITH CHECK`. Missing setting fails closed. |
| `public.company_settings` (`migrations/0008_company_settings.sql`) | One row per company: `currency`, `fiscal_year_start_month`, `sales_threshold_cents`, with `org_id` as primary key. | RLS enabled and forced with the same `tenant_isolation` policy. Connector has `SELECT`, `INSERT` and `UPDATE` only: no `DELETE` and no `TRUNCATE`. Applied to shared and dedicated databases. |
| D1 auth database | `organization`, `member`, `user`, `session`, OAuth client/resource tables, and the `tenants` control-plane table. | No RLS; Better Auth and custom queries scope membership by `organizationId` from the verified session/token. `tenants` is read-only to request routing and changed only by control code. |
| Hyperdrive | Shared and dedicated Neon connections; query caching disabled on both. | Caching disabled because cache keys cannot see `app.tenant_id`; tenant set transaction-locally in `forTenant`. One config per database, chosen by the router. |
| Workers KV (`SETTINGS_KV`, namespace `learn-mcp-step-07-settings`) | Per-company settings cache under `tenantKey(ctx, "settings")` = `org:<orgId>:settings`, TTL 300 seconds. | Key built only from verified context. Corrupt values are deleted; a KV outage on read falls back to Neon. On update the key is deleted; if deletion fails, the saved settings are written back and a recoverable error asks the caller to retry (the update is idempotent). |
| Logs and errors (`src/safety.ts`, `src/db.ts`, `src/index.ts`) | `logToolEvent` records `event`, `orgId`, `tool`, `outcome`, `time`. `pg_pool_error` records event/code/time. `mcp_request_error` records event/time. Tool errors return safe messages only. | Tool logs carry `orgId` from verified context; pool and outer request errors carry no tenant, SQL, parameters, rows or tokens. Never log inputs, results, SQL, tokens or raw DB errors. |
| Durable Objects / Queues / Workflows / Tasks / Events | None used yet. | Later: names via `tenantObjectName(ctx)`, messages via `TenantEnvelope { orgId, userId, requestId }`, and every handler re-checks current membership and role before consequential actions. |

## Company and settings tools

All five tools receive tenant context from the verified request token and current
D1 membership. None accepts `org_id` or `user_id` as tool input.

| Tool | Input and tenant context | Behavior and isolation |
|---|---|---|
| `list_my_companies` | No tenant input. Uses `userId` from the verified token, not a tool argument. | Lists the companies the signed-in user belongs to, with their roles, from D1 `member` joined to `organization`. Tells the user to reconnect to work in another company. Does not switch the active company and cannot list another user's companies. Read-only annotation. |
| `get_company_settings` | No tenant input. Uses `TenantContext.orgId` from the verified token plus membership check. | Reads `currency`, `fiscal_year_start_month` and `sales_threshold_cents` from the KV key `org:<orgId>:settings` when present, otherwise from the tenant database through the router and forced RLS. Returns `source` (`kv`, `database` or `defaults`). Read-only annotation; result marked private. |
| `update_company_settings` | Settings fields only (currency, fiscal year start month, sales threshold cents). Strict schema rejects tenant IDs and empty updates. | Admin-only: non-admins get `Forbidden: update_company_settings requires the admin role.` Merges partial values over the current row (or defaults), upserts in a tenant transaction with RLS `WITH CHECK` and an explicit `org_id = $1` filter, then deletes the KV key. Write annotation, non-destructive, idempotent; result marked private. |
| `invite_member` | Invitee email and invited role (`member` or `admin`) only. | Admin-only 403-style refusal for members. Writes a Better Auth organization invitation through `resolveOrgAdapter(auth)` inside the tenant context, with `teamIds: []` and `inviterId` from the token. Returns an `accept_url` to share. **The server sends no email.** Write annotation, non-idempotent; result marked private. |
| `remove_member` | Target user ID only. | Admin-only 403-style refusal for members. Refuses self-removal and removing the last admin. Looks the target up scoped to `tenant.orgId`, then deletes the membership through the adapter. The removed member loses access on their next call because membership is re-checked every request. Destructive annotation; result marked private. |

### Why the tools call the adapter directly

The organization plugin's HTTP endpoints expect a signed-in browser session, not
the connector's OAuth token. So the admin tools call the plugin's database
adapter directly through `resolveOrgAdapter(auth)` (which wraps
`getOrgAdapter(await auth.$context)`), after checking the caller's current admin
role from `TenantContext`. No tool takes an organization or user ID as input, and
the target lookup is always scoped to the verified `orgId`.

### Invitation acceptance and its limit

`GET|POST /accept-invitation` is a signed-in page of this server. The server
sends no email, so the link must be shared with the invitee, and the page enforces
what an email link would otherwise prove:

1. A Better Auth browser session is required; without one the page returns 401
   and points to `/sign-in`.
2. The session user's email must be **verified**; unverified accounts get 403.
3. The invitation must exist, be `pending` and not expired; otherwise 400.
4. The verified account email must match the invited email (case-insensitive);
   a mismatch gets 403. A forwarded link cannot be used by someone else.
5. The invitation's organization must still exist; otherwise 400.
6. Acceptance transitions the invitation `pending → accepted` with a
   compare-and-set, then creates the membership with role `admin` or `member`.
   If the membership write fails, the invitation is rolled back to `pending`.
   An existing member gets 409.

All interpolated values on the page are HTML-escaped. This no-email,
verified-matching-email rule is a deliberate limit of this step: a production
deployment that sends email would still keep the verified-email check.

## Company SSO (OIDC) linking

`GET|POST /link-sso-provider` is a signed-in, admin-only page. It calls the SSO
plugin's `/sso/register` endpoint, which requires a browser session rather than
the connector's OAuth token, so an MCP tool cannot do this safely. The
organization is taken from the session's active organization, checked against
the D1 `member` row for the `admin` role, and passed as `organizationId`; the
form cannot supply it. The plugin also checks admin rights for that
organization. If an admin has several admin memberships and no active
organization, the page refuses with 403 and asks them to select one first.

- `sso({ organizationProvisioning: { defaultRole: "member" } })` makes the plugin
  create a `member` row in the linked organization on a successful OIDC
  callback. It skips provisioning when the user is already a member or has a
  pending invitation, so repeat sign-ins are safe.
- `trustedOrigins` is derived from the `issuer` of every registered
  `ssoProvider` row, so a company's IdP origin is trusted only because its
  admin registered it. Our own base URL is always trusted; invalid or missing
  issuers are ignored.
- The sign-in page posts a work email to `/api/auth/sign-in/sso`, which resolves
  the provider by email domain and redirects to the IdP. The callback URL keeps
  the OAuth query string when the sign-in began from an MCP client.

### Difference from step 4

Step 4 installed and registered `@better-auth/sso` and created the `ssoProvider`
table, but registered no provider: SSO was optional and not connected to a real
IdP. It explained that SSO answers *who the person is* while the connector's
OAuth flow answers *what they may do and for which company*. Step 7 makes the
second half concrete: one company's OIDC provider is actually linked to its
organization with `organizationId`, provisioning is configured for the `member`
role, IdP origins become trusted at run time, and an admin has a signed-in page
to do the linking. Authorization is unchanged: the server still re-checks D1
membership and role on every request and puts `ORG_CLAIM` in the token only after
the user chooses a company.

### When someone belongs to two companies

Every new user gets a personal company with the `admin` role from the
`user.create.after` hook. An SSO staff member also receives `member` in the
company whose IdP they used, so they normally belong to two companies. The SSO
callback does not choose between them:

- `postLogin.shouldRedirect` sees more than one membership and sends the user to
  `/select-organization`. The company they pick becomes `referenceId` and then
  `ORG_CLAIM` in the access token.
- `session.activeOrganizationId` is set from a membership lookup and is not a
  reliable choice when several rows exist; the selection page is the
  authoritative decision.
- No tool can switch company. `list_my_companies` lists both companies and tells
  the user to disconnect and reconnect to act in the other one. On the deployed
  server the picker resumes through `/api/auth/oauth2/continue` with
  `postLogin: true`; redirecting back to `/api/auth/oauth2/authorize` re-runs the
  post-login redirect and loops for a two-company user. The organization used is
  still the one whose membership was verified in D1 by `POST /select-organization`.
- This step uses provider-bound linking (not email-domain auto-provisioning), so
  a domain shared by two companies does not make the target ambiguous. If
  domain-based provisioning were enabled and one verified domain mapped to
  several organizations, the plugin would skip provisioning rather than guess.

## Migration and dedicated tier

- `npm run migrate:tenants` applies every numbered migration in `migrations/`
  once to the shared database and once to the dedicated database. It reads the
  git-ignored `.env.tenants` file mapping each binding name (`HYPERDRIVE`,
  `HYPERDRIVE_ENTERPRISE`) to an owner connection URL. Migration 0008 was applied
  to both databases this way; schema versions are tracked per tenant.
- `tests/globalSetup.ts` applies the same migrations to the throwaway
  `step-07-test` branch before the test run; behavior tests connect as
  `learn_mcp_connector` so forced RLS is actually exercised.
- `src/tenant-router.ts` validates the resolved `tier`/`database_binding` pair,
  selects the matching Hyperdrive binding from `env`, and opens one
  request-scoped `pg.Client`. Tool code never sees which binding was chosen.
- Every dedicated database gets the same RLS migration, least-privilege
  connector role and grants as the shared database. Hyperdrive caching is off on
  both.
- The cross-tenant suite in `tests/tenancy/` runs automatically under
  `npm test`; see the section below for every attempted boundary and the result.

## Cross-tenant test suite (`tests/tenancy/`)

**Folder name.** The bootcamp README calls this `test/tenancy/`, but this
step's existing test folder is `tests/` (all steps in this repo use `tests/`).
The suite therefore lives in `tests/tenancy/`. The copied Vitest config has no
`include` override, so its default glob picks up `tests/tenancy/*.test.ts`;
`npm test` ran all 17 files including both tenancy files, which confirms it is
part of the normal run. The bootcamp-owned README was not edited.

The suite uses two companies: `org-xt-a` on the shared tier (`HYPERDRIVE`) and
`org-xt-b` on the dedicated tier (`HYPERDRIVE_ENTERPRISE`). It acts as company A
and tries to reach company B through every tool, resource and prompt. The data
checks run against the throwaway `step-07-test` branch as
`learn_mcp_connector`, so forced RLS is exercised for real.

### Single-database limit

The suite **cannot currently run against the real dedicated Neon database**.
There is one test branch (`step-07-test`) and `.dev.vars.test` contains only one
owner URL and one connector URL for it; there is no second test branch, no Neon
API key to create one, and the only dedicated-database credentials are the
production owner URLs in `.env.tenants`. Pointing the suite at those would write
fixture rows into a production database, so it was not done.

Consequences and workarounds:

- The data-plane RLS checks run on the single test branch for both org IDs.
  That is a valid test of forced RLS, because the same numbered migrations,
  `tenant_isolation` policy, least-privilege role and grants are applied to the
  dedicated database by `npm run migrate:tenants`.
- The physical separation of tiers is checked against a two-binding fake
  environment: A resolves to `HYPERDRIVE`, B to `HYPERDRIVE_ENTERPRISE`, each
  gets a different connection string, and A pointing at the dedicated binding
  fails closed. This is a routing test, not a second live database.
- To test against a real dedicated database later: create a throwaway Neon
  branch (for example `step-07-test-enterprise`), apply `migrations/*.sql` to
  it, add its owner and connector URLs to `.dev.vars.test` as
  `TEST_ENTERPRISE_DATABASE_URL` and `TEST_ENTERPRISE_CONNECTOR_DATABASE_URL`,
  pass them through `vitest.config.ts`, and give the test router environment a
  real `HYPERDRIVE_ENTERPRISE` binding. Company B's data tests would then run
  through that binding instead of the shared test branch. Nothing in the suite
  would need to change.

| Attempt as company A | Expected result | Actual result |
|---|---|---|
| `describe_schema`, `answer_business_question`, `list_orders`, `get_sales_summary`, `compare_designs` with B's guessed `order_id`, `customer_id` and `product_id` | No B rows or names in content or `structuredContent` | Pass: B markers absent; A's own `order-xt-a1` still visible |
| `create_order` with B's customer and product IDs | Rejected; no order inserted for B | Pass: tool error, B order count unchanged |
| `list_company_members`, `list_my_companies`, `get_company_settings` | Only A's memberships and settings | Pass: B never appears |
| `update_company_settings` for A | Only A's KV key cleared; B's Neon row unchanged | Pass: delete list is `org:org-xt-a:settings` only, B keeps `EUR` / `999999` |
| `invite_member`, `remove_member` targeting B | Target looked up only in A; removal fails as "not a member", invite written to A | Pass: no B membership deleted; invitation organization is A |
| `resources/read` with guessed note/resource URIs (`org:<B>:note:secret`, `mcp://<B>/...`, `ui://<B>/...`, an HTTPS note URL) | Refused; no B data | Pass: all fail or return no contents |
| `prompts/get` with a guessed company-B prompt and `resources/list` / `prompts/list` | No such prompt; no cross-company surface registered | Pass: failed as expected |
| SELECT on `orders`, `customers` and `company_settings` with the `org_id = $1` WHERE clause removed, inside `forTenant` set to A | RLS still hides every B row | Pass: only A rows returned; owner-role control shows both orgs really exist in the fixture |
| Token whose `ORG_CLAIM` names B while the user belongs only to A | 403 at `resolveTenantContext` | Pass |
| `POST /select-organization` with B's organization ID | 403; A succeeds | Pass |
| Any tool given `org_id` or `user_id` | Strict schema rejects; no query or KV access | Pass across all twelve tools |
| Company A routed to `HYPERDRIVE`, company B to `HYPERDRIVE_ENTERPRISE`; A pointing at the dedicated binding | Different bindings and connection strings; mismatch fails closed | Pass |
| Member removed from D1 or demoted from admin, same still-valid token | 403 on next request; demoted caller loses all four admin tools | Pass |

**Recorded result:** `npx vitest run tests/tenancy` — 2 files, 18 tests, all
passing. `npm test` — 17 files, 226 tests, all passing. `npm run typecheck`
passes. Every cross-tenant attempt above failed as required; no attempt reached
company B.

### Manual cross-company order check on the deployed server

The demo data seeds both companies from the same rows, so `order-1009` exists
in both databases with the same customer, amount and date. The first attempt to
ask Alice's Claude for that order was therefore inconclusive: a row came back,
but identical demo rows exist in both companies, so the response could not prove
which company's row was served.

To make the check decisive, a single unique order `order-zz-ben-only-9001` was
added to Ben's company only, in the dedicated `stockroom_enterprise` database,
with customer `ZZ Ben Only Ltd`. Read-only queries confirmed it was absent from
Alice's org and from the shared `neondb`. Alice's request for that unique order
returned **0 rows**, with no sign of Ben's customer, amount or order ID.

### Proof the suite can fail

A controlled mutation was applied only to the throwaway `step-07-test` branch,
then fully restored:

1. Removed `o.org_id = $1` from the `order_detail` query in `src/sales.ts`.
2. Neutralized the `tenant_isolation` policy on `public.orders` in the test
   branch (`using (true) with check (true)`). The original policy was recorded
   first: forced RLS on, `using`/`with check` both
   `org_id = current_setting('app.tenant_id', true)`.
3. `npx vitest run tests/tenancy` **failed**: 1 file, 2 of 18 tests failed.
   - `a transaction set to A sees only A rows when the SQL has no org_id filter`
     failed with `company B leaked into a result: org-xt-b`.
   - the tool loop failed because `answer_business_question` returned an error
     once `$1` was no longer referenced in its WHERE clause — the suite caught
     the broken query too.
4. Restored the SQL line and recreated the original policy with `enable`/`force`
   row level security. `show` matched the recorded policy exactly.
5. `npx vitest run tests/tenancy` — 18/18 passing again. `npm test` — 226/226
   passing. `npm run typecheck` passes.

No production or dev database, Worker or D1 database was touched, and the
temporary mutation helper was deleted afterward.
