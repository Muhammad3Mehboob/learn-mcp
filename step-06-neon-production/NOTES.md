# Step 06: Production Data Access on Neon — Notes

> Live `/mcp` URL: https://learn-mcp-step-06.mehboobmuhammad125.workers.dev/mcp

## Stage 5 evidence: planted bugs and the checks that catch them

All planted bugs were applied one at a time on the throwaway `step-06-test`
branch, the relevant test was run to watch it fail, and the bug was removed
before moving on. The full suite passed again after the last removal.

### 1. Policy with `WITH CHECK (true)`

- **Planted:** `alter policy tenant_isolation on public.orders with check (true)`
  (the `USING` clause stayed as written).
- **Caught by:** `tests/data-matrix.test.ts` —
  `connector can write its own company's order but not another company's`.
  The cross-company `INSERT` into `orders` succeeded, so the test failed with
  `expected null to be an instance of Error`.
- **Why:** the data matrix writes as one company and tries to write another
  company's row. `USING` filters reads, while `WITH CHECK` is what refuses the
  write.

### 2. Query outside `forTenant`

- **Planted:** `list_orders` was changed to call `listOrders(pool, ...)`
  directly instead of `tenantDb.forTenant(...)`, so no transaction and no
  `app.tenant_id` were set.
- **Caught by:** `tests/data-matrix.test.ts` —
  `list_orders sees only org A and treats foreign and missing filters alike`.
  The tool returned no rows for its own company, so the test failed with
  `expected +0 to be 1`.
- **Why:** with no `set_config('app.tenant_id', ...)`, the policy fails closed
  and hides even the signed-in company's rows. The matrix expects the company
  to see its own data, so it noticed the missing tenant transaction.

### 3. Tool query with no `org_id` in its `WHERE` clause

- **Planted:** in `listOrders` (`src/sales.ts`), the `o.org_id = $1` condition
  was replaced with a condition that did not filter by company.
- **Matrix result:** the same data-matrix test still passed under
  `learn_mcp_connector`, because forced row-level security hid the other
  company's rows even though the SQL itself had no `org_id` filter.
- **Caught by:** `tests/query-audit.test.ts` —
  `list_orders filters org_id in its own query`. This audit runs the same tool
  handlers through `neondb_owner`, verified to have `BYPASSRLS`, so only the
  SQL's own `org_id` filter keeps other companies out. It failed with
  `expected 10 to be 1` because other companies' orders came back.
- **Why:** a missing `org_id` filter is invisible while RLS is doing the
  filtering. The query audit removes that safety net and checks the queries
  themselves, while the matrix checks the database boundary.

## Stage 7 evidence: Hyperdrive and the local development branch

### Hyperdrive config

- Created with `npx cf hyperdrive create` from a git-ignored `hyperdrive.json`
  (the request held the password, so it was never pasted into chat). The file
  was deleted after the config existed.
- ID `b1c14bea3bf34dcfa2818dd37ed54b9f`, name `learn-mcp-step-06-neon`.
- `npx cf hyperdrive get` confirmed: role `learn_mcp_connector`, database
  `neondb`, port `5432`, scheme `postgres`, and `caching.disabled = true`.
  Caching stays off because Hyperdrive's cache key does not include the
  per-transaction `app.tenant_id`, so a cached row could cross companies.
- `cloudflare.config.ts` now binds `HYPERDRIVE` to that ID. The Worker reads
  `env.HYPERDRIVE.connectionString` and holds no connection string itself.

### Windows quoting problem when creating the config

`npx cf hyperdrive create --body (Get-Content hyperdrive.json -Raw)` failed with
`Invalid JSON in --body. Expected valid JSON.` on Windows PowerShell: the quotes
inside the JSON are lost on the way through `npm`. This form worked:

```powershell
$body = (((Get-Content hyperdrive.json -Raw | ConvertFrom-Json) | ConvertTo-Json -Compress)).Replace('"','\"')
npx cf hyperdrive create --body $body
```

`--dry-run` accepts the same body, so the request can be checked before it
creates anything. The same fix applies to later steps that create Hyperdrive
configs on Windows.

### Build fix: no client bundle

`npm run deploy --dry-run` failed while building the client environment:
`"AsyncLocalStorage" is not exported by "__vite-browser-external"`, imported by
`agents/dist/handler-stateless-*.js`. `vite.config.ts` had `ssr: true` plus
`build.rollupOptions.input: "src/index.ts"`, which made Vite bundle the Worker
entry for the browser as well. This Worker has no browser client, so the config
is now just `plugins: [cloudflare()]` and the entrypoint comes from
`cloudflare.config.ts`. The dry run then built only the Worker and passed.

### Local development branch

`cf dev` reaches Neon through the `HYPERDRIVE` binding's local connection
string, which must point at a throwaway branch so local experiments never touch
`step-06`. That branch is `step-06-dev` (a child of `step-06`, so it inherits
the roles, grants and RLS policies), and its direct `learn_mcp_connector` URL
belongs in the git-ignored `.env` as
`CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` (see
`.env.example`). `DATABASE_URL` in `.dev.vars` points at the same branch's
owner role and is used only by `npm run migrate` and `npm run seed`, never by
the Worker.

## Verification after restoring all bugs

- `npm run typecheck` — passed.
- `npm test` against `step-06-test` only — 9 test files, 116 tests passed
  (data matrix, isolation guards, query audit, safe errors/logs, and the
  Stage 2–4 suite).
- No secrets were printed; test pools attach error listeners so dropped Neon
  sockets cannot surface raw connection details.

## Verification after Stage 7

- `npm run typecheck` — passed.
- `npm test` against `step-06-test` only — 9 test files, 116 tests passed.
- `npx cf deploy --dry-run` — passed, building only the Worker.
- Nothing was deployed, committed or pushed in this stage.

## Stage 8: recreated branches, production hardening and deployment

The old `step-06` and `step-06-test` Neon branches were removed by branch
expiration (the Console's default 1-day TTL). They were recreated from
`step-06-dev`, so the production database had only migrations `0002`–`0005`,
the connector role missing and RLS off.

- Applied `0006_least_privilege_role.sql` and `0007_row_level_security.sql` to
  the production branch as `neondb_owner`, using `scripts/set-connector-password.mjs`
  to set the connector password without printing it. Verified: role attributes,
  no inherited BYPASSRLS, least-privilege grants, forced RLS policies for PUBLIC
  on all six business tables, and that a query with no company sees nothing.
- Applied the same migrations to the recreated `step-06-test` branch and
  regenerated its connector password with `scripts/set-test-password.mjs`.
- `npm run typecheck` — passed.
- `npm test` against the actual `step-06-test` branch — 9 test files, 116
  tests passed.
- Repointed the existing Hyperdrive config `b1c14bea3bf34dcfa2818dd37ed54b9f`
  to the new production host (same ID, caching disabled) and rotated the
  connector password after a CLI dry run echoed the request body.
- Deployed with `npm run deploy -- --secrets-file .env.deploy`. Worker
  `learn-mcp-step-06` is live at the `/mcp` URL at the top of this file.
  Verified: `GET /` returns 200, the protected-resource metadata points to the
  deployed URL, and an unauthenticated `POST /mcp` returns 401 with
  `WWW-Authenticate` for that URL.
